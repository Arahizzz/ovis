import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { AccountMailbox } from "../../../server/account/mailbox.ts";
import { rotateRelayIdentity } from "../../../server/relay/identity.ts";
import type { RelayIdentity } from "../../../server/relay/identity.ts";
import { relayConnection, relayDevice, relayFixture } from "../../../server/relay/test-helpers.ts";
import { accountDeviceId, exportAccountKey, newRecordId, readAccountRecord, signAccountRecord } from "../../../shared/account-records.ts";
import { FakeAccountService } from "../../../shared/account-service-fake.ts";
import { generateKeyPair, importPublicKey } from "../../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import type { RelayDevice } from "../relay/device.ts";
import { MemoryDeviceStore } from "../relay/device.test.ts";
import { AdmissionChangedError, admitToAccount, approveJoin, enrollOnPc, enrollPc, keepRemovals, linkThisDevice, ListAllowError, needsLink, pcAccountStatus, planEnroll, rememberDevice, sendQueuedAdds, takeIntroduction, UnverifiedJoinError, vouchedAdmission } from "./join.ts";
import { leaveAccount, removeFromAccount } from "./leave.ts";
import { myPcs } from "./myPcs.ts";
import { AccountService } from "./service.ts";
import { memoryAccountStore } from "./store.ts";
import type { AccountKey } from "./store.ts";

const ACCOUNT = "acct_1";
const SERVICE = "https://account.test";
const RELAY = "wss://relay.example";
const guard = [["content-type", "application/json"], ["x-herdr-machine", "1"]] as const;

type Fixture = ReturnType<typeof relayFixture>;
type Link = Awaited<ReturnType<typeof relayConnection>>;
type Pc = { f: Fixture; identity: RelayIdentity };
const fixtures: Fixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });

function pc(options: Parameters<typeof relayFixture>[1] = {}): Pc {
  const f = relayFixture(false, { accountOpensAll: false, ...options });
  fixtures.push(f);
  return { f, identity: rotateRelayIdentity(f.stateDir) };
}

const hexOf = (pub: string | Uint8Array) => Array.from(typeof pub === "string" ? importPublicKey(pub) : pub, (b) => b.toString(16).padStart(2, "0")).join("");

const pcFetch = (link: Link) => async (path: string, init?: RequestInit): Promise<Response> => {
  if ((init?.method ?? "GET") === "GET") return link.open(path).response;
  const request = link.open(path, { method: "POST", headers: guard, body: "stream" });
  void request.stream.sendBody(new Response(init?.body ?? null).body ?? new ReadableStream()).catch(() => {});
  return request.response;
};

async function accountKey(): Promise<AccountKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { private_key: pair.privateKey, public_spki: await exportAccountKey(pair.publicKey) };
}

/** A phone paired with the PC by QR code before the account: a key of its own for that PC. */
async function qrPairing(at: Pc, store: MemoryDeviceStore, name: string): Promise<RelayDevice> {
  const device = await relayDevice(at.f);
  return store.update(at.identity.server_id, () => ({
    server_id: at.identity.server_id, server_public_key: at.identity.public_key, relay: RELAY, name,
    device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Phone",
  }));
}

async function connect(at: Pc, saved: RelayDevice): Promise<Link> {
  const link = await relayConnection(at.f, { serverId: at.identity.server_id });
  if (saved.device_id === null) throw new Error("not admitted");
  await link.auth({ keys: { privateKey: saved.private_key } as CryptoKeyPair, publicKey: saved.public_spki, id: saved.device_id });
  return link;
}

const fetchOn = async (at: Pc, saved: RelayDevice) => pcFetch(await connect(at, saved));
const linkPc = async (at: Pc, store: MemoryDeviceStore, key: AccountKey, name: string) => {
  const qr = await qrPairing(at, store, name);
  return linkThisDevice({ fetch: await fetchOn(at, qr), device: qr, key, account: ACCOUNT, store });
};
const addMemberOn = (at: Pc, addedBy: RelayDevice, key: AccountKey, label: string) =>
  at.f.app.context.services.devices.addAccountDevice({ id: accountDeviceId(at.identity.server_id, key.public_spki), key: key.public_spki, label, role: "drive", account: ACCOUNT, addedBy: addedBy.device_id! });
const savedFor = (at: Pc, key: AccountKey, label: string): RelayDevice => ({
  server_id: at.identity.server_id, server_public_key: at.identity.public_key, relay: RELAY,
  device_id: accountDeviceId(at.identity.server_id, key.public_spki), private_key: key.private_key, public_spki: key.public_spki, label,
});
const pcMeta = (at: Pc, name = "nuc") => ({ server_id: at.identity.server_id, server_public_key: at.identity.public_key, relay: RELAY, name });
const pullMailbox = (at: Pc, service: FakeAccountService) =>
  new AccountMailbox({ devices: at.f.app.context.services.devices, identity: () => at.identity, service: SERVICE, fetch: service.fetch }).pull();

type FetchLike = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

async function accountClient(service: FakeAccountService, store = memoryAccountStore(), fetchFn: FetchLike = service.fetch) {
  await store.set("session", { service: SERVICE, account: ACCOUNT, provider: "github", access_token: service.issueToken(ACCOUNT), refresh_token: "r", expires_at: Date.now() + 3600_000 });
  return { store, account: new AccountService({ store, fetch: fetchFn }) };
}

async function listPcsOn(account: AccountService, pcs: readonly [Pc, string][]) {
  for (const [at, label] of pcs) await account.putPc(at.identity.server_id, { label, public_key: hexOf(at.identity.public_key), relay: RELAY });
}

async function takeIntro(from: Pc, key: AccountKey, label: string) {
  const store = new MemoryDeviceStore();
  const saved = await store.update(from.identity.server_id, () => savedFor(from, key, label));
  const introduced = await takeIntroduction({ fetch: await fetchOn(from, saved), key, label, store, relay: RELAY });
  return { store, introduced };
}

async function twoLinkedPcs(opts: { linkY?: boolean; listY?: boolean; fetchWrap?: (service: FakeAccountService) => FetchLike; addLost?: boolean } = {}) {
  const [x, y] = [pc(), pc()];
  const phone = new MemoryDeviceStore();
  const accountStore = memoryAccountStore();
  const key = await accountStore.key();
  const onX = await linkPc(x, phone, key, "p620");
  const onY = opts.linkY === false ? undefined : await linkPc(y, phone, key, "nuc");
  const service = new FakeAccountService();
  const { account } = await accountClient(service, accountStore, opts.fetchWrap?.(service) ?? service.fetch);
  await listPcsOn(account, opts.listY === false ? [[x, "p620"]] : [[x, "p620"], [y, "nuc"]]);
  const lost = opts.addLost ? await accountKey() : undefined;
  if (lost) {
    addMemberOn(x, onX, lost, "Lost phone");
    if (onY) addMemberOn(y, onY, lost, "Lost phone");
  }
  const removeLost = async () => removeFromAccount({ service: account, accountStore, relayStore: phone, key: lost!.public_spki, account: ACCOUNT, hereId: x.identity.server_id, here: await fetchOn(x, onX) });
  return { x, y, phone, accountStore, key, onX, onY, service, account, lost, removeLost };
}

it("moves QR pairings into the account one PC at a time, and calls a PC it has not reached yet not covered", async () => {
  const [a, b] = [pc(), pc()];
  const store = new MemoryDeviceStore();
  const key = await accountKey();
  const onA = await qrPairing(a, store, "p620");
  await qrPairing(b, store, "nuc");
  const link = await connect(a, onA);
  expect(needsLink(await pcAccountStatus(pcFetch(link)), onA, ACCOUNT)).toBe(true);
  const linked = await linkThisDevice({ fetch: pcFetch(link), device: onA, key, account: ACCOUNT, store });
  expect(linked.public_spki).toBe(key.public_spki);
  expect(await pcAccountStatus(pcFetch(link))).toEqual({ account: ACCOUNT, unlinked: [], removals: [], adds: [], blocked: [], enrolling: true });
  await connect(a, linked);
  const listed = [a, b].map((at) => ({ server_id: at.identity.server_id, label: "pc", added_at: new Date().toISOString(), last_seen_at: null, new_until: null, admitted_at: null, admitted_before_you: false, public_key: null, relay: null }));
  expect(myPcs(listed, await store.list(), { now: Date.now(), accountKey: key.public_spki }).map(({ name, linked: covered }) => [name, covered])).toEqual([["nuc", false], ["p620", true]]);
  expect(b.f.app.context.services.devices.accountRows().unlinked).toHaveLength(1);
});

it("leaves a pairing with a PC of another account as it is", () => {
  expect(needsLink({ account: "acct_other", unlinked: ["ab".repeat(8)], removals: [], adds: [], blocked: [] }, { device_id: "ab".repeat(8) } as RelayDevice, ACCOUNT)).toBe(false);
});

it("brings an approved device into every PC of the account: the add waits in an offline PC's mailbox, and the introduction signs it in there", async () => {
  const { x, y, phone, key, onX, service, account } = await twoLinkedPcs();
  const mac = await accountKey();
  addMemberOn(x, onX, mac, "Mac app");
  await admitToAccount({
    fetch: await fetchOn(x, onX), service: account, key, account: ACCOUNT, joining: { key: mac.public_spki, label: "Mac app" },
    through: x.identity.server_id, paired: await phone.list(), directory: (await account.listPcs()).map((e) => e.server_id),
  });
  expect(y.f.app.context.services.devices.hasKey(mac.public_spki)).toBe(false);
  await pullMailbox(y, service);
  expect(y.f.app.context.services.devices.hasKey(mac.public_spki)).toBe(true);
  const { store: macStore, introduced } = await takeIntro(x, mac, "Mac app");
  expect(introduced.map((d) => [d.server_id, d.device_id])).toEqual([[y.identity.server_id, accountDeviceId(y.identity.server_id, mac.public_spki)]]);
  await connect(y, (await macStore.get(y.identity.server_id))!);
});

it("keeps an add the account service refused and sends it on the next try, so a PC that missed it still lets the device in", async () => {
  let refuse = true;
  const { x, y, phone, accountStore, key, onX, service, account } = await twoLinkedPcs({
    fetchWrap: (svc) => (async (input: RequestInfo | URL, init?: RequestInit) => refuse && new URL(input instanceof Request ? input.url : String(input)).pathname === "/v1/records"
      ? Response.json({ error: "mailbox_full" }, { status: 429 }) : svc.fetch(input, init)) as typeof fetch,
  });
  const mac = await accountKey();
  addMemberOn(x, onX, mac, "Mac app");
  await admitToAccount({
    fetch: await fetchOn(x, onX), service: account, key, account: ACCOUNT, joining: { key: mac.public_spki, label: "Mac app" },
    through: x.identity.server_id, paired: await phone.list(), directory: (await account.listPcs()).map((e) => e.server_id), store: accountStore,
  });
  await pullMailbox(y, service);
  expect(y.f.app.context.services.devices.hasKey(mac.public_spki)).toBe(false);
  refuse = false;
  await sendQueuedAdds({ service: account, store: accountStore, account: ACCOUNT });
  await sendQueuedAdds({ service: account, store: accountStore, account: ACCOUNT });
  expect(await accountStore.get("adds")).toBeUndefined();
  await pullMailbox(y, service);
  expect(y.f.app.context.services.devices.hasKey(mac.public_spki)).toBe(true);
});

describe("enrolling a PC this device brings into the account", () => {
  async function setUp() {
    const service = new FakeAccountService();
    const [x, y] = [pc({ accountService: { url: SERVICE, fetch: service.fetch } }), pc({ accountService: { url: SERVICE, fetch: service.fetch } })];
    const phone = new MemoryDeviceStore();
    const accountStore = memoryAccountStore();
    const key = await accountStore.key();
    const onX = await linkPc(x, phone, key, "p620");
    expect((await (await fetchOn(x, onX))("/api/account/enroll", { method: "POST", body: JSON.stringify({ account: ACCOUNT, records: [] }) })).ok).toBe(true);
    await qrPairing(y, phone, "nuc");
    const { account } = await accountClient(service, accountStore);
    await listPcsOn(account, [[x, "p620"]]);
    const approve = async (label: string): Promise<AccountKey> => {
      const joining = await accountKey();
      addMemberOn(x, onX, joining, label);
      await admitToAccount({
        fetch: await fetchOn(x, onX), service: account, key, account: ACCOUNT, joining: { key: joining.public_spki, label },
        through: x.identity.server_id, paired: await phone.list(), directory: [x.identity.server_id], store: accountStore,
      });
      return joining;
    };
    const disconnect = async (device: AccountKey) => removeFromAccount({ service: account, accountStore, relayStore: phone, key: device.public_spki, account: ACCOUNT, hereId: x.identity.server_id, here: await fetchOn(x, onX) });
    const linkY = async (): Promise<RelayDevice> => {
      const savedY = (await phone.get(y.identity.server_id))!;
      expect((await pcAccountStatus(await fetchOn(y, savedY))).account).toBeNull();
      await planEnroll(accountStore, y.identity.server_id, ACCOUNT);
      return linkThisDevice({ fetch: await fetchOn(y, savedY), device: savedY, key, account: ACCOUNT, store: phone });
    };
    const enrollY = async (onY: RelayDevice, extra: Partial<Parameters<typeof enrollPc>[0]> = {}) =>
      enrollPc({ fetch: await fetchOn(y, onY), store: accountStore, account: ACCOUNT, serverId: y.identity.server_id, ...extra });
    return { x, y, service, accountStore, account, key, onX, approve, disconnect, linkY, enrollY };
  }

  const patchStatus = async (at: Pc, saved: RelayDevice, transform: (body: Record<string, unknown>) => Record<string, unknown>, onCall?: (path: string) => Promise<void> | void) => {
    const base = await fetchOn(at, saved);
    return async (path: string, init?: RequestInit) => {
      const answer = await base(path, init);
      await onCall?.(path);
      return path.startsWith("/api/account/status") ? Response.json(transform(await answer.json() as Record<string, unknown>)) : answer;
    };
  };

  it("tombstones on the new PC the devices this phone removed, and adds the ones it approved, but no key a PC merely lists", async () => {
    const { x, y, accountStore, onX, approve, disconnect, linkY, enrollY } = await setUp();
    const [mac, lost, stranger] = [await approve("Mac app"), await approve("Lost phone"), await accountKey()];
    await disconnect(lost);
    addMemberOn(x, onX, stranger, "Stranger");
    expect((await enrollY(await linkY())).finished).toBe(true);
    const devices = y.f.app.context.services.devices;
    expect(devices.list(null, true).filter((r) => r.account_key !== undefined).map((r) => r.label)).toEqual(["Relay test", "Mac app"]);
    expect([devices.hasKey(mac.public_spki), devices.hasKey(stranger.public_spki), devices.hasKey(lost.public_spki), devices.isTombstoned(lost.public_spki)]).toEqual([true, false, false, true]);
    expect(await accountStore.get("enrolls")).toBeUndefined();
  });

  it("does not let back on the new PC a device another member removed, which this phone approved before", async () => {
    const { x, y, accountStore, onX, approve, linkY, enrollY } = await setUp();
    const [mac, other] = [await approve("Mac app"), await accountKey()];
    addMemberOn(x, onX, other, "Other phone");
    const remove = await signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key: mac.public_spki, issued_at: new Date().toISOString(), id: newRecordId(), signer: other.public_spki }, other.private_key);
    expect((await (await fetchOn(x, onX))("/api/account/records", { method: "POST", body: JSON.stringify({ records: [remove] }) })).ok).toBe(true);
    expect(x.f.app.context.services.devices.hasKey(mac.public_spki)).toBe(false);
    const onY = await linkY();
    const enrolled = await enrollY(onY, { others: [{ serverId: x.identity.server_id, fetch: await fetchOn(x, onX) }] });
    expect([enrolled.finished, enrolled.checked, y.f.app.context.services.devices.hasKey(mac.public_spki)]).toEqual([true, 1, false]);
    const ownKey = await accountStore.key();
    const mailed = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: mac.public_spki, label: "Mac app", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: ownKey.public_spki }, ownKey.private_key);
    const [outcome] = (await (await (await fetchOn(y, onY))("/api/account/records", { method: "POST", body: JSON.stringify({ records: [mailed] }) })).json() as { results: unknown[] }).results;
    expect(outcome).toMatchObject({ outcome: "refused", code: "removal_pending" });
  });

  it("waits for the next connection when no other PC of the account answers, and sends nothing meanwhile", async () => {
    const { y, approve, linkY, enrollY } = await setUp();
    await approve("Mac app");
    const onY = await linkY();
    const enrolled = await enrollY(onY, { others: [{ serverId: "f".repeat(32), fetch: async () => { throw new TypeError("offline"); } }] });
    expect([enrolled.finished, enrolled.checked, enrolled.of]).toEqual([false, 0, 1]);
    expect((await (await (await fetchOn(y, onY))("/api/account/status")).json() as { enrolling: boolean }).enrolling).toBe(true);
  });

  it.each([
    ["the only PC it read could not read its mailbox", (b: Record<string, unknown>) => ({ ...b, fresh: false }), false, [false, 0, [], true, false]],
    ["only PCs from before enrollments answered", ({ fresh: _, ...rest }: Record<string, unknown>) => rest, false, [true, 0, [], false, false]],
    ["a PC from before enrollments answers beside a newer one", ({ fresh: _, ...rest }: Record<string, unknown>) => rest, true, [true, 1, [], false, false]],
    ["a PC it read lost removal evidence", (b: Record<string, unknown>) => ({ ...b, blocked_all: true }), false, [true, 1, [], false, true]],
  ] as const)("sends no add when %s", async (_why, transform, besideNewer, [finished, checked, admitted, enrolling, full]) => {
    const { x, y, onX, approve, linkY, enrollY } = await setUp();
    const mac = await approve("Mac app");
    const patched = await patchStatus(x, onX, transform);
    const others = besideNewer
      ? [{ serverId: x.identity.server_id, fetch: await fetchOn(x, onX) }, { serverId: "e".repeat(32), fetch: patched }]
      : [{ serverId: x.identity.server_id, fetch: patched }];
    const enrolled = await enrollY(await linkY(), { others });
    expect([enrolled.finished, enrolled.checked, enrolled.admitted, y.f.app.context.services.devices.hasKey(mac.public_spki), y.f.app.context.services.accountHolds.enrolling(), y.f.app.context.services.accountHolds.full()])
      .toEqual([finished, checked, admitted, false, enrolling, full]);
  });

  it("sends no add when the account lists other PCs this device cannot read", async () => {
    const { y, approve, linkY, enrollY } = await setUp();
    const mac = await approve("Mac app");
    const enrolled = await enrollY(await linkY(), { others: [], listed: 1 });
    expect([enrolled.finished, enrolled.admitted, y.f.app.context.services.devices.hasKey(mac.public_spki)]).toEqual([true, [], false]);
  });

  it("sends a new PC from before enrollments its removes through records and no add", async () => {
    const { y, accountStore, approve, disconnect, linkY } = await setUp();
    const [mac, lost] = [await approve("Mac app"), await approve("Lost phone")];
    await disconnect(lost);
    const paths: string[] = [];
    const older = await patchStatus(y, await linkY(), ({ enrolling: _, ...rest }) => rest, (path) => { paths.push(path); });
    expect((await enrollOnPc({ fetch: older, store: accountStore, account: ACCOUNT, serverId: y.identity.server_id }))?.admitted).toEqual([]);
    expect(paths).not.toContain("/api/account/enroll");
    expect([y.f.app.context.services.devices.isTombstoned(lost.public_spki), y.f.app.context.services.devices.hasKey(mac.public_spki)]).toEqual([true, false]);
  });

  it("keeps the plan for a new PC from before enrollments when a removal is signed while it runs", async () => {
    const { y, accountStore, approve, disconnect, linkY } = await setUp();
    const [mac, lost] = [await approve("Mac app"), await approve("Lost phone")];
    await disconnect(lost);
    let removed = false;
    const older = await patchStatus(y, await linkY(), ({ enrolling: _, ...rest }) => rest, async (path) => {
      if (path === "/api/account/records" && !removed) { removed = true; await disconnect(mac); }
    });
    expect((await enrollOnPc({ fetch: older, store: accountStore, account: ACCOUNT, serverId: y.identity.server_id }))?.finished).toBe(false);
    expect(await accountStore.get("enrolls")).not.toBeUndefined();
  });

  it("introduces a device an unfinished attempt let in once the enrollment ends", async () => {
    const { x, y, onX, approve, disconnect, linkY, enrollY } = await setUp();
    const [mac, lost] = [await approve("Mac app"), await approve("Lost phone")];
    const onY = await linkY();
    const baseY = await fetchOn(y, onY);
    let removed = false;
    const racing = async (path: string, init?: RequestInit) => {
      const answer = await baseY(path, init);
      if (path === "/api/account/enroll" && !removed) { removed = true; await disconnect(lost); }
      return answer;
    };
    const others = async () => [{ serverId: x.identity.server_id, fetch: await fetchOn(x, onX) }];
    expect((await enrollY(onY, { fetch: racing, others: await others(), pc: pcMeta(y) })).finished).toBe(false);
    expect((await enrollY(onY, { others: await others(), pc: pcMeta(y) })).finished).toBe(true);
    expect((await takeIntro(x, mac, "Mac app")).introduced.map((p) => p.server_id)).toEqual([y.identity.server_id]);
  });

  it("keeps the introductions a PC could not take, and sends them on the next connection", async () => {
    const { x, y, accountStore, onX, approve, linkY, enrollY } = await setUp();
    const mac = await approve("Mac app");
    const onY = await linkY();
    const baseX = await fetchOn(x, onX);
    const failing = async (path: string, init?: RequestInit) => path === "/api/account/introduce" ? Promise.reject(new TypeError("connection lost")) : baseX(path, init);
    const first = await enrollY(onY, { others: [{ serverId: x.identity.server_id, fetch: failing }], pc: pcMeta(y) });
    expect([first.finished, first.admitted]).toEqual([false, [mac.public_spki]]);
    expect((await enrollY(onY, { others: [{ serverId: x.identity.server_id, fetch: await fetchOn(x, onX) }], pc: pcMeta(y) })).finished).toBe(true);
    expect(await accountStore.get("enrolls")).toBeUndefined();
    expect((await takeIntro(x, mac, "Mac app")).introduced.map((p) => p.server_id)).toEqual([y.identity.server_id]);
  });

  it("brings the devices another PC lists into the new PC, and introduces the new PC to them there", async () => {
    const { x, y, onX, approve, linkY, enrollY } = await setUp();
    const [mac, other, tablet] = [await approve("Mac app"), await approve("Other phone"), await accountKey()];
    const tabletAdd = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: tablet.public_spki, label: "Tablet", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: other.public_spki }, other.private_key);
    expect((await (await fetchOn(x, savedFor(x, other, "Other phone")))("/api/account/records", { method: "POST", body: JSON.stringify({ records: [tabletAdd] }) })).ok).toBe(true);
    expect((await enrollY(await linkY(), { others: [{ serverId: x.identity.server_id, fetch: await fetchOn(x, onX) }], pc: pcMeta(y) })).finished).toBe(true);
    for (const d of [mac, other, tablet]) expect(y.f.app.context.services.devices.hasKey(d.public_spki)).toBe(true);
    const { introduced } = await takeIntro(x, tablet, "Tablet");
    expect(introduced.map((d) => d.server_id)).toEqual([y.identity.server_id]);
    await connect(y, introduced[0]!);
  });

  async function removedByAnother(setup: Awaited<ReturnType<typeof setUp>>) {
    const { x, onX, accountStore, approve } = setup;
    const [mac, other] = [await approve("Mac app"), await approve("Other phone")];
    const remove = await signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key: mac.public_spki, issued_at: new Date().toISOString(), id: newRecordId(), signer: other.public_spki }, other.private_key);
    expect((await (await fetchOn(x, savedFor(x, other, "Other phone")))("/api/account/records", { method: "POST", body: JSON.stringify({ records: [remove] }) })).ok).toBe(true);
    await keepRemovals({ store: accountStore, account: ACCOUNT, removals: (await pcAccountStatus(await fetchOn(x, onX))).removals });
    return { mac, other, remove };
  }

  it("relays another member's removal to the new PC as it was signed, with the add that lets its signer in, so the key is tombstoned there", async () => {
    const setup = await setUp();
    const { mac, other, remove } = await removedByAnother(setup);
    expect((await setup.enrollY(await setup.linkY())).finished).toBe(true);
    const devices = setup.y.f.app.context.services.devices;
    expect([devices.hasKey(other.public_spki), devices.isTombstoned(mac.public_spki), devices.hasKey(mac.public_spki)]).toEqual([true, true, false]);
    expect(devices.accountRemovals()).toEqual([remove]);
  });

  it("relays removals in the order they were signed, so a member's removal comes after the ones it signed", async () => {
    const setup = await setUp();
    const { other, remove } = await removedByAnother(setup);
    const { remove: removal } = await setup.disconnect(other);
    const onY = await setup.linkY();
    const sent: string[] = [];
    const watching = async (path: string, init?: RequestInit) => {
      if (path === "/api/account/enroll") sent.push(...(JSON.parse(String(init?.body)) as { records: { id: string }[] }).records.map(({ id }) => id));
      return (await fetchOn(setup.y, onY))(path, init);
    };
    expect((await setup.enrollY(onY, { fetch: watching })).finished).toBe(true);
    expect(sent).toEqual([remove.id, removal.id]);
  });

  it("still keeps the removals a device signed before this phone removed it, and none it signed after", async () => {
    const { x, accountStore, approve, disconnect } = await setUp();
    const [mac, other] = [await approve("Mac app"), await approve("Other phone")];
    const signedBy = (at: string) => signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key: mac.public_spki, issued_at: at, id: newRecordId(), signer: other.public_spki }, other.private_key);
    const before = await signedBy(new Date(Date.now() - 60_000).toISOString());
    await disconnect(other);
    const after = await signedBy(new Date(Date.now() + 60_000).toISOString());
    expect(x.f.app.context.services.devices.hasKey(other.public_spki)).toBe(false);
    await keepRemovals({ store: accountStore, account: ACCOUNT, removals: [before, after] });
    expect(Object.values(await accountStore.get("removals") ?? {})).toEqual([before]);
  });

  it("leaves be a pairing made on the new PC after the relayed removal was signed", async () => {
    const setup = await setUp();
    const { mac, other } = await removedByAnother(setup);
    const onY = await setup.linkY();
    const devices = setup.y.f.app.context.services.devices;
    expect((await (await relayConnection(setup.y.f, { serverId: setup.y.identity.server_id })).pair(devices.startPairing().code, mac.public_spki)).role).toBe("drive");
    expect((await setup.enrollY(onY)).finished).toBe(true);
    if (!devices.hasKey(other.public_spki)) addMemberOn(setup.y, onY, other, "Other phone");
    await setup.y.f.app.context.services.accountMailbox.pull();
    expect(devices.hasKey(mac.public_spki)).toBe(true);
  });

  it("keeps and relays no removal it cannot check: unsigned, forged, another account's, or signed by a key this phone never approved", async () => {
    const setup = await setUp();
    const [mac, stranger] = [await setup.approve("Mac app"), await accountKey()];
    const signed = (signer: AccountKey, account = ACCOUNT) => signAccountRecord({ v: 1, kind: "remove", account, key: mac.public_spki, issued_at: new Date().toISOString(), id: newRecordId(), signer: signer.public_spki }, signer.private_key);
    const genuine = await signed(setup.key);
    await keepRemovals({ store: setup.accountStore, account: ACCOUNT, removals: [
      { key: mac.public_spki, removed_at: new Date().toISOString() },
      { ...genuine, issued_at: "2020-01-01T00:00:00.000Z" },
      await signed(setup.key, "acct_2"),
      await signed(stranger),
      "not a record",
    ] });
    expect(await setup.accountStore.get("removals")).toBeUndefined();
    const onY = await setup.linkY();
    const sent: unknown[] = [];
    const watching = async (path: string, init?: RequestInit) => {
      if (path === "/api/account/enroll") sent.push(...(JSON.parse(String(init?.body)) as { records: unknown[] }).records);
      return (await fetchOn(setup.y, onY))(path, init);
    };
    expect((await setup.enrollY(onY, { fetch: watching })).finished).toBe(true);
    expect(sent.filter((r) => (r as { kind?: string }).kind === "remove")).toEqual([]);
    expect(setup.y.f.app.context.services.devices.isTombstoned(mac.public_spki)).toBe(false);
  });

  it("signs nothing a PC's status names: a PC that lists a removal it never got cannot take a device off the account", async () => {
    const { x, y, service, accountStore, account, key, approve, linkY } = await setUp();
    const mac = await approve("Mac app");
    const onY = await linkY();
    await listPcsOn(account, [[y, "nuc"]]);
    const before = await accountStore.get("devices");
    const tampered = await patchStatus(y, onY, (b) => ({
      ...b, removed: [{ key: mac.public_spki, removed_at: new Date().toISOString() }, { key: key.public_spki, removed_at: new Date().toISOString() }],
    }));
    expect((await enrollOnPc({ fetch: tampered, store: accountStore, account: ACCOUNT, serverId: y.identity.server_id }))?.finished).toBe(true);
    expect([await accountStore.get("devices"), await accountStore.get("adds")]).toEqual([before, undefined]);
    for (const at of [x, y]) expect(service.mailbox(at.identity.server_id, ACCOUNT)).toEqual([]);
    expect(x.f.app.context.services.devices.hasKey(mac.public_spki)).toBe(true);
  });

  it("keeps the later signed record of a device, so an approval that finishes late cannot undo its removal", async () => {
    const store = memoryAccountStore();
    const [key, mac] = [await accountKey(), await accountKey()];
    const sign = (kind: "add" | "remove", at: string) => signAccountRecord(kind === "add"
      ? { v: 1, kind, account: ACCOUNT, key: mac.public_spki, label: "Mac app", role: "drive", issued_at: at, id: newRecordId(), signer: key.public_spki }
      : { v: 1, kind, account: ACCOUNT, key: mac.public_spki, issued_at: at, id: newRecordId(), signer: key.public_spki }, key.private_key);
    const removal = await sign("remove", "2026-11-05T10:00:01.000Z");
    await rememberDevice(store, removal);
    await rememberDevice(store, await sign("add", "2026-11-05T10:00:00.000Z"));
    expect((await store.get("devices"))?.[mac.public_spki]).toEqual(removal);
    const again = await sign("add", "2026-11-05T10:00:02.000Z");
    await rememberDevice(store, again);
    expect((await store.get("devices"))?.[mac.public_spki]).toEqual(again);
  });

  it("does not call an enrollment finished when a removal was signed while it ran", async () => {
    const { y, approve, disconnect, linkY, enrollY } = await setUp();
    const [mac, lost] = [await approve("Mac app"), await approve("Lost phone")];
    await disconnect(lost);
    const onY = await linkY();
    const baseY = await fetchOn(y, onY);
    let removed = false;
    const racing = async (path: string, init?: RequestInit) => {
      const answer = await baseY(path, init);
      if (!removed) { removed = true; await disconnect(mac); }
      return answer;
    };
    expect((await enrollY(onY, { fetch: racing })).finished).toBe(false);
    expect(y.f.app.context.services.devices.isTombstoned(mac.public_spki)).toBe(false);
    expect((await enrollY(onY)).finished).toBe(true);
    expect(y.f.app.context.services.devices.isTombstoned(mac.public_spki)).toBe(true);
  });

  it("tries again on the next connection until every record's outcome is known", async () => {
    const { y, accountStore, approve, disconnect, linkY, enrollY } = await setUp();
    const lost = await approve("Lost phone");
    await disconnect(lost);
    const onY = await linkY();
    const baseY = await fetchOn(y, onY);
    await expect(enrollY(onY, { fetch: async (path, init) => { await baseY(path, init); throw new TypeError("connection lost"); } })).rejects.toBeInstanceOf(TypeError);
    expect(await accountStore.get("enrolls")).toEqual({ [y.identity.server_id]: { account: ACCOUNT, done: [] } });
    expect((await enrollY(onY)).finished).toBe(true);
    expect([y.f.app.context.services.devices.isTombstoned(lost.public_spki), await accountStore.get("enrolls")]).toEqual([true, undefined]);
    expect((await enrollY(onY, { fetch: async () => { throw new Error("no request expected"); } })).finished).toBe(true);
  });

  it("keeps a record the PC could not decide on for the next try", async () => {
    const { y, accountStore, approve, disconnect, linkY, enrollY } = await setUp();
    await disconnect(await approve("Lost phone"));
    const onY = await linkY();
    const busy = async (path: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { records: { id: string }[] };
      return path === "/api/account/enroll" ? Response.json({ results: sent.records.map(({ id }) => ({ id, outcome: "refused", code: "account_unavailable" })) }) : (await fetchOn(y, onY))(path, init);
    };
    expect((await enrollY(onY, { fetch: busy })).finished).toBe(false);
    expect((await accountStore.get("enrolls"))?.[y.identity.server_id]?.done).toEqual([]);
  });
});

describe("approving a device that asks to join the account", () => {
  let clock = Date.now();
  async function setUp() {
    clock = Date.now();
    const fake = new FakeAccountService(() => clock);
    const { store, account: service } = await accountClient(fake);
    const pcKey = generateKeyPair().publicKey;
    const X = deriveServerId(pcKey);
    await service.putPc(X, { label: "p620", public_key: hexOf(pcKey), relay: RELAY });
    const mac = await accountKey();
    await service.postAdmission(X, "Mac app", mac.public_spki);
    return { fake, store, service, mac, X };
  }
  const joinReq = (key: string, extra: Partial<Parameters<typeof approveJoin>[0]["request"]> = {}) => ({
    id: "r1", label: "Mac app", intent: "account" as const, choices: ["111111", "222222", "333333"] as [string, string, string], expires_at: "", key, ...extra,
  });

  it("reads who is asking from the account service: the system the device sent and the place it rang from", async () => {
    const { fake, service, X } = await setUp();
    fake.requestPlace = { country: "KR", city: "Seoul" };
    await service.postAdmission(X, "iPhone", (await accountKey()).public_spki, "ios");
    expect((await service.recentAdmissions()).map(({ label, os, country, city }) => ({ label, os, country, city }))).toEqual([
      { label: "Mac app", os: null, country: null, city: null },
      { label: "iPhone", os: "ios", country: "KR", city: "Seoul" },
    ]);
  });

  it("refuses when the PC shows a key the account service never saw join at that PC", async () => {
    const { fake, service, X } = await setUp();
    const decisions: string[] = [];
    let admitted = false;
    const outcome = approveJoin({
      request: joinReq((await accountKey()).public_spki), digits: "111111", through: X, service,
      decide: async (d) => { decisions.push(d); }, admit: async () => { admitted = true; },
    });
    await expect(outcome).rejects.toBeInstanceOf(UnverifiedJoinError);
    expect([decisions, admitted, fake.admissions().length > 0]).toEqual([["decline"], false, true]);
  });

  it("approves and adds the device the account service saw join at that PC", async () => {
    const { service, mac, X } = await setUp();
    const decisions: string[] = [];
    let admitted = false;
    await approveJoin({
      request: joinReq(mac.public_spki), digits: "222222", through: X, service,
      decide: async (d, digits) => { decisions.push(`${d}:${digits}`); }, admit: async () => { admitted = true; },
    });
    expect([decisions, admitted]).toEqual([["approve:222222"], true]);
  });

  it("on a PC that lets devices in by the list, does what the list needs before it approves, and approves nothing where that fails", async () => {
    const { service, mac, X } = await setUp();
    const request = joinReq(mac.public_spki);
    const order: string[] = [];
    await approveJoin({
      request, digits: "222222", through: X, service,
      before: async (a) => { order.push(`before:${a.label}`); }, decide: async (d) => { order.push(d); }, admit: async () => { order.push("admit"); },
    });
    expect(order).toEqual(["before:Mac app", "approve", "admit"]);
    const refused: string[] = [];
    await expect(approveJoin({
      request, digits: "222222", through: X, service,
      before: async () => { throw new ListAllowError("budget", 60_000); }, decide: async (d) => { refused.push(d); }, admit: async () => { refused.push("admit"); },
    })).rejects.toBeInstanceOf(ListAllowError);
    expect(refused).toEqual([]);
    const alone: string[] = [];
    await approveJoin({ request: { ...request, intent: "pc" }, digits: "222222", through: X, service, before: async () => { alone.push("before"); }, decide: async (d) => { alone.push(d); }, admit: async () => {} });
    expect(alone).toEqual(["approve"]);
  });

  it("adds the device under the name it gave the account service, not the one the PC shows", async () => {
    const { service, mac, X } = await setUp();
    let joining = "";
    await approveJoin({ request: joinReq(mac.public_spki, { label: "Hako's Mac" }), digits: "111111", through: X, service, decide: async () => {}, admit: async (a) => { joining = a.label; } });
    expect(joining).toBe("Mac app");
  });

  it("refuses to approve when the device asked again with other details after the card was shown", async () => {
    const { service, mac, X } = await setUp();
    const shown = vouchedAdmission(await service.recentAdmissions(), X, mac.public_spki, Date.now())!;
    clock += 1_000;
    await service.postAdmission(X, "Other name", mac.public_spki, "windows");
    const decisions: string[] = [];
    await expect(approveJoin({ request: joinReq(mac.public_spki), digits: "111111", through: X, service, shown, decide: async (d) => { decisions.push(d); }, admit: async () => {} })).rejects.toBeInstanceOf(AdmissionChangedError);
    expect(decisions).toEqual([]);
  });

  it("refuses to approve when the card showed no admission but one turned up since", async () => {
    const { service, mac, X } = await setUp();
    const decisions: string[] = [];
    await expect(approveJoin({ request: joinReq(mac.public_spki), digits: "111111", through: X, service, shown: null, decide: async (d) => { decisions.push(d); }, admit: async () => {} })).rejects.toBeInstanceOf(AdmissionChangedError);
    expect(decisions).toEqual([]);
  });

  it("refuses an admission shown for another key or PC, even with the same details", async () => {
    const { service, mac, X } = await setUp();
    const vouched = vouchedAdmission(await service.recentAdmissions(), X, mac.public_spki, Date.now())!;
    for (const shown of [{ ...vouched, key: "other-key" }, { ...vouched, server_id: "f".repeat(32) }]) {
      await expect(approveJoin({ request: joinReq(mac.public_spki), digits: "111111", through: X, service, shown, decide: async () => {}, admit: async () => {} })).rejects.toBeInstanceOf(AdmissionChangedError);
    }
  });

  it("keeps the newest admission even when its name has nothing left once made plain", async () => {
    const { service, mac, X } = await setUp();
    clock += 1_000;
    await service.postAdmission(X, "\u202E\u2066", mac.public_spki, "windows");
    expect(vouchedAdmission(await service.recentAdmissions(), X, mac.public_spki, clock)).toMatchObject({ os: "windows", label: "Device" });
  });

  it("reads a device's name as one plain line a signed add takes: no bidi or control characters, single spaces", async () => {
    const { service, X } = await setUp();
    const [phone, member] = [await accountKey(), await accountKey()];
    await service.postAdmission(X, "  Hako\u202E's   iPhone\u2066 ", phone.public_spki);
    const label = (await service.recentAdmissions()).find((a) => a.key === phone.public_spki)!.label;
    expect(label).toBe("Hako's iPhone");
    expect(await readAccountRecord(await signAccountRecord({
      v: 1, kind: "add", account: ACCOUNT, key: phone.public_spki, label, role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: member.public_spki,
    }, member.private_key))).not.toBeNull();
  });

  it("vouches with the newest fresh admission of that key at that PC, whatever order the service lists them in", () => {
    const now = Date.parse("2026-11-07T00:10:00.000Z");
    const admission = (label: string, minutesAgo: number, server_id = "pc-x", key = "k") => ({ key, label, server_id, at: new Date(now - minutesAgo * 60_000).toISOString(), os: null, country: null, city: null });
    const listed = [admission("newest", 1), admission("older", 5), admission("stale", 11), admission("other pc", 0, "pc-y"), admission("other key", 0, "pc-x", "k2")];
    expect([vouchedAdmission(listed, "pc-x", "k", now)?.label, vouchedAdmission([...listed].reverse(), "pc-x", "k", now)?.label, vouchedAdmission([admission("stale", 11)], "pc-x", "k", now)]).toEqual(["newest", "newest", undefined]);
    const tied = [admission("first", 2), admission("second", 2)];
    expect(vouchedAdmission(tied, "pc-x", "k", now)?.label).toBe(vouchedAdmission([...tied].reverse(), "pc-x", "k", now)?.label);
  });

  it("declines another PC of the account vouched for when the account service never saw its key ask at that PC", async () => {
    const { service, X } = await setUp();
    const decisions: string[] = [];
    let admitted = false;
    await expect(approveJoin({
      request: joinReq((await accountKey()).public_spki, { label: "Ovis on Desk", intent: "pc", vouched: true }), digits: "111111", through: X, service,
      decide: async (d) => { decisions.push(d); }, admit: async () => { admitted = true; },
    })).rejects.toBeInstanceOf(UnverifiedJoinError);
    expect([decisions, admitted]).toEqual([["decline"], false]);
  });

  it.each(["listed", "different ID", "unlisted", "unconfirmed", "incomplete pairing", "new", "unreadable new window", "introduction", "directory unavailable"] as const)("vouched tap checks the member's own completed PC: %s", async (scenario) => {
    const { fake, store, service, X, mac } = await setUp();
    const a = pc();
    const paired = new MemoryDeviceStore();
    const key = await accountKey();
    const saved = { server_id: a.identity.server_id, server_public_key: a.identity.public_key, relay: RELAY, device_id: "checked", label: "local", ...key, account: ACCOUNT };
    await paired.update(X, () => ({ ...saved, server_id: X }));
    await paired.update(saved.server_id, () => ({ ...saved, ...(scenario === "introduction" ? { introduced_at: Date.now() } : {}),
      account_enrollment: { account: ACCOUNT, state: scenario === "incomplete pairing" ? "pending" : "complete" } }));
    if (scenario !== "unlisted") await service.putPc(saved.server_id, { label: "Directory PC", relay: saved.relay, public_key: hexOf(saved.server_public_key) });
    const listed = await service.listPcs();
    const directory = spyOn(service, "listPcs");
    const unreadable = new AccountService({ store, fetch: async (input, init) => {
      const answer = await fake.fetch(input, init);
      if (new URL(String(input instanceof Request ? input.url : input)).pathname !== "/v1/pcs" || (init?.method ?? "GET") !== "GET") return answer;
      const { pcs } = await answer.json() as { pcs: Record<string, unknown>[] };
      return Response.json({ pcs: pcs.map((p) => ({ ...p, last_seen_at: new Date().toISOString(), new_until: "soon" })) });
    } });
    if (scenario === "directory unavailable") directory.mockRejectedValue(new Error("offline"));
    else if (scenario === "unreadable new window") directory.mockImplementation(() => unreadable.listPcs());
    else directory.mockResolvedValue(listed.map((p) => ({ ...p, last_seen_at: scenario === "unconfirmed" ? null : new Date().toISOString(), new_until: scenario === "new" ? new Date(Date.now() + 60_000).toISOString() : null })));
    const decisions: string[] = [];
    try {
      const outcome = approveJoin({
        request: { id: "r1", label: "Asker label", intent: "pc", vouched: true, choices: [], expires_at: "", key: mac.public_spki, proven_server_id: scenario === "different ID" ? deriveServerId(generateKeyPair().publicKey) : saved.server_id },
        through: X, service, pc: { account: ACCOUNT, accountKey: key.public_spki, paired }, shownPc: "Directory PC",
        shown: vouchedAdmission(await service.recentAdmissions(), X, mac.public_spki, Date.now()) ?? null,
        decide: async (d, digits) => { decisions.push(`${d}:${String(digits)}`); }, admit: async () => { throw new Error("vouched joins never sign an add"); },
      });
      if (scenario === "listed") { await outcome; expect(decisions).toEqual(["approve:undefined"]); }
      else { await expect(outcome).rejects.toThrow(); expect(decisions).not.toContain("approve:undefined"); }
    } finally { directory.mockRestore(); }
  });

  it("approves a request for this PC only without adding the device to the account", async () => {
    const { service, X } = await setUp();
    let admitted = false;
    await approveJoin({ request: joinReq((await accountKey()).public_spki, { label: "Phone", intent: "pc" }), digits: "333333", through: X, service, decide: async () => {}, admit: async () => { admitted = true; } });
    expect(admitted).toBe(false);
  });
});

it("links a device that just paired over a connection of its own, as the session that paired cannot yet", async () => {
  const x = pc();
  const store = new MemoryDeviceStore();
  const key = await accountKey();
  const pairing = await relayConnection(x.f, { serverId: x.identity.server_id });
  const admitted = await pairing.pair(x.f.app.context.services.devices.startPairing().code, key.public_spki);
  const device = await store.update(x.identity.server_id, () => ({ ...savedFor(x, key, "Phone"), device_id: admitted.device_id }));
  await expect(linkThisDevice({ fetch: pcFetch(pairing), device, key, account: ACCOUNT, store })).rejects.toMatchObject({ code: "link_not_owner" });
  await linkThisDevice({ fetch: await fetchOn(x, device), device, key, account: ACCOUNT, store });
  expect(await pcAccountStatus(await fetchOn(x, device))).toEqual({ account: ACCOUNT, unlinked: [], removals: [], adds: [], blocked: [], enrolling: true });
});

it("leaves the account from this device: every PC revokes it from its mailbox, and this device forgets the key and its pairings", async () => {
  const { x: a, y: b, phone, accountStore, key, service, account } = await twoLinkedPcs();
  expect((await leaveAccount({ service: account, accountStore, relayStore: phone, session: (await account.session())! })).unconfirmed).toEqual([]);
  expect([await phone.list(), await accountStore.get("session")]).toEqual([[], undefined]);
  for (const at of [a, b]) {
    expect(at.f.app.context.services.devices.hasKey(key.public_spki)).toBe(true);
    await pullMailbox(at, service);
    expect(at.f.app.context.services.devices.hasKey(key.public_spki)).toBe(false);
  }
});

it("disconnects a lost device from every PC: at once on the PC this window is in, from the mailbox on the others", async () => {
  const { x, y, key, service, lost, removeLost } = await twoLinkedPcs({ addLost: true });
  expect([(await removeLost()).queued, x.f.app.context.services.devices.hasKey(lost!.public_spki), y.f.app.context.services.devices.hasKey(lost!.public_spki)]).toEqual([[y.identity.server_id], false, true]);
  await pullMailbox(y, service);
  expect([y.f.app.context.services.devices.hasKey(lost!.public_spki), x.f.app.context.services.devices.hasKey(key.public_spki)]).toEqual([false, true]);
});

it("names a PC this device is linked on that the account does not list, instead of passing it over", async () => {
  const { x, y, lost, removeLost } = await twoLinkedPcs({ listY: false, addLost: true });
  expect([(await removeLost()).unconfirmed, x.f.app.context.services.devices.hasKey(lost!.public_spki)]).toEqual([[y.identity.server_id], false]);
});

it("still disconnects it on the PC in view when the account service refuses the mailbox, and names the others", async () => {
  const { x, y, lost, removeLost } = await twoLinkedPcs({
    addLost: true,
    fetchWrap: (svc) => (input, init) => new URL(input instanceof Request ? input.url : String(input)).pathname === "/v1/records"
      ? Promise.resolve(Response.json({ error: "mailbox_full" }, { status: 429 })) : svc.fetch(input, init),
  });
  expect([(await removeLost()).unconfirmed, x.f.app.context.services.devices.hasKey(lost!.public_spki)]).toEqual([[y.identity.server_id], false]);
});

it("keeps a pairing the account does not list when this device leaves, and says which", async () => {
  const { y: hidden, phone, accountStore, key, account } = await twoLinkedPcs({ listY: false });
  const { unconfirmed } = await leaveAccount({ service: account, accountStore, relayStore: phone, session: (await account.session())! });
  expect([unconfirmed, (await phone.list()).map((d) => d.server_id)]).toEqual([[hidden.identity.server_id], [hidden.identity.server_id]]);
  expect((await accountStore.key()).public_spki).not.toBe(key.public_spki);
  expect((await phone.get(hidden.identity.server_id))!.public_spki).toBe(key.public_spki);
});

it("names the PCs a disconnect cannot reach, where this device is not a member, instead of claiming every PC", async () => {
  const { x, y, service, lost, removeLost } = await twoLinkedPcs({ linkY: false, addLost: true });
  expect([(await removeLost()).unconfirmed, service.mailbox(y.identity.server_id, ACCOUNT), x.f.app.context.services.devices.hasKey(lost!.public_spki)]).toEqual([[y.identity.server_id], [], false]);
});

it("keeps the account key it linked to when the PC's answer is lost, so the next sign-in can try it", async () => {
  const x = pc();
  const store = new MemoryDeviceStore();
  const key = await accountKey();
  const saved = await qrPairing(x, store, "p620");
  const base = await fetchOn(x, saved);
  await expect(linkThisDevice({ fetch: async (path, init) => { await base(path, init); throw new TypeError("connection lost"); }, device: saved, key, account: ACCOUNT, store })).rejects.toBeInstanceOf(TypeError);
  const after = await store.get(x.identity.server_id);
  expect([after?.public_spki, after?.pending_key?.public_spki]).toEqual([saved.public_spki, key.public_spki]);
  await connect(x, { ...after!, private_key: after!.pending_key!.private_key, public_spki: after!.pending_key!.public_spki });
});

it("introduces only the PCs the approver is in the account on, not a pairing it has not linked yet", async () => {
  const { x, y, phone, key, onX, account } = await twoLinkedPcs({ listY: false });
  await qrPairing(pc(), phone, "old-desktop");
  const mac = await accountKey();
  addMemberOn(x, onX, mac, "Mac app");
  await admitToAccount({ fetch: await fetchOn(x, onX), service: account, key, account: ACCOUNT, joining: { key: mac.public_spki, label: "Mac app" }, through: x.identity.server_id, paired: await phone.list(), directory: [] });
  const { introduced } = await takeIntro(x, mac, "Mac app");
  expect(introduced.map((d) => d.server_id)).toEqual([y.identity.server_id]);
  expect(introduced[0]?.introduced_at).toBeGreaterThan(0);
});

it("does not count a PC as reached when this device holds the account key there but the PC never confirmed it a member", async () => {
  const { y, phone, accountStore, key, account, removeLost } = await twoLinkedPcs({ linkY: false, addLost: true });
  await phone.update(y.identity.server_id, () => ({ ...savedFor(y, key, "Phone"), device_id: "ab".repeat(8) }));
  expect((await removeLost()).unconfirmed).toEqual([y.identity.server_id]);
  expect((await leaveAccount({ service: account, accountStore, relayStore: phone, session: (await account.session())! })).unconfirmed).toEqual([y.identity.server_id]);
});
