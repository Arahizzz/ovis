/**
 * A PC pinned to its account's signed list (docs/account.md, "The account's signed list on a PC"): it lets its
 * account's devices in by the list alone. Covers the contract suite plus independent adversarial review findings/pins
 * (enforcement review R1-R16 and PC join review P7).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { entryFromText, entryHash } from "../../shared/account-list-entry.ts";
import { pinList, readSave, startRead, takePage, writeSave } from "../../shared/account-list-follower.ts";
import type { LineProof } from "../../shared/account-list-invite.ts";
import { newInvite, readJoinLine } from "../../shared/account-list-join.ts";
import { cardBinding, signCard } from "../../shared/account-list.ts";
import { accountDeviceId, exportAccountKey, newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { tempDir } from "../../shared/fs-test-helpers.ts";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import { ACCOUNT_LIST_FEATURE, ACCOUNT_OPENS_ALL_FEATURE, FrameType } from "../../shared/relay-mux.ts";
import { pairCommitment, randomPairNonce, toBase64Url } from "../../shared/relay-pair-sas.ts";
import { handleRequest } from "../dispatch.ts";
import { privateStateFs } from "../private-state.ts";
import { loadRelayIdentity, rotateRelayIdentity } from "../relay/identity.ts";
import { bounded, deferred, relayAccountFixture, relayConnection, relayDevice, relayFixture, TestClock } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE, STALE_READ_MS } from "./account-devices.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { keyProofPc, provingDevice } from "./key-proof.test-helpers.ts";
import { ADD_POLL_MS, ListAdd } from "./list-add.ts";
import { ACCOUNT_LIST_FILE, ACCOUNT_LIST_OWED_FILE } from "./list-follow.ts";
import { ACCOUNT_LIST_KEYS_FILE, ListKeyStore } from "./list-keys.ts";
import { compared, joinPcFixture, listMember, memberCard, TestList, testTime, type JoinPcFixture, type ListMember } from "./list.test-helpers.ts";
import { ACCOUNT, pressInto, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { AccountServiceRefusal } from "./mailbox.ts";
import { pressOnce } from "./one-press.ts";
import { ask, phone, sendLink, SERVER_ID, signedInWith, vouchFor } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { applyAccountRecords, listNamingOf } from "./records.ts";

const closes: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

type Signer = { keys: CryptoKeyPair; publicKey: string; id: string };
type ReachHook = (request: Request) => Promise<Response | undefined>;

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!done()) { if (performance.now() > deadline) throw new Error(what); await Bun.sleep(5); }
}

const closedReason = (link: { serverError: Promise<unknown> }, ms = 2_000) =>
  bounded(link.serverError.then(String), ms).catch(() => "still open");

const errorCode = async (response: Response | null | undefined) =>
  [response?.status, ((await response!.json()) as { error?: { code?: string } }).error?.code];

async function listedPc(options: { list?: boolean } = {}) {
  const time = testTime((fn) => closes.push(fn));
  const service = new FakeAccountService();
  service.opensAll = true;
  service.listAccounts = "*";
  const reach: { away: boolean; hook?: ReachHook } = { away: false };
  const control = { stallLogAfter: null as number | null, logCalls: 0, stalled: 0, releases: [] as (() => void)[] };
  closes.push(() => { for (const release of control.releases.splice(0)) release(); });
  const accountService = {
    url: "https://account.test",
    fetch: async (request: Request) => {
      if (reach.away) throw new Error("The account service is away");
      if (new URL(request.url).pathname === "/v2/pc/list/log" && control.stallLogAfter !== null && ++control.logCalls > control.stallLogAfter) {
        control.stalled++;
        await new Promise<void>((_, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("aborted")));
          control.releases.push(() => reject(new Error("released")));
        });
      }
      return await reach.hook?.(request) ?? await service.fetch(request);
    },
  };
  const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, { accountOpensAll: true, accountService });
  closes.push(() => fixture.close());
  const serverId = await registerSnapshotPc(service, fixture);
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = await exportAccountKey(keys.publicKey);
  service.registerDevice(ACCOUNT, publicKey, "Laptop");
  expect(await fixture.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const { services } = fixture.app.context;
  services.devices.useClock(time.waits);
  const endpoint = bytesToHex(importPublicKey(services.relay.currentIdentity()!.public_key));
  const list = services.accountList!;
  const idOf = (m: ListMember): Signer => ({ keys: m.keys, publicKey: m.key, id: accountDeviceId(serverId, m.key) });
  const own: Signer = { keys: member.keys, publicKey: member.publicKey, id: member.id };
  const pull = async () => { await services.accountMailbox.pull(); await list.settled(); };
  const tick = async () => { list.tick(); await list.settled(); };
  const open = async (device: Signer, features: readonly string[] = []) => {
    const link = await relayConnection(fixture, { serverId });
    await link.auth(device, features);
    return link;
  };
  const signsIn = async (device: Signer): Promise<"drive" | "watch" | null> =>
    await (await relayConnection(fixture, { serverId })).auth(device).then((ok) => ok.role, () => null);
  const rowKeys = () => services.accountRows!.rows().map((row) => row.key).sort();
  const labelOf = (key: string) => services.accountRows!.rows().find((row) => row.key === key)?.label;
  const waitLabel = async (key: string, target?: string) => {
    for (let turn = 0; turn < (target === undefined ? 20 : 50); turn++) {
      if (target !== undefined && labelOf(key) === target) break;
      await list.settled();
    }
    return labelOf(key);
  };
  const laptop = await listMember(keys);
  const account = options.list === false ? null : await TestList.start(service, ACCOUNT, undefined, time.seconds);
  if (account !== null) { await account.addDevice(laptop); await pull(); }
  return {
    fixture, member, own, service, serverId, reach, control, accountService, time, services, endpoint, list,
    account: account!, laptop, first: account?.first as ListMember,
    idOf, pull, tick, open, signsIn, rowKeys, labelOf, waitLabel,
    advanceHold: () => time.advance(JOIN_HOLD_MS + 1_000),
    reader: { server_id: serverId },
  };
}
type ListedPc = Awaited<ReturnType<typeof listedPc>>;

async function pinPc(pc: ListedPc) {
  expect(await pc.list.wantList(pc.account.id)).toMatchObject({ status: { pinned: false, want: pc.account.id } });
  await pc.account.addPostedPc(pc.endpoint);
  await pc.pull();
  expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in", list: pc.account.id });
}

async function pinnedPc() {
  const pc = await listedPc();
  await pinPc(pc);
  pc.advanceHold();
  return pc;
}

async function withHook<T>(pc: ListedPc, hook: ReachHook, fn: () => Promise<T>): Promise<T> {
  pc.reach.hook = hook;
  try { return await fn(); } finally { pc.reach.hook = undefined; }
}

async function v1Add(pc: ListedPc, device: ListMember, label: string, devices = pc.services.devices) {
  const add = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: device.key, label, role: "drive",
    issued_at: new Date().toISOString(), id: newRecordId(), signer: pc.member.publicKey }, pc.member.keys.privateKey);
  return await applyAccountRecords(devices, [add], pc.serverId);
}

const signInOn = async (fixture: ListedPc["fixture"], serverId: string, device: Signer) =>
  await (await relayConnection(fixture, { serverId })).auth(device).then((ok) => ok.role, () => null);

async function restartPc(pc: ListedPc, options: {
  stateDir?: string; siblingStateDir?: string; step2?: boolean; pull?: boolean; useClock?: boolean; stopCurrent?: boolean;
} = {}) {
  if (options.stopCurrent !== false) pc.fixture.app.stop();
  const again = relayFixture(false, {
    stateDir: options.stateDir ?? pc.fixture.stateDir,
    ...(options.siblingStateDir ? { siblingStateDir: options.siblingStateDir } : {}),
    accountOpensAll: options.step2 ?? true,
    accountService: pc.accountService,
  });
  closes.push(() => again.app.stop());
  const { services } = again.app.context;
  if (options.useClock) services.devices.useClock(pc.time.waits);
  const pull = async () => { await services.accountMailbox.pull(); await services.accountList?.settled(); };
  if (options.pull) await pull();
  return { fixture: again, services, pull, signsIn: (device: Signer) => signInOn(again, pc.serverId, device) };
}

const unlistPc = (service: FakeAccountService, serverId: string) =>
  service.fetch(new Request(`https://account.test/v1/pcs/${serverId}`, {
    method: "DELETE", headers: { authorization: `Bearer ${service.issueToken(ACCOUNT)}` },
  }));

async function removeOwnPc(pc: ListedPc) {
  await pc.account.remove(pc.service.accountList(ACCOUNT)!.state.pcs[pc.endpoint]!.key!);
  await pc.pull();
}

async function deviceEntry(account: TestList, device: ListMember, by: ListMember, after?: { seq: number; hash: string }) {
  return await account.sign({ kind: "device", key: device.key, power: "full", role: "drive", until: null, enc: device.enc, card: await memberCard(device, account.id), sealed: null, rotates: false }, by, after);
}

async function addLocalMember(pc: ListedPc, options?: Parameters<TestList["addDevice"]>[1]) {
  const dev = await listMember(pc.member.keys);
  await pc.account.addDevice(dev, options);
  await pc.pull();
  return dev;
}

function truncateListFile(stateDir: string) {
  const path = join(stateDir, ACCOUNT_LIST_FILE);
  const cut = readFileSync(path, "utf8").slice(0, -40);
  writeFileSync(path, cut);
  return { path, cut };
}

describe("how a PC comes to pin a list", () => {
  test("the list the account service names pins nothing, though it holds the PC: the snapshot still decides", async () => {
    const pc = await listedPc();
    await pc.account.addPostedPc(pc.endpoint);
    await pc.pull();
    expect(pc.list.status()).toMatchObject({ pinned: false, standing: "in", want: null });
    expect(pc.services.devices.listFollowed()).toBe(false);
    // so the PC is as on main: a device the service lists comes in, a device only the list holds does not
    const listed = await listMember();
    pc.service.registerDevice(ACCOUNT, listed.key, "Tablet");
    await pc.pull();
    pc.advanceHold();
    expect(await pc.signsIn(pc.idOf(listed))).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.first))).toBeNull();
  });

  test("a person at the PC names the list, and the PC pins it once that list holds an entry for the PC's own key", async () => {
    const pc = await listedPc();
    const base = `http://127.0.0.1:${pc.fixture.app.port}`;
    const named = await fetch(`${base}/api/account/list/pin`, { method: "POST", headers: { origin: base, "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ list: pc.account.id }) });
    expect(named.status).toBe(200);
    expect(await named.json()).toMatchObject({ pinned: false, want: pc.account.id, standing: "waiting" });
    expect(pc.services.devices.listFollowed()).toBe(false);
    await pc.account.addPostedPc(pc.endpoint);
    await pc.pull();
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
    expect(pc.services.devices.listFollowed()).toBe(true);
  });

  test("only this PC's own window names the list: a device that drives it through the relay is refused", async () => {
    const pc = await listedPc();
    const relayed = await handleRequest(new Request("https://relay.ovis.invalid/api/account/list/pin", {
      method: "POST", headers: { origin: "https://relay.ovis.invalid", "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ list: pc.account.id }),
    }), { ...pc.fixture.app.context, peer: { kind: "relay", device: { id: pc.member.id, label: "Account phone", role: "drive" }, sessionId: "s", serverId: pc.serverId, key: pc.member.publicKey }, timeout: () => {} });
    expect(await errorCode(relayed)).toEqual([403, "owner_only"]);
    expect(pc.list.status().want).toBeNull();
  });

  test("a named list that holds no entry for this PC pins nothing, however long the PC reads it", async () => {
    const pc = await listedPc();
    await pc.list.wantList(pc.account.id);
    // a member adds some other PC's key at this PC's relay key: not this PC's own key
    const other = await listMember();
    const card = await signCard({ key: other.key, enc: other.enc, list: pc.account.id, endpoint: pc.endpoint, invite: null }, other.keys.privateKey);
    pc.service.tamperList(pc.account.id, { inject: [await pc.account.sign({ kind: "pc", key: other.key, endpoint: pc.endpoint, enc: other.enc, card, sealed: null }, pc.first, pc.list.status().head!)] });
    await pc.pull();
    await pc.tick();
    expect(pc.list.status()).toMatchObject({ pinned: false, standing: "waiting", pcs: 1 });
    expect(pc.services.devices.listFollowed()).toBe(false);
  });

  test("naming another list replaces the first until the PC is pinned, and nothing replaces it after", async () => {
    const pc = await listedPc();
    const other = "ab".repeat(32);
    expect(await pc.list.wantList(other)).toMatchObject({ status: { want: other, pinned: false, list: other } });
    expect(await pc.list.wantList("not a list id")).toEqual({ refused: "invalid_list" });
    await pinPc(pc);
    expect(await pc.list.wantList(other)).toEqual({ refused: "pinned" });
    expect(await pc.list.wantList(pc.account.id)).toMatchObject({ status: { pinned: true } });
  });

  test("a PC in no account names no list", async () => {
    const fixture = relayFixture(false, { accountOpensAll: true });
    closes.push(() => fixture.close());
    expect(await fixture.app.context.services.accountList!.wantList("ab".repeat(32))).toEqual({ refused: "not_in_account" });
  });
});

describe("a pinned PC lets its account's devices in by the list alone", () => {
  test("its rows are the list's devices, each as what its entry says", async () => {
    const pc = await pinnedPc();
    const watcher = await listMember();
    await pc.account.addDevice(watcher, { role: "watch", power: "bound" });
    await pc.pull();
    pc.advanceHold();
    expect(pc.rowKeys()).toEqual([pc.first.key, pc.laptop.key, watcher.key].sort());
    // and the PCs of the account are the list's: this one, and no relay key the list does not hold
    expect(pc.list.holdsPc(pc.endpoint)).toBe(true);
    expect(pc.list.holdsPc("ab".repeat(32))).toBe(false);
    expect(await pc.signsIn(pc.idOf(pc.first))).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    expect(await pc.signsIn(pc.idOf(watcher))).toBe("watch");
    expect(pc.services.devices.sessionRow(pc.idOf(watcher).id)?.role).toBe("watch");
  });

  test("its rows are named as the list seals each device's name, which this PC opens with the key it was given; one it cannot open stays Device", async () => {
    const pc = await pinnedPc();
    const [tablet, unnamed] = await Promise.all([listMember(), listMember()]);
    await pc.account.addDevice(tablet, { names: { label: "Dana's tablet", os: "android" } });
    await pc.account.addDevice(unnamed);
    await pc.pull();
    expect(await pc.waitLabel(tablet.key, "Dana's tablet")).toBe("Dana's tablet");
    expect(pc.labelOf(unnamed.key)).toBe("Device");
    // what a person at this PC named a row stays: only the list's placeholder is replaced
    const renamed = pc.services.accountRows!.rows().find((row) => row.key === unnamed.key)!;
    pc.services.accountRows!.store()!.rename(renamed.id, "My laptop");
    await pc.pull();
    expect(pc.labelOf(unnamed.key)).toBe("My laptop");
  });

  test("a device the list names \"failed\" is named so: no name is mistaken for a service that could not answer", async () => {
    const pc = await pinnedPc();
    const tablet = await listMember();
    await pc.account.addDevice(tablet, { names: { label: "failed", os: "android" } });
    await pc.pull();
    expect(await pc.waitLabel(tablet.key, "failed")).toBe("failed");
  });

  test("a name whose key this PC was not given yet is opened once a later read finds the wrap, with no restart", async () => {
    const pc = await pinnedPc();
    const tablet = await listMember();
    let given = false;
    // the account service holds no wrap of the names' key for this PC yet (a PC just added gets it a moment later)
    await withHook(pc, async (request) => !given && new URL(request.url).pathname === "/v2/pc/list/wraps" ? Response.json({ wraps: [] }) : undefined, async () => {
      await pc.account.addDevice(tablet, { names: { label: "Dana's tablet", os: "android" } });
      await pc.pull();
      expect(await pc.waitLabel(tablet.key)).toBe("Device");
      // the wrap is there now; the list did not move, and a pull a minute later reads it
      given = true;
      pc.time.wall(2 * 60_000);
      await pc.pull();
      expect(await pc.waitLabel(tablet.key, "Dana's tablet")).toBe("Dana's tablet");
    });
  });

  test("a name sealed in an epoch before this PC's own wraps is final (sealed before it joined): it is not asked for again", async () => {
    const pc = await pinnedPc();
    const tablet = await listMember();
    let wraps = 0;
    // the service holds this PC's wrap of a later epoch only: the PC came into the list after the tablet's name was sealed
    await withHook(pc, async (request) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/wraps") return undefined;
      wraps++;
      return Response.json({ wraps: [{ epoch: 99, wrap: "A".repeat(10) }] });
    }, async () => {
      await pc.account.addDevice(tablet, { names: { label: "Dana's tablet", os: "android" } });
      await pc.pull();
      expect(await pc.waitLabel(tablet.key)).toBe("Device");
      const asked = wraps;
      expect(asked).toBeGreaterThan(0);
      pc.time.wall(2 * 60_000);
      await pc.pull();
      expect(await pc.waitLabel(tablet.key)).toBe("Device");
      expect(wraps).toBe(asked);
    });
  });

  /**
   * A PC added to the list after its epoch moved: `early` was let in, named, under epoch 0 and `gone` too, `gone` was
   * removed and the next epoch opened, and only then the PC came in, given a wrap of the epoch it came in at alone.
   */
  async function laterPc(link: "good" | "broken") {
    const pc = await listedPc();
    const [early, gone] = await Promise.all([listMember(), listMember()]);
    await pc.account.addDevice(early, { names: { label: "Early tablet", os: "android" } });
    await pc.account.addDevice(gone, { names: { label: "Gone phone", os: "android" } });
    await pc.account.remove(gone.key);
    await pc.account.nextEpoch(link);
    let wraps = 0;
    pc.reach.hook = async (request) => { if (new URL(request.url).pathname === "/v2/pc/list/wraps") wraps++; return undefined; };
    closes.push(() => { pc.reach.hook = undefined; });
    await pinPc(pc);
    pc.advanceHold();
    const labels = () => new Map(pc.services.accountRows!.rows().map((row) => [row.key, row.label]));
    return { pc, early, gone, labels, wraps: () => wraps };
  }

  test("a PC added after the epoch moved names a device sealed in an earlier epoch, walking the list's links back from the wrap it holds; a removed device it never names", async () => {
    const { pc, early, gone, labels } = await laterPc("good");
    expect(await pc.waitLabel(early.key, "Early tablet")).toBe("Early tablet");
    expect(labels().has(gone.key)).toBe(false);
    expect([...labels().values()]).not.toContain("Gone phone");
  });

  test("a link that does not open leaves the row Device for good: no error, and no call for it again", async () => {
    const { pc, early, wraps } = await laterPc("broken");
    expect(await pc.waitLabel(early.key)).toBe("Device");
    const asked = wraps();
    pc.time.wall(2 * 60_000);
    await pc.pull();
    expect(await pc.waitLabel(early.key)).toBe("Device");
    expect(wraps()).toBe(asked);
    expect(pc.list.status().error).toBeNull();
  });

  test("opening names never holds up a read: with names to open and the wraps route held, then failing, a removal is read before a session opens", async () => {
    const pc = await pinnedPc();
    const victim = await listMember();
    await pc.account.addDevice(victim);
    await pc.pull();
    expect(pc.list.role(victim.key)).toBe("drive");
    const named = await Promise.all([listMember(), listMember(), listMember(), listMember()]);
    for (const [at, device] of named.entries()) await pc.account.addDevice(device, { names: { label: `Phone ${at}`, os: "android" } });
    let wraps = 0;
    const answered = deferred<void>();
    // the account service holds the wraps route until the test lets it answer, then fails it (a service under load)
    try {
      await withHook(pc, async (request) => {
        if (new URL(request.url).pathname !== "/v2/pc/list/wraps") return undefined;
        wraps++;
        await answered.promise;
        return Response.json({ error: { code: "unavailable" } }, { status: 503 });
      }, async () => {
        await pc.services.accountMailbox.pull();
        await until(() => wraps > 0, "no name was asked for");
        // a member removes the victim at the account service; the victim signs in well after the PC's last read
        await pc.account.remove(victim.key);
        pc.time.wall(10 * 60_000);
        await pc.list.beforeSession(5_000);
        expect(pc.list.role(victim.key)).toBeNull();
        answered.resolve();
        await pc.list.settled();
        // one call for the epoch, however many names it seals
        expect(wraps).toBe(1);
      });
    } finally { answered.resolve(); }
  });

  test("a name the service could not give yet is asked for again, and a copy of the same list read meanwhile keeps the names opened", async () => {
    const pc = await pinnedPc();
    const tablet = await listMember();
    let failing = true;
    await withHook(pc, async (request) => failing && new URL(request.url).pathname === "/v2/pc/list/wraps" ? Response.json({ error: { code: "unavailable" } }, { status: 503 }) : undefined, async () => {
      await pc.account.addDevice(tablet, { names: { label: "Dana's tablet", os: "android" } });
      await pc.pull();
      expect(await pc.waitLabel(tablet.key)).toBe("Device");
      // the service answers again; a sign-in a second later reads a new copy of the same list
      failing = false;
      pc.time.wall(2 * 60_000);
      pc.list.role(tablet.key);
      await pc.pull();
      expect(await pc.waitLabel(tablet.key, "Dana's tablet")).toBe("Dana's tablet");
    });
  });

  test("a device the snapshot let in and the list does not hold goes at the pin, its session closed", async () => {
    const pc = await listedPc();
    const tablet = await listMember();
    pc.service.registerDevice(ACCOUNT, tablet.key, "Tablet");
    await pc.pull();
    pc.advanceHold();
    const link = await pc.open(pc.idOf(tablet));
    await pinPc(pc);
    // as a row that changed, not as a device that was removed: its app tries again by itself, and is then one the PC never let in
    expect(await closedReason(link)).toBe("auth_changed");
    expect(pc.rowKeys()).toEqual([pc.first.key, pc.laptop.key].sort());
    expect(await pc.signsIn(pc.idOf(tablet))).toBeNull();
  });

  test("a device the account service adds to its snapshot is never let in", async () => {
    const pc = await pinnedPc();
    const planted = await listMember();
    pc.service.registerDevice(ACCOUNT, planted.key, "Planted");
    await pc.pull();
    expect(await pc.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    pc.advanceHold();
    expect(pc.rowKeys()).toEqual([pc.first.key, pc.laptop.key].sort());
    expect(await pc.signsIn(pc.idOf(planted))).toBeNull();
  });

  test("an entry that no member signed lets nobody in", async () => {
    const pc = await pinnedPc();
    const planted = await listMember();
    pc.service.tamperList(pc.account.id, { reader: pc.reader, inject: [await deviceEntry(pc.account, planted, planted, pc.list.status().head!)] });
    await pc.pull();
    await pc.tick();
    pc.advanceHold();
    expect(pc.rowKeys()).toEqual([pc.first.key, pc.laptop.key].sort());
    expect(await pc.signsIn(pc.idOf(planted))).toBeNull();
    expect(pc.list.status().alarm).toBeNull();
  });

  test("a member's v1 add record adds nobody, and its v1 remove still removes", async () => {
    const pc = await pinnedPc();
    const added = await listMember();
    const addResult = await v1Add(pc, added, "Added");
    expect(addResult).toEqual([{ id: addResult[0]!.id, outcome: "refused", code: "list_followed" }]);
    expect(await pc.signsIn(pc.idOf(added))).toBeNull();
    const remove = await signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key: pc.laptop.key,
      issued_at: new Date().toISOString(), id: newRecordId(), signer: pc.member.publicKey }, pc.member.keys.privateKey);
    expect((await applyAccountRecords(pc.services.devices, [remove], pc.serverId))[0]).toMatchObject({ outcome: "applied" });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    // and the list does not bring back what this PC's own record of a removal keeps out
    await pc.pull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("a device that links itself is refused, and keeps the pairing it has", async () => {
    const pc = await pinnedPc();
    const local = await listMember();
    const paired = pc.services.devices.pairRelay(pc.services.devices.startPairing().code, "Local", local.key)!.device;
    const link = await signAccountRecord({ v: 1, kind: "link", account: ACCOUNT, key: local.key, server_id: pc.serverId, device_id: paired.id, old_key: local.key,
      issued_at: new Date().toISOString(), id: newRecordId(), signer: local.key }, local.keys.privateKey);
    const answer = await handleRequest(new Request("https://relay.ovis.invalid/api/account/link", {
      method: "POST", headers: { origin: "https://relay.ovis.invalid", "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ record: link }),
    }), { ...pc.fixture.app.context, peer: { kind: "relay", device: { id: paired.id, label: "Local", role: "drive" }, sessionId: "s", serverId: pc.serverId, key: local.key }, timeout: () => {} });
    expect(await errorCode(answer)).toEqual([409, "list_followed"]);
    expect(await pc.signsIn({ keys: local.keys, publicKey: local.key, id: paired.id })).toBe(paired.role);
    expect(pc.services.devices.accountRows().unlinked).toContain(paired.id);
  });

  test("a press in the PC's own window joins it to nothing: it is in its account", async () => {
    const pc = await pinnedPc();
    expect(await pressOnce(pc.services, ACCOUNT)).toMatchObject({ refused: { code: "account_mismatch" } });
    pc.services.relay.setRelayAccount(ACCOUNT);
    expect(await pressOnce(pc.services, ACCOUNT)).toMatchObject({ refused: { code: "in_account" } });
    expect(pc.list.status().pinned).toBe(true);
  });
});

describe("the moment a PC pins, and how an app signs in to it from then on", () => {
  /** One sign-in: the role the PC lets the device in as, or the code it refuses with. */
  async function opens(pc: ListedPc, device: Signer, features: readonly string[] = [], required: readonly string[] = []) {
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    return await link.auth(device, features, required).then((ok) => ok.role, async () => await bounded(link.serverError, 2000));
  }

  test("an open session ends as a row that changed, the app is told to come by its list key, and comes back at once", async () => {
    const pc = await listedPc();
    // a device as today's app holds it: the key of its sign-in, which the snapshot names, and its member key in the list
    const [signIn, member] = await Promise.all([listMember(), listMember()]);
    pc.service.registerDevice(ACCOUNT, signIn.key, "Phone");
    await pc.account.addDevice(member);
    await pc.pull();
    pc.advanceHold();
    const open = await pc.open(pc.idOf(signIn), [ACCOUNT_LIST_FEATURE]);
    // a PC that follows no list has no such feature: an app that requires it falls back to today's ways
    expect(await opens(pc, pc.idOf(member), [ACCOUNT_LIST_FEATURE], [ACCOUNT_LIST_FEATURE])).toBe("unsupported_extension");

    await pinPc(pc);
    expect(await closedReason(open)).toBe("auth_changed");

    // the app comes back as it was, and is told how to come instead; an app from before lists hears what it always did
    expect(await opens(pc, pc.idOf(signIn), [ACCOUNT_LIST_FEATURE])).toBe("account_list_required");
    expect(await opens(pc, pc.idOf(signIn))).toBe("auth_failed");
    // with its list key it is in at once: what the list held when the person pinned it waits for no join hold
    expect(await opens(pc, pc.idOf(member), [ACCOUNT_LIST_FEATURE], [ACCOUNT_LIST_FEATURE])).toBe("drive");
    // a device that is in no list is one the PC never let in, and its app leads to an Allow
    expect(await opens(pc, pc.idOf(await listMember()), [ACCOUNT_LIST_FEATURE], [ACCOUNT_LIST_FEATURE])).toBe("auth_failed");
    // a device this PC paired itself signs in as it did, whatever it offers
    const local = await listMember();
    const paired = pc.services.devices.pairRelay(pc.services.devices.startPairing().code, "Local", local.key)!.device;
    expect(await opens(pc, { keys: local.keys, publicKey: local.key, id: paired.id }, [ACCOUNT_LIST_FEATURE])).toBe(paired.role);
  });

  test("a device the list lets in after the pin still waits its ten seconds", async () => {
    const pc = await pinnedPc();
    const late = await listMember();
    await pc.account.addDevice(late);
    await pc.pull();
    expect(await opens(pc, pc.idOf(late), [ACCOUNT_LIST_FEATURE, ACCOUNT_OPENS_ALL_FEATURE], [ACCOUNT_LIST_FEATURE])).toBe("held");
    pc.advanceHold();
    expect(await opens(pc, pc.idOf(late), [ACCOUNT_LIST_FEATURE, ACCOUNT_OPENS_ALL_FEATURE], [ACCOUNT_LIST_FEATURE])).toBe("drive");
  });
});

describe("the account service cannot take a pinned PC out of its account, or shut out the devices it holds", () => {
  test("a PC the service no longer lists stays in its account, pinned, and lets its devices in", async () => {
    const pc = await pinnedPc();
    expect((await unlistPc(pc.service, pc.serverId)).status).toBe(204);
    await pc.pull();
    expect(await pc.services.accountMailbox.readSnapshot()).not.toMatchObject({ committed: true });
    expect(pc.services.devices.account()).toBe(ACCOUNT);
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("the same service word takes a PC that is not pinned out of its account, as before", async () => {
    const pc = await listedPc();
    expect((await unlistPc(pc.service, pc.serverId)).status).toBe(204);
    await pc.pull();
    expect(pc.services.devices.account()).toBeNull();
  });

  test("a service that turns Step 2 off closes no device of the list", async () => {
    const pc = await pinnedPc();
    await pc.open(pc.idOf(pc.laptop));
    pc.service.opensAll = false;
    pc.service.reportsStep2Off = true;
    await pc.pull();
    expect(pc.services.devices.sessionRow(pc.idOf(pc.laptop).id)?.role).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.first))).toBe("drive");
  });

  test("a service that answers nothing: the PC lets in whom it holds, an hour later and after a restart too", async () => {
    const pc = await pinnedPc();
    pc.reach.away = true;
    await pc.pull();
    expect(pc.services.accountMailbox.error).toContain("away");
    // the hour after which a PC that is not pinned makes its account rows wait for a whole read
    pc.time.advance(STALE_READ_MS + 60_000);
    pc.services.checkAccountFreshness();
    expect(pc.services.devices.sessionRow(pc.idOf(pc.laptop).id)?.role).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.first))).toBe("drive");

    const again = await restartPc(pc, { pull: true });
    expect(again.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in", devices: 2 });
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("a device of the list that this PC had taken in on a member's word waits for no read of the service after a restart", async () => {
    const pc = await listedPc();
    // before the pin, a member's signed add brings two devices in: rows this PC did not pair itself
    const [tablet, outside] = await Promise.all([listMember(), listMember()]);
    for (const [device, label] of [[tablet, "Tablet"], [outside, "Outside"]] as const) {
      expect((await v1Add(pc, device, label))[0]).toMatchObject({ outcome: "applied" });
    }
    // the list holds one of them
    await pc.account.addDevice(tablet);
    await pinPc(pc);
    expect(await pc.signsIn(pc.idOf(tablet))).toBe("drive");
    // the other opens through the account too (its id is the account's for its key), and the list does not hold it:
    // the row a member's add made gives it nothing on a pinned PC
    expect(await pc.signsIn(pc.idOf(outside))).toBeNull();

    pc.reach.away = true;
    const again = await restartPc(pc, { pull: true });
    expect(await again.signsIn(pc.idOf(tablet))).toBe("drive");
    expect(await again.signsIn(pc.idOf(outside))).toBeNull();
    // an hour on, still
    pc.time.advance(STALE_READ_MS + 60_000);
    again.services.checkAccountFreshness();
    expect(await again.signsIn(pc.idOf(tablet))).toBe("drive");
  });

  test("a service that says the account has no list, or names another, changes nothing", async () => {
    const pc = await pinnedPc();
    pc.service.listAccounts = "";
    await pc.pull();
    await pc.tick();
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in", list: pc.account.id, devices: 2 });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });
});

describe("a removal the PC has seen is final", () => {
  test("a removed device is refused from the read that shows it, its session closed, and an old log never brings it back", async () => {
    const pc = await pinnedPc();
    const link = await pc.open(pc.idOf(pc.laptop));
    const before = pc.list.status().head!;
    await pc.account.remove(pc.laptop.key);
    await pc.pull();
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    // the service answers with the log as it was before the removal, and its old head
    pc.service.tamperList(pc.account.id, { reader: pc.reader, head: before, withholdAfter: before.seq });
    await pc.pull();
    await pc.tick();
    expect(pc.list.status()).toMatchObject({ head: pc.account.place, devices: 1 });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(await pc.signsIn(pc.idOf(pc.first))).toBe("drive");
  });

  test("a removed device that this PC also paired itself goes with its pairing, and the PC keeps the removal as its own", async () => {
    const pc = await pinnedPc();
    // the account phone: a member in this PC's own devices.json, and a device of the list
    const dev = await addLocalMember(pc);
    const link = await pc.open(pc.own);
    await pc.account.remove(dev.key);
    await pc.pull();
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.own)).toBeNull();
    expect(await pc.signsIn(pc.idOf(dev))).toBeNull();
    // kept as this PC keeps a member's signed removal: it stands whatever becomes of the list's copy
    expect(pc.services.devices.removedByAccount(dev.key)).toBe(true);
    expect(pc.services.devices.removedByAccount(pc.laptop.key)).toBe(false);
    expect(pc.services.devices.admitsFromList(dev.key, ACCOUNT)).toBe(false);
    expect(pc.services.devices.admitsFromList(pc.laptop.key, ACCOUNT)).toBe(true);
  });

  test("a removed key comes back by nothing, not even a pairing at the PC: the device comes back with a new key, by a new act there", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc);
    await pc.account.remove(dev.key);
    await pc.pull();
    // nothing brings it back by itself: not another read, not the service's snapshot naming the key
    pc.service.registerDevice(ACCOUNT, dev.key, "Phone");
    await pc.pull();
    pc.advanceHold();
    expect(await pc.signsIn(pc.own)).toBeNull();
    expect(await pc.signsIn(pc.idOf(dev))).toBeNull();
    // as for a key a member's signed remove took: a code started on this PC lets that key in no more either
    const { devices } = pc.services;
    expect(devices.pairRelay(devices.startPairing().code, "Phone again", dev.key)).toBeNull();
    // the device itself comes back as a new one: a new key, paired by a person at the PC, which is that PC's own row
    const fresh = await listMember();
    const paired = devices.pairRelay(devices.startPairing().code, "Phone again", fresh.key)!.device;
    const again = { keys: fresh.keys, publicKey: fresh.key, id: paired.id };
    expect(await pc.signsIn(again)).toBe(paired.role);
    await pc.pull();
    expect(await pc.signsIn(again)).toBe(paired.role);
  });

  test("a removal the service withholds is applied once the service shows it, however late", async () => {
    const pc = await pinnedPc();
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: pc.list.status().head!.seq });
    await pc.account.remove(pc.laptop.key);
    await pc.pull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    pc.service.untamperList(pc.account.id);
    await pc.pull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("a removal the service withholds is applied as soon as another member hands it over, and stays", async () => {
    const pc = await pinnedPc();
    const held = pc.list.status().head!;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq });
    const removal = await pc.account.remove(pc.laptop.key);
    await pc.pull();
    await pc.tick();
    // the residual the docs name: until an honest source reaches the PC, the removed device still gets in
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    const link = await pc.open(pc.idOf(pc.laptop));

    const askHead = pc.list.asks()!;
    expect(askHead).toEqual({ list: pc.account.id, after: held.seq });
    expect(await pc.list.takeFromPeer({ list: askHead.list, after: askHead.after, entries: [removal], head: pc.account.place })).toBe("caught_up");
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    // the service goes on withholding, and after a restart the PC still holds the removal
    await pc.pull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    const again = await restartPc(pc, { pull: true });
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("over its session, a device says where the list stands and hands the PC the removal the service withholds", async () => {
    const pc = await pinnedPc();
    const held = pc.list.status().head!;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq });
    const removal = await pc.account.remove(pc.laptop.key);
    await pc.pull();
    const laptop = await pc.open(pc.idOf(pc.laptop));
    const member = await pc.open(pc.idOf(pc.first));
    // the two say where they stand: the PC is behind
    const heads = await ask(member, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: pc.account.place } });
    expect([heads.status, heads.body]).toEqual([200, { list: pc.account.id, place: held, asks: { list: pc.account.id, after: held.seq } }]);
    const handed = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place } });
    expect([handed.status, handed.body]).toEqual([200, { verdict: "caught_up", list: pc.account.id, place: pc.account.place }]);
    expect(await closedReason(laptop)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("a device that only watches may hand entries over too, and what no member signed is taken from nobody", async () => {
    const pc = await pinnedPc();
    const tablet = await listMember();
    await pc.account.addDevice(tablet, { role: "watch", power: "bound" });
    await pc.pull();
    pc.advanceHold();
    const held = pc.list.status().head!;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq });
    const watching = await pc.open(pc.idOf(tablet));
    // an entry a stranger signed, at the place after the PC's head
    const forged = await pc.account.sign({ kind: "remove", ends: pc.laptop.key }, await listMember(), held);
    const refused = await ask(watching, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: held.seq, entries: [forged], head: { seq: held.seq + 1, hash: "ab".repeat(32) } } });
    // kept beside the list at most, never in it: the PC stands where it stood
    expect([refused.status, refused.body]).toEqual([200, { verdict: "asks_after", asks: { list: pc.account.id, after: held.seq }, list: pc.account.id, place: held }]);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    // and a member's own removal, carried by the same device
    const removal = await pc.account.remove(pc.laptop.key);
    const handed = await ask(watching, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place } });
    expect(handed.body).toMatchObject({ verdict: "caught_up", place: pc.account.place });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    // nothing else of the account opens to it
    expect((await ask(watching, "/api/account/list/pin", { method: "POST", body: { list: pc.account.id } })).status).toBe(403);
  });

  test("a device that is behind is handed the entries it lacks, and the PC asks a device that is ahead for what it lacks itself", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const head = pc.list.status().head!;
    const entries = pc.service.accountList(ACCOUNT)!.entries;
    const heads = (body: unknown) => ask(member, "/api/account/list/head", { method: "POST", body });
    // the device stands at entry 0: the PC hands it everything after
    expect((await heads({ list: pc.account.id, place: { seq: 0, hash: pc.account.id } })).body)
      .toEqual({ list: pc.account.id, place: head, page: { list: pc.account.id, after: 0, entries: entries.slice(1), head } });
    // the device stands where the PC does: only the PC's head
    expect((await heads({ list: pc.account.id, place: head })).body).toEqual({ list: pc.account.id, place: head });
    // the device stands further: the PC asks it for the entries after its own place
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: head.seq });
    await pc.account.addDevice(await listMember());
    expect((await heads({ list: pc.account.id, place: pc.account.place })).body)
      .toEqual({ list: pc.account.id, place: head, asks: { list: pc.account.id, after: head.seq } });
    // a head of another list: the PC's own, and nothing else
    expect((await heads({ list: "ef".repeat(32), place: null })).body).toEqual({ list: pc.account.id, place: head });
    expect((await heads({ list: pc.account.id, place: { seq: "1" } })).status).toBe(400);
  });

  test("a device asks the PC for its own entries after a place it names, as any member answers a read, and gets nothing of another list", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const head = pc.list.status().head!;
    const entries = pc.service.accountList(ACCOUNT)!.entries;
    const heads = (body: unknown) => ask(member, "/api/account/list/head", { method: "POST", body });
    // where both stand at one entry, the PC still answers the read the device asks for: its entries after that place
    expect((await heads({ list: pc.account.id, place: head, asks: { list: pc.account.id, after: 0 } })).body)
      .toEqual({ list: pc.account.id, place: head, page: { list: pc.account.id, after: 0, entries: entries.slice(1, head.seq + 1), head } });
    // from entry 0, and over the page the device's own place would have given
    expect((await heads({ list: pc.account.id, place: { seq: 0, hash: pc.account.id }, asks: { list: pc.account.id, after: null } })).body)
      .toEqual({ list: pc.account.id, place: head, page: { list: pc.account.id, after: null, entries: entries.slice(0, head.seq + 1), head } });
    // the PC still asks a device that stands further for what it lacks, beside what it answers
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: head.seq });
    await pc.account.addDevice(await listMember());
    expect((await heads({ list: pc.account.id, place: pc.account.place, asks: { list: pc.account.id, after: head.seq } })).body)
      .toEqual({ list: pc.account.id, place: head, page: { list: pc.account.id, after: head.seq, entries: [], head }, asks: { list: pc.account.id, after: head.seq } });
    // a read of another list, or a head of another list, is answered with the PC's own head and nothing else
    const foreign = { list: "ef".repeat(32), after: 0 };
    for (const place of [{ seq: 0, hash: pc.account.id }, head, pc.account.place]) {
      expect((await heads({ list: pc.account.id, place, asks: foreign })).body).toEqual({ list: pc.account.id, place: head });
    }
    expect((await heads({ list: "ef".repeat(32), place: null, asks: { list: pc.account.id, after: 0 } })).body).toEqual({ list: pc.account.id, place: head });
    for (const asks of [{ list: pc.account.id, after: -1 }, { list: pc.account.id }, { list: 7, after: 0 }, "all", null]) {
      expect((await heads({ list: pc.account.id, place: head, asks })).status).toBe(400);
    }
  });

  test("the place the PC asks a device for is its footing: an entry no member signed above it is not counted as held", async () => {
    const pc = await pinnedPc();
    const held = pc.list.status().head!;
    // the service withholds what follows from the PC and shows it one entry of a key that is no member (loose)
    const loose = await pc.account.sign({ kind: "remove", ends: pc.laptop.key }, await listMember(), held);
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq, inject: [loose] });
    await pc.pull();
    expect(pc.list.status().head).toEqual(held);
    // a member removes the laptop at the place the loose entry stands, and tells the PC where it stands
    const removal = await pc.account.remove(pc.laptop.key);
    const member = await pc.open(pc.idOf(pc.first));
    const heads = await ask(member, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: pc.account.place } });
    // the PC states its footing and asks for what follows it, not for what follows the loose entry
    expect(heads.body).toEqual({ list: pc.account.id, place: held, asks: { list: pc.account.id, after: held.seq } });
    const handed = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place } });
    expect(handed.body).toMatchObject({ verdict: "caught_up", place: pc.account.place });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("a read the PC goes on with inside another history past its footing is asked for at that very place, so the alarm comes", async () => {
    const pc = await pinnedPc();
    const footing = pc.list.status().head!;
    const history = [pc.service.accountList(ACCOUNT)!.entries[0]!];
    let at = { seq: 0, hash: pc.account.id };
    const added: ListMember[] = [];
    while (at.seq <= footing.seq) {
      const device = await listMember();
      added.push(device);
      const text = await deviceEntry(pc.account, device, pc.first, at);
      history.push(text);
      at = { seq: at.seq + 1, hash: entryHash(entryFromText(text).body) };
    }
    const last = await pc.account.sign({ kind: "remove", ends: pc.laptop.key }, added[0]!, at);
    history.push(last);
    const top = { seq: at.seq + 1, hash: entryHash(entryFromText(last).body) };
    const member = await pc.open(pc.idOf(pc.first));
    let said = await ask(member, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: top } });
    for (let round = 0; round < 16 && said.body.asks; round += 1) {
      const after = (said.body.asks as { after: number | null }).after;
      const from = after === null ? 0 : after + 1;
      const entries = from >= history.length - 1 ? history.slice(from) : history.slice(from, history.length - 1);
      said = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after, entries, head: top } });
      expect([round, said.status]).toEqual([round, 200]);
    }
    expect(pc.list.status()).toMatchObject({ alarm: "fork", head: footing });
  });

  test("the PC answers a device's own read only for a key its list holds: a pairing of its own keeps the plain exchange", async () => {
    const pc = await pinnedPc();
    const head = pc.list.status().head!;
    const entries = pc.service.accountList(ACCOUNT)!.entries;
    const local = await listMember();
    const paired = pc.services.devices.pairRelay(pc.services.devices.startPairing().code, "Local", local.key)!.device;
    const pairing = await pc.open({ keys: local.keys, publicKey: local.key, id: paired.id });
    const read = { list: pc.account.id, place: head, asks: { list: pc.account.id, after: 0 } };
    // the same head and the same read: what a key of no entry is told is E6's answer, the PC's head alone
    expect((await ask(pairing, "/api/account/list/head", { method: "POST", body: read })).body).toEqual({ list: pc.account.id, place: head });
    // and where it stands at an earlier place of the PC's history, the page the comparison gives, not the one it asked for
    expect((await ask(pairing, "/api/account/list/head", { method: "POST", body: { ...read, place: { seq: 0, hash: pc.account.id } } })).body)
      .toEqual({ list: pc.account.id, place: head, page: { list: pc.account.id, after: 0, entries: entries.slice(1, head.seq + 1), head } });
    // a device the list holds gets the read it asked for
    const member = await pc.open(pc.idOf(pc.laptop));
    expect((await ask(member, "/api/account/list/head", { method: "POST", body: read })).body)
      .toEqual({ list: pc.account.id, place: head, page: { list: pc.account.id, after: 0, entries: entries.slice(1, head.seq + 1), head } });
  });

  test("a call that began while the PC was pinned and ends after it left its list is answered as a new call would be", async () => {
    for (const path of ["/api/account/list/head", "/api/account/list/page"]) {
      // a PC of its own for each route, each left while that route's body is on its way
      const pc = await pinnedPc();
      const head = pc.list.status().head!;
      const reading = deferred<void>();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; }, pull() { reading.resolve(); } });
      const answer = handleRequest(new Request(`https://relay.ovis.invalid${path}`, {
        method: "POST", headers: { origin: "https://relay.ovis.invalid", "x-herdr-machine": "1", "content-type": "application/json" }, body: stream, duplex: "half",
      } as RequestInit), { ...pc.fixture.app.context, peer: { kind: "relay", device: { id: pc.idOf(pc.laptop).id, label: "Laptop", role: "drive" }, sessionId: `s-${path}`, serverId: pc.serverId, key: pc.laptop.key }, timeout: () => {} });
      await bounded(reading.promise);
      // the call was let in and its body is on its way: the PC leaves its account and its list
      pc.services.devices.revokeAll();
      body.enqueue(new TextEncoder().encode(JSON.stringify({ list: pc.account.id, place: head, after: head.seq, entries: [], head })));
      body.close();
      expect([path, ...await errorCode(await answer)]).toEqual([path, 404, "not_found"]);
    }
  });

  test("one session makes thirty of these calls a minute, and no more", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const head = pc.list.status().head!;
    const call = () => ask(member, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: head } });
    for (let index = 0; index < 30; index++) expect((await call()).status).toBe(200);
    const refused = await call();
    expect([refused.status, refused.body.error?.code, refused.headers.get("retry-after")]).toEqual([429, "rate_limited", "60"]);
    // another session has its own count, and a minute later this one may again
    const other = await pc.open(pc.idOf(pc.laptop));
    expect((await ask(other, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: head } })).status).toBe(200);
    pc.time.advance(61_000);
    expect((await call()).status).toBe(200);
  });

  test("the thirty calls are counted before the body is read, by a clock that only moves forward, and a live count is never forgotten", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const head = pc.list.status().head!;
    const call = (body: unknown = { list: pc.account.id, place: head }) => ask(member, "/api/account/list/head", { method: "POST", body });
    for (let index = 0; index < 30; index++) expect((await call()).status).toBe(200);
    expect((await call("no head")).status).toBe(429);
    pc.time.wall(-61_000);
    expect((await call()).status).toBe(429);
    for (let other = 0; other < 64; other++) pc.list.peerBudget(`other-${other}`);
    expect((await call()).status).toBe(429);
    pc.time.advance(61_000);
    expect((await call()).status).toBe(200);
  });

  test("a device on another history is followed back over its calls, by its key, until the PC sees where the two part", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const { texts } = await pc.account.forkFromStart();
    const history = [texts[0], texts[1]];
    const theirs = { seq: 2, hash: entryHash(entryFromText(texts[1]).body) };
    let answer = await ask(member, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: theirs } });
    expect(answer.status).toBe(200);
    const asked: number[] = [];
    for (let calls = 0; calls < 4 && answer.body.asks !== undefined && pc.list.status().alarm === null; calls++) {
      const after = (answer.body.asks as { after: number }).after;
      asked.push(after);
      answer = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after, entries: history.slice(after), head: theirs } });
      expect(answer.status).toBe(200);
    }
    expect(asked.length).toBeGreaterThan(1);
    expect(pc.list.status().alarm).toBe("fork");
  });

  test("a page nobody asked for whose first entry follows no entry this PC holds is refused before any of it is checked", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const head = pc.list.status().head!;
    const elsewhere = await pc.account.sign({ kind: "remove", ends: pc.laptop.key }, pc.first, { seq: head.seq + 5, hash: "ab".repeat(32) });
    const handed = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: head.seq, entries: [elsewhere], head: { seq: head.seq + 6, hash: "cd".repeat(32) } } });
    expect([handed.status, handed.body.error?.code]).toEqual([409, "not_continued"]);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("a page the disk does not take is acted on, and the device is told it was not saved", async () => {
    const pc = await pinnedPc();
    const held = pc.list.status().head!;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq });
    const removal = await pc.account.remove(pc.laptop.key);
    const laptop = await pc.open(pc.idOf(pc.laptop));
    const member = await pc.open(pc.idOf(pc.first));
    const failing = spyOn(privateStateFs, "renameSync").mockImplementation((_from, to) => {
      if (String(to).endsWith(ACCOUNT_LIST_FILE)) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
    try {
      const handed = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place } });
      expect([handed.status, handed.body.error?.code]).toEqual([503, "not_saved"]);
      // enforced all the same: the removed device's session ends, and it does not get in again
      expect(await closedReason(laptop)).toBe("auth_revoked");
      expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    } finally { failing.mockRestore(); }
  });

  test("the calls answer nothing to a page of another list or out of form, and a PC that only reads its list answers 404", async () => {
    const pc = await pinnedPc();
    const member = await pc.open(pc.idOf(pc.first));
    const head = pc.list.status().head!;
    const page = (body: unknown) => ask(member, "/api/account/list/page", { method: "POST", body });
    const other = await page({ list: "ef".repeat(32), after: 0, entries: [], head });
    expect([other.status, other.body.error?.code]).toEqual([409, "not_my_list"]);
    for (const body of [
      { list: pc.account.id, after: 0, entries: "x", head },
      { list: pc.account.id, after: -1, entries: [], head },
      { list: pc.account.id, after: 0, entries: [], head: { seq: "1", hash: head.hash } },
      { list: pc.account.id, after: 0, entries: Array<string>(257).fill("x"), head },
    ]) expect([(await page(body)).status]).toEqual([400]);
    expect(pc.list.status().head).toEqual(head);

    const shadow = await listedPc();
    const laptop = await shadow.open(shadow.own);
    for (const path of ["/api/account/list/head", "/api/account/list/page"]) {
      const none = await ask(laptop, path, { method: "POST", body: { list: shadow.account.id, place: shadow.account.place, after: 0, entries: [], head: shadow.account.place } });
      expect([path, none.status, none.body.error?.code]).toEqual([path, 404, "not_found"]);
    }
  });

  test("what a stranger hands over proves nothing: an entry no member signed removes nobody", async () => {
    const pc = await pinnedPc();
    const askHead = pc.list.asks()!;
    const forged = await pc.account.sign({ kind: "remove", ends: pc.laptop.key }, await listMember(), pc.list.status().head!);
    await pc.list.takeFromPeer({ list: askHead.list, after: askHead.after, entries: [forged], head: pc.account.place });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    expect(pc.rowKeys()).toEqual([pc.first.key, pc.laptop.key].sort());
  });

  test("before a session opens, a PC whose copy is older than half a minute reads first: a removal that waited is applied", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc);
    await pc.account.remove(pc.laptop.key);
    await pc.account.remove(dev.key);
    pc.time.advance(31_000);
    expect(await pc.signsIn(pc.own)).toBeNull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(pc.list.status().devices).toBe(1);
  });

  test("a device whose time passed is refused also when the rows could not be written then", async () => {
    const pc = await pinnedPc();
    const borrowed = await listMember();
    await pc.account.addDevice(borrowed, { power: "bound", until: pc.time.seconds() + 600 });
    await pc.pull();
    pc.advanceHold();
    expect(await pc.signsIn(pc.idOf(borrowed))).toBe("drive");
    const failing = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith(ACCOUNT_DEVICES_FILE)) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      renameSync(String(from), String(to));
    });
    try {
      pc.time.advance(600_000);
      await pc.tick();
      expect(await pc.signsIn(pc.idOf(borrowed))).toBeNull();
    } finally { failing.mockRestore(); }
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    expect(await pc.signsIn(pc.idOf(borrowed))).toBeNull();
  });

  test("a device is let in only before its until, by the PC's clock, and a session open at that second closes", async () => {
    const pc = await pinnedPc();
    const borrowed = await listMember();
    await pc.account.addDevice(borrowed, { power: "bound", until: pc.time.seconds() + 600 });
    await pc.pull();
    pc.advanceHold();
    const link = await pc.open(pc.idOf(borrowed));
    pc.time.advance(600_000);
    await pc.tick();
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.idOf(borrowed))).toBeNull();
    expect(pc.rowKeys()).toEqual([pc.first.key, pc.laptop.key].sort());
    // the service's clock, and a log shown again, give it no more time
    await pc.pull();
    expect(await pc.signsIn(pc.idOf(borrowed))).toBeNull();
  });
});

describe("who may let a device in from afar, on a pinned PC", () => {
  test("a member of this PC's own devices only while the list holds its key to drive with full power", async () => {
    const pc = await pinnedPc();
    const { devices } = pc.services;
    expect(devices.isAccountApprover(pc.member.id)).toBe(false);
    expect(devices.hasAccountApprover()).toBe(false);
    const dev = await addLocalMember(pc, { role: "drive", power: "bound" });
    expect(devices.isAccountApprover(pc.member.id)).toBe(false);
    await pc.account.remove(dev.key);
    await pc.pull();
    expect(devices.isAccountApprover(pc.member.id)).toBe(false);
  });

  test("and it is one once the list holds its key so", async () => {
    const pc = await pinnedPc();
    await addLocalMember(pc);
    expect(pc.services.devices.isAccountApprover(pc.member.id)).toBe(true);
    expect(pc.services.devices.hasAccountApprover()).toBe(true);
  });

  test("on a PC that is not pinned a drive member is one, as before", async () => {
    const pc = await listedPc();
    expect(pc.services.devices.isAccountApprover(pc.member.id)).toBe(true);
  });
});

describe("a key the list holds, which this PC also holds by a pairing of its own", () => {
  test("opens under its account id too, as the role the list gives it, and the pairing keeps its own role", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc, { role: "watch", power: "bound" });
    expect(pc.idOf(dev).id).not.toBe(pc.own.id);
    expect(await pc.signsIn(pc.idOf(dev))).toBe("watch");
    expect(await pc.signsIn(pc.own)).toBe("drive");
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    expect(await link.auth(pc.idOf(dev))).toMatchObject({ device_id: pc.idOf(dev).id, role: "watch" });
    expect((await ask(link, "/api/health")).status).toBe(200);
    const stranger = await listMember();
    expect(await pc.signsIn({ keys: stranger.keys, publicKey: stranger.key, id: pc.idOf(dev).id })).toBeNull();
  });

  test("its session under the account id ends when the list puts the key out", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc);
    const link = await pc.open(pc.idOf(dev));
    await pc.account.remove(dev.key);
    await pc.pull();
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.idOf(dev))).toBeNull();
  });

  test("its session under the account id ends when the list lets it in no more, though the pairing stands", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc, { role: "watch", power: "bound", until: pc.time.seconds() + 60 });
    const link = await pc.open(pc.idOf(dev));
    pc.time.advance(61_000);
    await pc.tick();
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.idOf(dev))).toBeNull();
    // the pairing this PC made itself is its own doing, and stays
    expect(await pc.signsIn(pc.own)).toBe("drive");
  });

  test("a PC that is not pinned knows no such id", async () => {
    const pc = await listedPc();
    const dev = await addLocalMember(pc);
    expect(await pc.signsIn(pc.idOf(dev))).toBeNull();
  });
});

describe("the reset that makes a removed PC a new one", () => {
  // from this PC's own window: loopback, with no proxy between
  const reset = (pc: ListedPc, body: unknown) => {
    const base = `http://127.0.0.1:${pc.fixture.app.port}`;
    return fetch(`${base}/api/relay/reset-identity`, { method: "POST", headers: { origin: base, "content-type": "application/json", "x-herdr-update": "1" }, body: JSON.stringify(body) });
  };

  test("names the identity the person was asked about: a second answer to an old question resets nothing", async () => {
    const pc = await pinnedPc();
    await removeOwnPc(pc);
    expect(pc.services.devices.account()).toBeNull();
    const removed = { account: ACCOUNT, server_id: pc.serverId };
    expect(await errorCode(await reset(pc, { removed: { account: "acct_2", server_id: pc.serverId } }))).toEqual([409, "not_removed"]);
    expect(await errorCode(await reset(pc, { removed: { account: ACCOUNT, server_id: "f".repeat(32) } }))).toEqual([409, "identity_changed"]);
    expect(pc.services.relay.currentIdentity()!.server_id).toBe(pc.serverId);
    expect((await reset(pc, { removed })).status).toBe(200);
    const next = pc.services.relay.currentIdentity()!.server_id;
    expect(next).not.toBe(pc.serverId);
    expect(await errorCode(await reset(pc, { removed }))).toEqual([409, "identity_changed"]);
    expect(pc.services.relay.currentIdentity()!.server_id).toBe(next);
  });

  test("an old question to add the PC again resets nothing once the PC is in an account again under the same relay identity", async () => {
    const pc = await pinnedPc();
    await removeOwnPc(pc);
    pc.services.devices.bindByService("acct_2");
    expect(await errorCode(await reset(pc, { removed: { account: ACCOUNT, server_id: pc.serverId } }))).toEqual([409, "in_account"]);
    expect(pc.services.devices.account()).toBe("acct_2");
    expect(pc.services.relay.currentIdentity()!.server_id).toBe(pc.serverId);
  });

  test("a PC that joins an account while that reset closes its relay is not reset: the reset asks again in the turn that resets", async () => {
    const pc = await pinnedPc();
    await removeOwnPc(pc);
    const was = pc.services.relay.status().phase;
    const relay = pc.services.relay as unknown as { disconnect(): Promise<void> };
    const disconnect = relay.disconnect.bind(relay);
    relay.disconnect = async () => { relay.disconnect = disconnect; await disconnect(); pc.services.devices.bindByService("acct_2"); };
    expect(await errorCode(await reset(pc, { removed: { account: ACCOUNT, server_id: pc.serverId } }))).toEqual([409, "in_account"]);
    expect(pc.services.devices.account()).toBe("acct_2");
    expect(pc.services.relay.currentIdentity()!.server_id).toBe(pc.serverId);
    expect(pc.services.relay.status().phase === "off").toBe(was === "off");
  });
});

describe("a pin outlives this PC's own settings", () => {
  test("the folder of another PC that is pinned to its list changes nothing for this PC: with Step 2 off here, it starts off", async () => {
    const other = await pinnedPc();
    other.fixture.app.stop();
    const dir = tempDir("ovis-list-foreign-");
    closes.push(() => rmSync(dir, { recursive: true, force: true }));
    expect(loadRelayIdentity(dir).server_id).not.toBe(other.serverId);
    const mine = relayFixture(false, { stateDir: dir, siblingStateDir: other.fixture.stateDir, accountOpensAll: false });
    closes.push(() => mine.app.stop());
    expect(mine.app.context.services.devices.opensAll()).toBe(false);
    expect(mine.app.context.services.accountList).toBeNull();
  });

  test("started with Step 2 turned off here, a pinned PC still follows its list: a member's signed add adds nobody", async () => {
    const pc = await pinnedPc();
    const stranger = await listMember();
    const again = await restartPc(pc, { step2: false, useClock: true });
    const { devices, accountList } = again.services;
    await accountList?.settled();
    expect(accountList?.pinned()).toBe(true);
    expect(devices.listFollowed()).toBe(true);
    const added = await v1Add(pc, stranger, "Stranger", devices);
    expect(added).toEqual([{ id: added[0]!.id, outcome: "refused", code: "list_followed" }]);
    await again.pull();
    pc.advanceHold();
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });
});

describe("two histories, and another account's list", () => {
  test("a second history a member signed raises the alarm: the PC adds nobody, and keeps whom it held", async () => {
    const pc = await pinnedPc();
    const { texts, device: onFork } = await pc.account.forkFromStart();
    pc.service.tamperList(pc.account.id, { reader: pc.reader, fork: texts });
    await pc.pull();
    await pc.tick();
    expect(pc.list.status()).toMatchObject({ alarm: "fork", pinned: true });
    expect(await pc.signsIn(pc.idOf(onFork))).toBeNull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    // and from then on a device the honest history adds is held back too, until a person looks
    pc.service.untamperList(pc.account.id);
    const late = await listMember();
    await pc.account.addDevice(late, { by: pc.first });
    await pc.pull();
    pc.advanceHold();
    expect(await pc.signsIn(pc.idOf(late))).toBeNull();
    expect(await pc.signsIn(pc.idOf(pc.first))).toBe("drive");
  });

  test("another account's list, served under this account's id, lets none of its devices in", async () => {
    const pc = await pinnedPc();
    const theirs = await TestList.start(pc.service, "acct_other", undefined, pc.time.seconds);
    const stranger = await listMember();
    await theirs.addDevice(stranger);
    pc.service.tamperList(pc.account.id, { reader: pc.reader, answerList: theirs.id });
    await pc.pull();
    await pc.tick();
    expect(pc.list.status()).toMatchObject({ list: pc.account.id, devices: 2, pinned: true });
    expect(await pc.signsIn(pc.idOf(stranger))).toBeNull();
    expect(await pc.signsIn(pc.idOf(theirs.first))).toBeNull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });
});

describe("another PC of the account", () => {
  test("is the account's only while the list holds its relay key, and a removed one does not come back by any entry", async () => {
    const pc = await pinnedPc();
    const keys = await listMember();
    const endpoint = "cd".repeat(32);
    const card = await signCard({ key: keys.key, enc: keys.enc, list: pc.account.id, endpoint, invite: null }, keys.keys.privateKey);
    expect(pc.list.holdsPc(endpoint)).toBe(false);
    const added = await pc.account.sign({ kind: "pc", key: keys.key, endpoint, enc: keys.enc, card, sealed: null });
    await pc.list.takeFromPeer({ entries: [added], head: pc.account.place });
    expect(pc.list.holdsPc(endpoint)).toBe(true);
    const removed = await pc.account.sign({ kind: "remove", ends: keys.key });
    const again = await pc.account.sign({ kind: "pc", key: keys.key, endpoint, enc: keys.enc, card, sealed: null });
    await pc.list.takeFromPeer({ entries: [removed, again], head: pc.account.place });
    expect(pc.list.status().head).toEqual(pc.account.place);
    expect(pc.list.holdsPc(endpoint)).toBe(false);
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in", pcs: 1 });
  });
});

describe("a PC the list removed", () => {
  async function removedPc() {
    const pc = await pinnedPc();
    const link = await pc.open(pc.idOf(pc.laptop));
    const before = pc.list.status().head!;
    await removeOwnPc(pc);
    return { pc, link, before };
  }

  test("leaves its account and lets none of the account's devices in", async () => {
    const { pc, link } = await removedPc();
    expect(await closedReason(link)).toBe("auth_revoked");
    expect(pc.services.devices.account()).toBeNull();
    expect(pc.rowKeys()).toEqual([]);
    expect(pc.services.devices.listFollowed()).toBe(false);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(await pc.signsIn(pc.idOf(pc.first))).toBeNull();
  });

  test("does not come back: not by a press, not by the service's word, not by an old log, not after a restart", async () => {
    const { pc, before } = await removedPc();
    const headers = { authorization: `Bearer ${pc.service.issueToken(ACCOUNT, { twoStep: true })}` };
    pc.service.completions = true;
    const listed = await pc.service.fetch(new Request(`https://account.test/v1/pcs/${pc.serverId}`, { method: "PUT", headers, body: JSON.stringify({ label: "PC", public_key: pc.endpoint, relay: "wss://relay.ovis.sh" }) }));
    expect(listed.ok).toBe(true);
    await pc.service.fetch(new Request(`https://account.test/v1/pcs/${pc.serverId}/admit`, { method: "POST", headers, body: "{}" }));
    pc.services.relay.setRelayAccount(ACCOUNT);
    expect(await pressOnce(pc.services, ACCOUNT)).toMatchObject({ refused: { code: "list_removed" } });
    expect(pc.services.devices.account()).toBeNull();
    pc.service.tamperList(pc.account.id, { reader: pc.reader, head: before, withholdAfter: before.seq });
    await pc.pull();
    expect(pc.services.devices.account()).toBeNull();

    pc.fixture.app.stop();
    // the copy of the list is only a copy: without it the PC still knows it was removed
    rmSync(join(pc.fixture.stateDir, ACCOUNT_LIST_FILE), { force: true });
    const again = await restartPc(pc, { stopCurrent: false });
    expect(again.services.devices.listRemovedFrom(ACCOUNT)).toBe(true);
    again.services.relay.setRelayAccount(ACCOUNT);
    expect(await pressOnce(again.services, ACCOUNT)).toMatchObject({ refused: { code: "list_removed" } });
    expect(await again.services.accountList!.wantList(pc.account.id)).toEqual({ refused: "not_in_account" });
    expect(again.services.devices.listRemovedFrom("acct_other")).toBe(false);
    again.fixture.app.stop();
    // with Step 2 turned off on this PC the removal stands all the same: nothing links the PC back under this identity
    const off = await restartPc(pc, { step2: false, stopCurrent: false });
    expect(off.services.devices.listRemovedFrom(ACCOUNT)).toBe(true);
    await off.services.relay.resetIdentity();
    expect(off.services.devices.listRemovedFrom(ACCOUNT)).toBe(false);
  });
});

describe("every way a row under the account's id for a key comes to a session, on a pinned PC", () => {
  test("a pairing confirmed on this PC's screen that reuses such a row opens no session by it: the list holds no device under that key", async () => {
    const made = await keyProofPc(true);
    closes.push(() => { void made.close(); });
    const { devices } = made.app.context.services;
    const device = await phone();
    const id = accountDeviceId(SERVER_ID, device.spki);
    expect(devices.pairRelayApproved("Phone", device.spki, { path: "code", id })?.device.id).toBe(id);
    const followed = spyOn(devices, "listFollowed").mockReturnValue(true);
    const role = spyOn(devices, "listRoleOf").mockReturnValue(null);
    try {
      const proving = await provingDevice(made, devices.startPairing().code, undefined, device);
      await proving.pending;
      const answered = deferred<string>();
      proving.link.onFrame = (frame) => { if (frame.type === FrameType.AUTH_OK) answered.resolve("let in"); };
      void proving.link.serverError.then((code) => answered.resolve(String(code)));
      made.screen.approve(made.screen.keyConfirm()!.id);
      expect(await bounded(answered.promise)).toBe("auth_failed");
      expect(devices.list(null).filter((row) => row.id === id)).toHaveLength(1);
    } finally { followed.mockRestore(); role.mockRestore(); }
  });
});

describe("a removal this PC acted on and could not save", () => {
  test("keeps every row of that key out after a restart, a pairing this PC made itself under an id of its own too", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc);
    expect(await pc.signsIn(pc.own)).toBe("drive");
    pc.fixture.app.stop();
    const binding = JSON.parse(readFileSync(join(pc.fixture.stateDir, "account-pc.json"), "utf8")) as { binding: { bind_id: string } };
    const mark = join(pc.fixture.stateDir, ACCOUNT_LIST_OWED_FILE);
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(mark, JSON.stringify({ v: 1, server_id: pc.serverId, bind_id: binding.binding.bind_id, at: now, floor: now, removed: [{ key: dev.key, seq: pc.account.place.seq + 1 }], expired: [] }));
    pc.reach.away = true;
    const again = await restartPc(pc, { stopCurrent: false });
    await again.services.accountList!.settled();
    expect(await again.signsIn(pc.own)).toBeNull();
    expect(await again.signsIn(pc.idOf(dev))).toBeNull();
    // without the mark the same pairing opens the PC: it was the mark that kept it out
    again.fixture.app.stop();
    rmSync(mark);
    const clean = await restartPc(pc, { stopCurrent: false });
    await clean.services.accountList!.settled();
    expect(await clean.signsIn(pc.own)).toBe("drive");
  });
});

describe("a second Ovis server on the same state folder", () => {
  test("does not let the snapshot add a device once the other server pinned the PC: it takes the pin in before the snapshot's rows are committed", async () => {
    const pc = await listedPc();
    const path = join(pc.fixture.stateDir, "account-pc.json");
    const disk = JSON.parse(readFileSync(path, "utf8")) as { gen: number; binding: object };
    writeFileSync(path, JSON.stringify({ ...disk, v: 2, gen: disk.gen + 1, binding: { ...disk.binding, list: pc.account.id } }));
    expect(pc.services.devices.listFollowed()).toBe(false);
    const stranger = await listMember();
    pc.service.registerDevice(ACCOUNT, stranger.key, "Stranger");
    await pc.services.accountMailbox.readSnapshot();
    expect(pc.services.devices.listFollowed()).toBe(true);
    expect(pc.rowKeys()).not.toContain(stranger.key);
  });
});

describe("one press, for an account that keeps a signed list", () => {
  test("the account service's refusal to take the PC by an admission is said as that, not as a service that is away", async () => {
    const service = new FakeAccountService();
    service.opensAll = true;
    const fixture = relayFixture(false, { accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch } });
    closes.push(() => fixture.close());
    const { services } = fixture.app.context;
    services.relay.setRelayAccount(ACCOUNT);
    const named = spyOn(services.accountMailbox, "listNamed").mockResolvedValue(null);
    const refused = spyOn(services.accountMailbox, "admission").mockRejectedValue(new AccountServiceRefusal(409, "list_add", "/v1/pc/admission"));
    try {
      expect(await pressOnce(services, ACCOUNT)).toMatchObject({ refused: { code: "list_add", status: 409 } });
    } finally { refused.mockRestore(); named.mockRestore(); }
    expect(services.devices.account()).toBeNull();
  });
});

describe("what unpins", () => {
  test("Revoke all at the PC: it is in no account, and the list it followed is not read for the next one", async () => {
    const pc = await pinnedPc();
    pc.services.devices.revokeAll();
    expect(pc.services.devices.account()).toBeNull();
    expect(pc.list.status()).toMatchObject({ pinned: false, list: null, want: null, account: null });
    expect(pc.services.devices.listFollowed()).toBe(false);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("not losing the copy: a PC whose account-list.json is gone is still pinned, and reads its list again from the start", async () => {
    const pc = await pinnedPc();
    const borrowed = await listMember();
    await pc.account.addDevice(borrowed);
    await pc.pull();
    const beforeRemoval = pc.list.status().head!;
    await pc.account.remove(borrowed.key);
    await pc.pull();
    pc.fixture.app.stop();
    rmSync(join(pc.fixture.stateDir, ACCOUNT_LIST_FILE));

    const planted = await listMember();
    pc.service.registerDevice(ACCOUNT, planted.key, "Planted");
    pc.reach.away = true;
    const again = await restartPc(pc, { pull: true, stopCurrent: false });
    expect(again.services.devices.listFollowed()).toBe(true);
    expect(again.services.accountList!.status()).toMatchObject({ pinned: true, list: pc.account.id, standing: "waiting", devices: 0 });
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBeNull();

    pc.reach.away = false;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, head: beforeRemoval, withholdAfter: beforeRemoval.seq });
    await again.pull();
    pc.advanceHold();
    expect(again.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in", head: beforeRemoval });
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    expect(await again.signsIn(pc.idOf(borrowed))).toBeNull();
    expect(await again.signsIn(pc.idOf(planted))).toBeNull();
  });

  test("not an update: a copy whose saved state another build wrote is read again from its entries, and the PC holds whom it held", async () => {
    const pc = await pinnedPc();
    pc.fixture.app.stop();
    const path = join(pc.fixture.stateDir, ACCOUNT_LIST_FILE);
    const file = JSON.parse(readFileSync(path, "utf8")) as { save: string };
    const saved = await readSave(file.save);
    if (!saved.read || saved.copy.state === null) throw new Error("The saved copy does not read");
    const other = writeSave({ ...saved.copy, state: { ...saved.copy.state, epoch: saved.copy.state.epoch + 7 } });
    writeFileSync(path, JSON.stringify({ ...file, save: other }));
    expect(await readSave(other)).toMatchObject({ read: true, rebuilt: true });

    pc.reach.away = true;
    const again = await restartPc(pc, { pull: true, stopCurrent: false });
    expect(again.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in", devices: 2, error: null });
    expect(await again.signsIn(pc.idOf(pc.first))).toBe("drive");
    const now = JSON.parse(readFileSync(path, "utf8")) as { save: string };
    expect(await readSave(now.save)).toMatchObject({ read: true, rebuilt: false });
  });

  test("nothing else: an account-list.json that will not read is a pin the PC cannot read, and lets nobody of the account in", async () => {
    const pc = await pinnedPc();
    pc.fixture.app.stop();
    const { path, cut } = truncateListFile(pc.fixture.stateDir);
    const planted = await listMember();
    pc.service.registerDevice(ACCOUNT, planted.key, "Planted");
    const again = await restartPc(pc, { pull: true, stopCurrent: false });
    pc.advanceHold();
    expect(again.services.devices.listFollowed()).toBe(true);
    expect(again.services.accountList!.status().error).toContain(ACCOUNT_LIST_FILE);
    for (const device of [planted, pc.laptop, pc.first]) expect(await again.signsIn(pc.idOf(device))).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(cut);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Independent enforcement review (originally list-pinned-review.contract.test.ts)
// ---------------------------------------------------------------------------------------------------------------------

describe("enforcement review (R1-R16)", () => {
  async function v1BeforePin(role: "drive" | "watch", untilSeconds: number) {
    const pc = await listedPc();
    const tablet = await listMember();
    expect((await v1Add(pc, tablet, "Tablet"))[0]).toMatchObject({ outcome: "applied" });
    await pc.account.addDevice(tablet, { role, power: "bound", until: pc.time.seconds() + untilSeconds });
    await pinPc(pc);
    return { pc, tablet };
  }

  test("R1: opens as the role the list gives it (watch), not as the old row's drive", async () => {
    const { pc, tablet } = await v1BeforePin("watch", 120);
    pc.advanceHold();
    expect([pc.services.devices.has(pc.idOf(tablet).id), pc.services.devices.isAccountRow(pc.idOf(tablet).id)]).toEqual([true, false]);
    expect(await pc.signsIn(pc.idOf(tablet))).toBe("watch");
  });

  test("R1: is refused once its until has passed by the PC's clock", async () => {
    const { pc, tablet } = await v1BeforePin("watch", 120);
    pc.time.advance(150_000);
    await pc.tick();
    expect(pc.list.status().devices).toBe(3);
    expect(await pc.signsIn(pc.idOf(tablet))).toBeNull();
  });

  test("R1: an open session of that row closes at the until", async () => {
    const { pc, tablet } = await v1BeforePin("drive", 120);
    pc.advanceHold();
    const link = await pc.open(pc.idOf(tablet));
    pc.time.advance(120_000);
    await pc.tick();
    expect(await closedReason(link)).toBe("auth_revoked");
  });

  test("a session open under the account's id at the pin ends with auth_changed and next sign-in gets the list's answer", async () => {
    const pc = await listedPc();
    const [outside, tablet] = await Promise.all([listMember(), listMember()]);
    for (const [dev, label] of [[outside, "Outside"], [tablet, "Tablet"]] as const) {
      expect((await v1Add(pc, dev, label))[0]).toMatchObject({ outcome: "applied" });
    }
    await pc.account.addDevice(tablet, { role: "watch", power: "bound" });
    const links = [await pc.open(pc.idOf(outside)), await pc.open(pc.idOf(tablet))];
    await pinPc(pc);
    for (const link of links) expect(await closedReason(link)).toBe("auth_changed");
    pc.advanceHold();
    expect(await pc.signsIn(pc.idOf(outside))).toBeNull();
    expect(await pc.signsIn(pc.idOf(tablet))).toBe("watch");
  });

  async function twoServers(step2: boolean) {
    const pc = await listedPc();
    const outside = await listMember();
    expect((await v1Add(pc, outside, "Outside"))[0]).toMatchObject({ outcome: "applied" });
    const second = await restartPc(pc, { step2, stopCurrent: false });
    const link = await relayConnection(second.fixture, { serverId: pc.serverId });
    expect(await link.auth(pc.idOf(outside))).toMatchObject({ role: "drive" });
    await pinPc(pc);
    return { pc, second, outside, link };
  }

  test("a second server that follows the list closes its account-id sessions and decides by the list", async () => {
    const { pc, second, outside, link } = await twoServers(true);
    second.services.accountList!.tick();
    expect(await closedReason(link)).toBe("auth_changed");
    expect(second.services.devices.listFollowed()).toBe(true);
    expect(await second.signsIn(pc.idOf(outside))).toBeNull();
  });

  test("a second server started with Step 2 off closes its account part, refuses v1 adds, and keeps its own pairing", async () => {
    const { pc, second, outside, link } = await twoServers(false);
    const { devices } = second.services;
    expect(second.services.accountList).toBeNull();
    second.services.pinWatch!();
    expect(await closedReason(link)).toBe("auth_changed");
    expect(await second.signsIn(pc.idOf(outside))).toBeNull();
    expect(devices.accountError).toContain("pinned to its account's signed list");
    expect((await v1Add(pc, await listMember(), "Stranger", devices))[0]).toMatchObject({ outcome: "refused" });
    expect(await second.signsIn(pc.own)).toBe("drive");
  });

  async function stalledRemoval() {
    const pc = await pinnedPc();
    const held = pc.list.status().head!;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq });
    const removal = await pc.account.remove(pc.laptop.key);
    await pc.open(pc.idOf(pc.laptop));
    pc.control.stallLogAfter = 0;
    pc.list.heard(ACCOUNT, { id: pc.account.id, head: { seq: held.seq + 3, hash: "ab".repeat(32) } });
    await until(() => pc.control.stalled === 1, "the PC's read did not go out");
    return { pc, held, removal };
  }

  test("R2: a removal a member hands over is applied while a service read hangs", async () => {
    const { pc, held, removal } = await stalledRemoval();
    const taken = pc.list.takeFromPeer({ list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place });
    const outcome = await Promise.race([taken.then((verdict) => ({ verdict })), Bun.sleep(3_000).then(() => "still waiting" as const)]);
    expect(outcome).not.toBe("still waiting");
  });

  test("R2: while a read hangs, a device a member's page removed loses its open session", async () => {
    const { pc, held, removal } = await stalledRemoval();
    void pc.list.takeFromPeer({ list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place });
    await until(() => pc.services.devices.sessionRow(pc.idOf(pc.laptop).id) === null, "the removed device kept its session while the read hung");
  });

  test("R2: a removal on the first page of a read is acted on while a later page hangs", async () => {
    const pc = await pinnedPc();
    await pc.open(pc.idOf(pc.laptop));
    const before = pc.list.status().head!;
    await pc.account.remove(pc.laptop.key);
    await pc.account.addDevice(await listMember());
    pc.service.tamperList(pc.account.id, { reader: pc.reader, pages: [before.seq + 1] });
    pc.control.stallLogAfter = 1;
    pc.list.heard(ACCOUNT, { id: pc.account.id, head: pc.account.place });
    await until(() => pc.control.stalled === 1, "the second page was not asked for");
    await until(() => pc.services.devices.sessionRow(pc.idOf(pc.laptop).id) === null, "the removal on the first page waited for the second");
  });

  test("R3: an until is ended by the PC's own timer while the follower's queue is held by a read", async () => {
    const pc = await pinnedPc();
    const borrowed = await listMember();
    await pc.account.addDevice(borrowed, { power: "bound", until: pc.time.seconds() + 120 });
    await pc.pull();
    pc.advanceHold();
    const link = await pc.open(pc.idOf(borrowed));
    pc.time.advance(120_000 - JOIN_HOLD_MS - 1_000 - 1_500);
    await pc.pull();
    pc.control.stallLogAfter = 0;
    pc.list.heard(ACCOUNT, { id: pc.account.id, head: { seq: 99, hash: "ab".repeat(32) } });
    await until(() => pc.control.stalled >= 1, "the PC's read did not go out");
    pc.time.advance(2_000);
    expect(await closedReason(link, 3_500)).toBe("auth_revoked");
  });

  test("R4: a list device the owner revoked at the PC is not let in again by the next read of the list", async () => {
    const pc = await pinnedPc();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    expect(pc.services.devices.revoke(pc.idOf(pc.laptop).id)).toBe(true);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
    await pc.pull();
    pc.advanceHold();
    await pc.tick();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  });

  test("R5: a copy saved by a newer follower version fails closed for the list, keeps the owner's own pairing, and says why", async () => {
    const pc = await pinnedPc();
    pc.fixture.app.stop();
    const path = join(pc.fixture.stateDir, ACCOUNT_LIST_FILE);
    const file = JSON.parse(readFileSync(path, "utf8")) as { save: string };
    const newer = file.save.replace(/"v":1/, "\"v\":2");
    expect(newer).not.toBe(file.save);
    writeFileSync(path, JSON.stringify({ ...file, save: newer }));
    expect(await readSave(newer)).toMatchObject({ read: false });
    const again = await restartPc(pc, { pull: true, stopCurrent: false });
    expect(again.services.devices.listFollowed()).toBe(true);
    expect(again.services.accountList!.status().error).toContain(ACCOUNT_LIST_FILE);
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(await again.signsIn(pc.own)).toBe("drive");
  });

  test("R5: GET /api/account/status says that the PC lets no device of its list in when copy is unreadable", async () => {
    const pc = await pinnedPc();
    pc.fixture.app.stop();
    truncateListFile(pc.fixture.stateDir);
    const again = await restartPc(pc, { stopCurrent: false });
    const base = `http://127.0.0.1:${again.fixture.app.port}`;
    const status = await (await fetch(`${base}/api/account/status`, { headers: { origin: base, "x-herdr-machine": "1" } })).json() as Record<string, unknown>;
    expect(JSON.stringify(status)).toMatch(/account-list\.json|list/);
  });

  async function otherFolder(step2 = true, start = true) {
    const pc = await pinnedPc();
    pc.fixture.app.stop();
    const b = tempDir("ovis-rv-sib-");
    closes.push(() => rmSync(b, { recursive: true, force: true }));
    cpSync(pc.fixture.stateDir, b, { recursive: true });
    const doc = JSON.parse(readFileSync(join(b, "account-pc.json"), "utf8")) as { binding: Record<string, unknown> };
    delete doc.binding.list;
    delete doc.binding.list_alarm;
    writeFileSync(join(b, "account-pc.json"), JSON.stringify({ ...doc, v: 1 }));
    const again = start ? await restartPc(pc, { stateDir: b, siblingStateDir: pc.fixture.stateDir, step2, stopCurrent: false }) : undefined;
    return { pc, again, b };
  }

  test("R6: other state folder says which folder holds the pin in GET /api/account/status", async () => {
    const { pc, again } = await otherFolder();
    const base = `http://127.0.0.1:${again!.fixture.app.port}`;
    const status = await (await fetch(`${base}/api/account/status`, { headers: { origin: base, "x-herdr-machine": "1" } })).json() as { error?: { code?: string; reason?: string } };
    expect(status.error?.code).toBe("strict");
    expect(status.error?.reason).toContain("pinned to its account's signed list");
    expect(status.error?.reason).toContain(pc.fixture.stateDir);
  });

  test("R6: other state folder lets no device of the account in, writes nothing of its own, and original folder goes on", async () => {
    const { pc, again, b } = await otherFolder();
    const file = () => readFileSync(join(b, "account-pc.json"), "utf8");
    const before = file();
    expect(await again!.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(again!.services.devices.listFollowed()).toBe(false);
    again!.fixture.app.stop();
    const next = await restartPc(pc, { stateDir: b, siblingStateDir: pc.fixture.stateDir, stopCurrent: false });
    expect(await next.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(file()).toBe(before);
    next.fixture.app.stop();
    const home = await restartPc(pc, { siblingStateDir: b, pull: true, useClock: true, stopCurrent: false });
    pc.advanceHold();
    expect(home.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
    expect(await home.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("R6: starting the other state folder writes no device/account/merge records and keeps every file intact", async () => {
    const { pc, b } = await otherFolder(true, false);
    const files = (dir: string): Map<string, string> => {
      const found = new Map<string, string>();
      const walk = (at: string) => {
        for (const name of readdirSync(join(dir, at))) {
          const path = join(at, name);
          if (statSync(join(dir, path)).isDirectory()) walk(path); else found.set(path, readFileSync(join(dir, path)).toString("base64"));
        }
      };
      walk("");
      return found;
    };
    const before = { a: files(pc.fixture.stateDir), b: files(b) };
    (await restartPc(pc, { stateDir: b, siblingStateDir: pc.fixture.stateDir, stopCurrent: false })).fixture.app.stop();
    const after = { a: files(pc.fixture.stateDir), b: files(b) };
    for (const side of ["a", "b"] as const) {
      for (const [path, bytes] of before[side]) expect([side, path, after[side].get(path) === bytes]).toEqual([side, path, true]);
    }
    const made = [...after.a.keys()].filter((path) => !before.a.has(path)).concat([...after.b.keys()].filter((path) => !before.b.has(path)));
    expect(made.filter((path) => /devices|account|merge|tombstone|safety|journal|evidence/.test(path))).toEqual([]);
    expect([...after.a.keys()].filter((path) => !before.a.has(path))).toEqual([]);
  });

  test("R6: with Step 2 turned off in that folder it is closed all the same: a member's v1 add adds nobody", async () => {
    const { pc, again } = await otherFolder(false);
    const { devices } = again!.services;
    const stranger = await listMember();
    expect((await v1Add(pc, stranger, "Stranger", devices))[0]).toMatchObject({ outcome: "refused" });
    expect(devices.hasKey(stranger.key)).toBe(false);
  });

  test("R7: pre-pin v1 add row is not let in while the copy does not read", async () => {
    const pc = await listedPc();
    const tablet = await listMember();
    expect((await v1Add(pc, tablet, "Tablet"))[0]).toMatchObject({ outcome: "applied" });
    await pc.account.addDevice(tablet);
    await pinPc(pc);
    pc.fixture.app.stop();
    truncateListFile(pc.fixture.stateDir);
    const again = await restartPc(pc, { pull: true, useClock: true, stopCurrent: false });
    pc.advanceHold();
    expect(again.services.accountList!.status().error).toContain(ACCOUNT_LIST_FILE);
    expect(await again.signsIn(pc.idOf(pc.laptop))).toBeNull();
    expect(await again.signsIn(pc.idOf(tablet))).toBeNull();
  });

  test("R7: pre-pin v1 add row is held back by a fork alarm like every device the PC did not hold when it rose", async () => {
    const pc = await listedPc();
    const tablet = await listMember();
    expect((await v1Add(pc, tablet, "Tablet"))[0]).toMatchObject({ outcome: "applied" });
    await pinPc(pc);
    const { texts } = await pc.account.forkFromStart();
    pc.service.tamperList(pc.account.id, { reader: pc.reader, fork: texts });
    await pc.pull();
    await pc.tick();
    expect(pc.list.status().alarm).toBe("fork");
    pc.service.untamperList(pc.account.id);
    await pc.account.addDevice(tablet);
    await pc.pull();
    pc.advanceHold();
    expect(await pc.signsIn(pc.idOf(tablet))).toBeNull();
  });

  test("R8: the snapshot naming a list device as removed takes it out of nothing", async () => {
    const pc = await pinnedPc();
    await pc.open(pc.idOf(pc.laptop));
    pc.service.removeDevice(ACCOUNT, pc.laptop.key);
    await pc.pull();
    expect(await pc.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(pc.services.devices.sessionRow(pc.idOf(pc.laptop).id)?.role).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("R9: a service that turned Step 2 off before the PC pinned shuts none of the list's devices out once pinned", async () => {
    const pc = await listedPc();
    pc.service.opensAll = false;
    pc.service.reportsStep2Off = true;
    await pc.pull();
    pc.service.opensAll = true;
    pc.service.reportsStep2Off = false;
    await pc.list.wantList(pc.account.id);
    await pc.account.addPostedPc(pc.endpoint);
    pc.service.opensAll = false;
    pc.service.reportsStep2Off = true;
    await pc.pull();
    await pc.tick();
    expect(pc.list.status().pinned).toBe(true);
    pc.advanceHold();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("R10: removed and listed again under a new listing: the pinned PC stays in its account and lets its devices in", async () => {
    const pc = await pinnedPc();
    expect(PcAccountState.open(pc.fixture.stateDir).binding()?.listing_id).toMatch(/^[0-9a-f]{32}$/);
    expect((await unlistPc(pc.service, pc.serverId)).status).toBe(204);
    expect((await pc.service.fetch(new Request(`https://account.test/v1/pcs/${pc.serverId}`, {
      method: "PUT", headers: { authorization: `Bearer ${pc.service.issueToken(ACCOUNT)}` },
      body: JSON.stringify({ label: "PC", public_key: pc.endpoint, relay: "wss://relay.test" }),
    }))).status).toBe(200);
    await pc.pull();
    expect(pc.services.devices.account()).toBe(ACCOUNT);
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    await pc.open(pc.idOf(pc.laptop));
    pc.service.removeDevice(ACCOUNT, pc.laptop.key);
    await pc.pull();
    await pc.services.accountMailbox.readSnapshot();
    expect(pc.rowKeys()).toContain(pc.laptop.key);
    expect(pc.services.devices.sessionRow(pc.idOf(pc.laptop).id)?.role).toBe("drive");
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("R11: an until that passed stays passed after a restart within the minute with clock set back and service away", async () => {
    const pc = await pinnedPc();
    const borrowed = await listMember();
    const untilSec = pc.time.seconds() + 120;
    await pc.account.addDevice(borrowed, { power: "bound", until: untilSec });
    await pc.pull();
    pc.advanceHold();
    const link = await pc.open(pc.idOf(borrowed));
    pc.time.advance((untilSec - 30 - pc.time.seconds()) * 1000);
    await pc.pull();
    pc.reach.away = true;
    pc.time.advance(32_000);
    await pc.tick();
    expect(await closedReason(link)).toBe("auth_revoked");
    pc.fixture.app.stop();
    pc.time.advance(-12_000);
    const again = await restartPc(pc, { pull: true, useClock: true, stopCurrent: false });
    expect(pc.time.seconds()).toBeLessThan(untilSec);
    expect(await again.signsIn(pc.idOf(borrowed))).toBeNull();
  });

  test("R12: a member's v1 add delivered through the PC's mailbox adds nobody on a pinned PC", async () => {
    const pc = await pinnedPc();
    const stranger = await listMember();
    const record = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: stranger.key, label: "Stranger", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: pc.member.publicKey }, pc.member.keys.privateKey);
    expect((await pc.service.fetch(new Request("https://account.test/v1/records", { method: "POST", headers: { authorization: `Bearer ${pc.service.issueToken(ACCOUNT)}` }, body: JSON.stringify({ server_ids: [pc.serverId], record }) }))).status).toBe(200);
    await pc.pull();
    await pc.pull();
    pc.advanceHold();
    expect(pc.services.devices.has(pc.idOf(stranger).id)).toBe(false);
    expect(await pc.signsIn(pc.idOf(stranger))).toBeNull();
  });

  test("R13: a key held by a pairing of the PC's own signing in under its account id is refused once its until passed", async () => {
    const pc = await pinnedPc();
    const dev = await addLocalMember(pc, { power: "bound", until: pc.time.seconds() + 60 });
    expect(await pc.signsIn(pc.idOf(dev))).toBe("drive");
    pc.time.advance(61_000);
    expect(await pc.signsIn(pc.idOf(dev))).toBeNull();
    expect(await pc.signsIn(pc.own)).toBe("drive");
  });

  test("R14: the account service that stopped listing a pinned PC still shuts none of the list's devices out after five minutes", async () => {
    const pc = await pinnedPc();
    expect((await unlistPc(pc.service, pc.serverId)).status).toBe(204);
    await pc.pull();
    pc.time.advance(5 * 60_000);
    await pc.pull();
    expect(pc.services.devices.account()).toBe(ACCOUNT);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
  });

  test("R16: a PC bound by one press then pinned stays in its account when unlisted, a minute later too", async () => {
    const time = testTime((fn) => closes.push(fn));
    const service = new FakeAccountService();
    service.opensAll = true;
    service.listAccounts = "*";
    const fixture = relayFixture(false, { accountOpensAll: true, accountService: { url: "https://account.test", fetch: (request: Request) => service.fetch(request) } });
    closes.push(() => fixture.close());
    const { services } = fixture.app.context;
    services.devices.useClock(time.waits);
    rotateRelayIdentity(fixture.stateDir);
    await pressInto(service, services);
    expect(services.devices.serviceBinding()).not.toBeNull();
    const serverId = services.relay.currentIdentity()!.server_id;
    const endpoint = bytesToHex(importPublicKey(services.relay.currentIdentity()!.public_key));
    const list = services.accountList!;
    const pull = async () => { await services.accountMailbox.pull(); await list.settled(); };
    const account = await TestList.start(service, ACCOUNT, undefined, time.seconds);
    const laptop = await listMember();
    await account.addDevice(laptop);
    await pull();
    expect(await list.wantList(account.id)).toMatchObject({ status: { want: account.id } });
    await account.addPostedPc(endpoint);
    await pull();
    expect(list.status()).toMatchObject({ pinned: true, standing: "in" });
    time.advance(JOIN_HOLD_MS + 1_000);
    const laptopSigner: Signer = { keys: laptop.keys, publicKey: laptop.key, id: accountDeviceId(serverId, laptop.key) };
    expect(await signInOn(fixture, serverId, laptopSigner)).toBe("drive");
    expect((await unlistPc(service, serverId)).status).toBe(204);
    await pull();
    time.advance(2 * 60_000);
    await pull();
    expect(services.devices.account()).toBe(ACCOUNT);
    expect(list.status()).toMatchObject({ pinned: true, standing: "in" });
    expect(await signInOn(fixture, serverId, laptopSigner)).toBe("drive");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Independent PC join review (originally review-pc-join-p7.contract.test.ts)
// ---------------------------------------------------------------------------------------------------------------------

describe("PC join review (P7 findings and pins)", () => {
  const joinPc = () => joinPcFixture((fn) => closes.push(fn), { account: ACCOUNT, token: "review-p7-token" });

  async function scanned(made: JoinPcFixture, device: ListMember, options: { vouch?: boolean } = {}) {
    const code = made.pc.devices.startAccountPairing(ACCOUNT).code;
    const key = { keys: device.keys, spki: device.key };
    if (options.vouch !== false) await vouchFor(made.pc, ACCOUNT, key);
    const paired = await signedInWith(made.pc, code, key, { serverId: made.serverId });
    return {
      ...paired,
      names: (list: string) => ask(paired.session, "/api/account/list/named", { method: "POST", body: { account: ACCOUNT, list } }),
      links: async () => sendLink(paired.session, await signAccountRecord({ v: 1, kind: "link", account: ACCOUNT, key: device.key, server_id: made.serverId, device_id: paired.id,
        old_key: device.key, issued_at: new Date().toISOString(), id: newRecordId(), signer: device.key }, device.keys.privateKey)),
    };
  }

  const LIST_ID = "0f484e9226ad290aaac6dea9244aced4e2b7b97297ecd8d52d437a57c33e5383";
  const ADD_SERVER = "0123456789abcdef0123456789abcdef";
  const ADD_ENDPOINT = "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f";
  interface OpenAttempt { adder: string; commitment: string; nonce: string | null; reveal: string | null }

  async function adding() {
    const dir = tempDir("ovis-review-add-");
    closes.push(() => rmSync(dir, { recursive: true, force: true }));
    const keys = await new ListKeyStore(dir).keysFor(ADD_SERVER);
    const adder = await listMember();
    const binding = cardBinding({ key: keys.key, enc: keys.enc, list: LIST_ID, endpoint: ADD_ENDPOINT, invite: null });
    const world = { now: 1_800_000_000_000, serverId: ADD_SERVER, open: null as OpenAttempt | null, joins: 0, nonces: 0, gate: null as Promise<void> | null, held: 0 };
    const add = new ListAdd({
      own: async () => ({ serverId: world.serverId, endpoint: ADD_ENDPOINT, keys }),
      listNamed: async () => LIST_ID,
      call: async (path, body) => {
        const held = world.open;
        if (world.gate !== null) { world.held++; await world.gate; }
        if (path === "/v2/pc/list/keys") return {};
        if (body.nonce === undefined) return { attempt: held };
        world.nonces++;
        world.open = { ...world.open!, nonce: body.nonce as string };
        return { attempt: world.open };
      },
      join: async () => { world.joins++; return { waiting: "waiting" }; },
      now: () => world.now, mono: () => world.now,
    });
    const commits = () => {
      const nonce = randomPairNonce();
      world.open = { adder: adder.key, commitment: toBase64Url(pairCommitment(binding, adder.key, nonce)), nonce: null, reveal: null };
    };
    return { add, world, commits };
  }

  test("FINDING H1: a device that opens session after session hits its per-key budget while another member's removal still lands", async () => {
    const pc = await pinnedPc();
    const held = pc.list.status().head!;
    pc.service.tamperList(pc.account.id, { reader: pc.reader, withholdAfter: held.seq });
    const removal = await pc.account.remove(pc.laptop.key);
    await pc.pull();
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBe("drive");
    const answered: number[] = [];
    for (let index = 0; index < 64; index++) {
      const link = await pc.open(pc.idOf(pc.laptop));
      answered.push((await ask(link, "/api/account/list/head", { method: "POST", body: { list: pc.account.id, place: held } })).status);
      link.channel.close();
    }
    expect(answered.filter((status) => status === 200)).toHaveLength(30);
    expect(answered.filter((status) => status !== 200).every((status) => status === 429)).toBe(true);
    const member = await pc.open(pc.idOf(pc.first));
    const handed = await ask(member, "/api/account/list/page", { method: "POST", body: { list: pc.account.id, after: held.seq, entries: [removal], head: pc.account.place } });
    expect([handed.status, handed.body.error?.code ?? handed.body.verdict]).toEqual([200, "caught_up"]);
    expect(await pc.signsIn(pc.idOf(pc.laptop))).toBeNull();
  }, 60_000);

  test("FINDING L1: a confirmed add that finds the PC bound meanwhile still requires the confirmed adder's signature", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    const other = await listMember();
    await account.addDevice(other);
    await made.start();
    const { phone: digits } = await compared(made, account);
    expect((await made.confirm(digits)).body).toMatchObject({ state: "confirmed" });
    made.pc.devices.bindByService(ACCOUNT);
    await made.admit();
    await account.addPostedPc(made.endpoint, other);
    expect(await made.state()).not.toMatchObject({ state: "added" });
    expect(made.services.accountList!.status()).toMatchObject({ pinned: false });
  });

  test("FINDING L1: cancelling a confirmed add on a PC bound meanwhile clears its want", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    await made.start();
    const { phone: digits } = await compared(made, account);
    expect((await made.confirm(digits)).body).toMatchObject({ state: "confirmed" });
    made.pc.devices.bindByService(ACCOUNT);
    expect(await made.state()).toMatchObject({ state: "confirmed" });
    expect((await made.cancel()).body).toMatchObject({ state: "ended", why: "cancelled" });
    expect(made.services.accountList!.status()).toMatchObject({ want: null });
  });

  test("FINDING L2: ovis add toward an account with no list does not create list keys", async () => {
    const made = await joinPc();
    expect((await made.start()).body).toEqual({ state: "no_list", account: ACCOUNT });
    expect(existsSync(join(made.pc.stateDir, ACCOUNT_LIST_KEYS_FILE))).toBe(false);
  });

  test("FINDING L3: on a PC that follows no list, a watching device gets 403 read_only on list session routes", async () => {
    const pc = await listedPc({ list: false });
    const watching = await relayDevice(pc.fixture, "watch");
    const link = await pc.open(watching);
    const answer = await ask(link, "/api/account/list/head", { method: "POST", body: { list: "ab".repeat(32), place: null } });
    expect([answer.status, answer.body.error?.code]).toEqual([403, "read_only"]);
  });

  test("PIN (A1): after a relay identity reset, ovis add starts a new add for the new PC", async () => {
    const { add, world } = await adding();
    await add.start(ACCOUNT);
    world.serverId = "f".repeat(32);
    world.now += ADD_POLL_MS;
    expect(await add.start(ACCOUNT)).toMatchObject({ state: "waiting", account: ACCOUNT });
  });

  test("PIN (A7): a poll waiting behind cancel answers no commitment and shows no number", async () => {
    const { add, world, commits } = await adding();
    await add.start(ACCOUNT);
    const gate = deferred<void>();
    world.gate = gate.promise;
    world.now += ADD_POLL_MS;
    const out = add.state();
    await until(() => world.held > 0, "The first poll did not reach the account service");
    world.now += ADD_POLL_MS;
    const waiting = add.state();
    const no = add.cancel();
    commits();
    world.gate = null;
    gate.resolve();
    await out;
    expect(await waiting).toMatchObject({ state: "ended", why: "cancelled" });
    expect(await no).toMatchObject({ state: "ended", why: "cancelled" });
    expect(world.nonces).toBe(0);
  });

  test("PIN (F2): a line whose invite the list does not hold joins nothing, whoever then adds the PC", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    const line = await readJoinLine((await newInvite("https://account.test", ACCOUNT, account.id)).line, { service: "https://account.test", followsLists: true });
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/keys") return await forward();
      const { invite: _invite, invite_proof: _proof, ...rest } = await request.json() as Record<string, unknown>;
      return await made.pc.account.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(rest) }));
    };
    const named = { account: ACCOUNT, list: account.id, invite: line.key };
    const { card } = (await made.post("/api/account/list/join", named)).body as unknown as { card: LineProof["card"] };
    const proof = await line.signLineProof({ server_id: made.serverId, card });
    expect((await made.post("/api/account/list/join", { ...named, proof })).body).toMatchObject({ state: "waiting" });
    await made.admit();
    await account.addPostedPc(made.endpoint);
    const refused = await made.post("/api/account/list/join", { ...named, proof });
    expect([refused.status, refused.body.error?.code]).toEqual([409, "invite_unknown"]);
    expect(made.pc.devices.account()).toBeNull();
  });

  test("PIN (F24): loser of a same-folder join keeps the winner's binding and removal copy on disk", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    await made.start();
    const { phone: digits } = await compared(made, account);
    await made.admit();
    await account.addPostedPc(made.endpoint);
    const device = await listMember();
    await account.addDevice(device);
    const shown = made.pc.account.accountList(ACCOUNT)!.head.seq;
    await account.remove(device.key);
    made.pc.account.tamperList(account.id, { reader: { server_id: made.serverId }, withholdAfter: shown });
    const winner = "ab".repeat(16);
    const pcPath = join(made.pc.stateDir, "account-pc.json");
    const listPath = join(made.pc.stateDir, ACCOUNT_LIST_FILE);
    let written = false;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname === "/v2/pc/list/log" && !written) {
        written = true;
        const disk = JSON.parse(readFileSync(pcPath, "utf8")) as { gen: number };
        writeFileSync(pcPath, JSON.stringify({ ...disk, v: 2, gen: disk.gen + 1, binding: { account: ACCOUNT, bind_id: winner, list: account.id } }));
        const keys = await new ListKeyStore(made.pc.stateDir).keysFor(made.serverId);
        const first = pinList(null, { account: ACCOUNT, list: account.id, me: { key: keys.key, endpoint: made.endpoint }, pin: { how: "added" } });
        if (!first.pinned) throw new Error("The copy could not be started");
        const held = made.pc.account.accountList(ACCOUNT)!;
        const taken = await takePage(first.copy, startRead(first.copy, "service"), { list: account.id, after: null, entries: held.entries, head: held.head }, Math.floor(Date.now() / 1000));
        writeFileSync(listPath, JSON.stringify({ v: 1, server_id: made.serverId, bind_id: winner, want: null, save: writeSave(taken.copy) }));
      }
      return await forward();
    };
    expect((await made.confirm(digits)).body).toMatchObject({ state: "added" });
    expect(made.binding()).toMatchObject({ bind_id: winner });
    const saved = await readSave((JSON.parse(readFileSync(listPath, "utf8")) as { save: string }).save);
    expect(saved.read && saved.copy.state?.footing.seq).toBe(shown + 1);
  });

  test("PIN (R5): a PC already in an account starts no add by the list", async () => {
    const made = await joinPc();
    await TestList.start(made.pc.account, ACCOUNT);
    made.pc.devices.bindByService(ACCOUNT);
    const refused = await made.start();
    expect([refused.status, refused.body.error?.code]).toEqual([409, "in_account"]);
    expect(await made.state()).toMatchObject({ state: "none" });
  });

  test("PIN (R6): a PC its account's list removed posts no card and shows no number", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    await made.start();
    await made.confirm((await compared(made, account)).phone);
    await made.admit();
    await account.addPostedPc(made.endpoint);
    expect(await made.state()).toMatchObject({ state: "added" });
    await account.remove(made.pc.account.accountList(ACCOUNT)!.state.pcs[made.endpoint]!.key!);
    await made.services.accountMailbox.pull();
    await made.services.accountList!.settled();
    expect(made.pc.devices.account()).toBeNull();
    expect(made.pc.devices.listRemovedFrom(ACCOUNT)).toBe(true);
    const posts = made.pc.account.accountList(ACCOUNT)!.posts.length;
    const refused = await made.start();
    expect([refused.status, refused.body.error?.code]).toEqual([409, "list_removed"]);
    expect(made.pc.account.accountList(ACCOUNT)!.posts.length).toBe(posts);
  });

  test("PIN (C1/C5): a device this PC paired itself, even vouched by the account, names no list", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    const key = { keys: account.first.keys, spki: account.first.key };
    await vouchFor(made.pc, ACCOUNT, key);
    const paired = await signedInWith(made.pc, made.pc.devices.startPairing().code, key, { serverId: made.serverId });
    const refused = await ask(paired.session, "/api/account/list/named", { method: "POST", body: { account: ACCOUNT, list: account.id } });
    expect([refused.status, refused.body.error?.code]).toEqual([403, "link_required"]);
    expect(made.pc.account.accountList(ACCOUNT)!.posts).toEqual([]);
  });

  test("PIN (C4): a naming the account service did not confirm is judged afresh when asked again", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    const clock = new TestClock();
    made.pc.devices.useClock(clock);
    const dev = await scanned(made, account.first, { vouch: false });
    made.hook.on = async (request, forward) => new URL(request.url).pathname === "/v1/pc/mailbox" ? new Response("away", { status: 503 }) : await forward();
    const first = await dev.names(account.id);
    expect([first.status, first.body.error?.code]).toEqual([503, "account_unavailable"]);
    made.hook.on = null;
    clock.advance(made.services.accountMailbox.serviceRetryMs());
    expect((await dev.names(account.id)).body.state).not.toBe("waiting");
    expect(made.pc.account.accountList(ACCOUNT)!.posts).toEqual([]);
  });

  test("PIN (C8): a naming landing while the row's link waits for vouch closes that link", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    const clock = new TestClock();
    made.pc.devices.useClock(clock);
    const dev = await scanned(made, account.first);
    clock.advance(made.services.accountMailbox.serviceRetryMs());
    const held = deferred<void>();
    let asked = 0;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname === "/v1/pc/mailbox" && asked++ === 0) await held.promise;
      return await forward();
    };
    const linking = dev.links();
    await until(() => asked > 0, "The link did not ask the account service");
    const naming = dev.names(account.id);
    await until(() => listNamingOf(made.pc.devices, dev.id) !== undefined, "The naming did not arrive");
    held.resolve();
    const linked = await linking;
    await until(() => made.services.accountMailbox.serviceRetryMs() > 0, "The first read did not end");
    clock.advance(made.services.accountMailbox.serviceRetryMs());
    expect([linked.status, linked.body.error?.code]).toEqual([409, "list_named"]);
    expect((await naming).body.state).toBe("waiting");
    expect(made.pc.devices.account()).toBeNull();
    expect(made.binding()).toBeNull();
  });

  test("PIN (V1): a re-add reset for another identity leaves this PC's pairing code standing", async () => {
    const made = await joinPc();
    made.pc.devices.startAccountPairing(ACCOUNT);
    expect(made.pc.devices.pinnedCode()).not.toBeNull();
    const base = `http://127.0.0.1:${made.pc.app.port}`;
    const refused = await fetch(`${base}/api/relay/reset-identity`, { method: "POST", headers: { ...made.own, origin: base, "content-type": "application/json", "x-herdr-update": "1" },
      body: JSON.stringify({ removed: { account: ACCOUNT, server_id: "f".repeat(32) } }) });
    expect(await errorCode(refused)).toEqual([409, "identity_changed"]);
    expect(made.pc.devices.pinnedCode()).not.toBeNull();
  });

  test("PIN (F3): a relay identity reset while the confirmed add reads the list binds nothing", async () => {
    const made = await joinPc();
    const account = await TestList.start(made.pc.account, ACCOUNT);
    await made.start();
    const { phone: digits } = await compared(made, account);
    await made.admit();
    await account.addPostedPc(made.endpoint);
    let reset = false;
    made.hook.on = async (request, forward) => {
      if (!reset && new URL(request.url).pathname === "/v2/pc/list/log") { reset = true; await made.services.relay.resetIdentity(); }
      return await forward();
    };
    await made.confirm(digits);
    expect(reset).toBe(true);
    expect(made.pc.devices.account()).toBeNull();
    expect(made.binding()).toBeNull();
  });
});
