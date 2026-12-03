import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { parseAccountDevicesFile } from "../../shared/account-snapshot.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType, type MuxFrame } from "../../shared/relay-mux.ts";
import { privateStateFs } from "../private-state.ts";
import { bounded, relayConnection, relayDevice, relayFixture, TestClock } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE } from "./account-devices.ts";
import { keyOf } from "./account-devices.test-helpers.ts";
import { DeviceJournal, JOURNAL_FILE } from "./device-journal.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { ask, phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { applyAccountRecords } from "./records.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

const listedPc = () => createListedPc(close => closes.push(close));
const listedRows = (stateDir: string) => parseAccountDevicesFile(JSON.parse(readFileSync(join(stateDir, ACCOUNT_DEVICES_FILE), "utf8"))).devices;
const deviceHistory = (stateDir: string, rowId: string) =>
  DeviceJournal.open(stateDir).entries().filter(e => e.row === rowId).map(({ kind, how }) => [kind, how]);

function withOfflineRestart(stateDir: string, fn: (devices: ReturnType<typeof relayFixture>["app"]["context"]["services"]["devices"]) => void) {
  const recovered = relayFixture(false, { stateDir, accountOpensAll: true, accountService: { url: "off" } });
  try { fn(recovered.app.context.services.devices); } finally { recovered.app.stop(); }
}

const selfRemove = (device: Awaited<ReturnType<typeof listedPc>>["device"], issuedAt = new Date().toISOString()) =>
  signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, signer: device.publicKey, key: device.publicKey, id: newRecordId(), issued_at: issuedAt }, device.keys.privateKey);

async function refusal(pc: Pick<Awaited<ReturnType<typeof listedPc>>, "fixture" | "device" | "serverId">, features: readonly string[]) {
  const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
  let failed: Extract<MuxFrame, { type: typeof FrameType.SESSION_ERROR }>["payload"] | undefined;
  link.onFrame = (frame) => { if (frame.type === FrameType.SESSION_ERROR) failed = frame.payload; };
  void link.auth(pc.device, features).catch(() => undefined);
  await bounded(link.serverError);
  return failed;
}

describe("S2-25 an account-joined sign-in over the relay (S25)", () => {
  test("flag off: relay AUTH for a listed-only row bypasses account matching", async () => {
    const clock = new TestClock();
    const epoch = Date.now();
    using _time = spyOn(Date, "now").mockImplementation(() => epoch + clock.now());
    const { fixture, device, serverId } = await createListedPc(close => closes.push(close), clock);
    clock.advance(JOIN_HOLD_MS);
    const live = await relayConnection(fixture, { serverId });
    expect(await live.auth(device, [ACCOUNT_OPENS_ALL_FEATURE])).toMatchObject({ device_id: device.id });
    live.channel.close(1000);
    fixture.app.stop();

    const rolledBack = relayFixture(false, { stateDir: fixture.stateDir, accountOpensAll: false, accountService: { url: "off" } });
    using match = spyOn(rolledBack.app.context.services.devices, "matchAccountRelay");
    try {
      const link = await relayConnection(rolledBack, { serverId });
      expect(await bounded(Promise.race([link.auth(device, [ACCOUNT_OPENS_ALL_FEATURE]), link.serverError]))).toBe("auth_failed");
      expect(match).not.toHaveBeenCalled();
    } finally { rolledBack.close(); }
  });

  test("T59/T67: a first link without a proved list key leaves the sole listed device in join_hold", async () => {
    const service = new FakeAccountService();
    service.opensAll = true;
    const fixture = relayFixture(false, { accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch } });
    closes.push(() => fixture.close());
    const serverId = await registerSnapshotPc(service, fixture);
    const [paired, member] = [await relayDevice(fixture), await phone()];
    const link = await relayConnection(fixture, { serverId });
    await link.auth(paired);
    const record = await signAccountRecord({ v: 1, kind: "link", account: ACCOUNT, key: member.spki, server_id: serverId, device_id: paired.id,
      old_key: paired.publicKey, issued_at: new Date().toISOString(), id: newRecordId(), signer: member.spki }, member.keys.privateKey);
    expect((await ask(link, "/api/account/link", { method: "POST", body: { record } })).status).toBe(200);
    // binding the PC starts the wait after a start (S2-27, T59): the moved key signs in after the binding's first whole read
    expect(await fixture.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    const enrolled = await relayConnection(fixture, { serverId });
    await enrolled.auth({ id: paired.id, keys: member.keys, publicKey: member.spki });
    expect((await ask(enrolled, "/api/account/enroll", { method: "POST", body: { account: ACCOUNT, records: [], last: true } })).status).toBe(200);
    const binding = PcAccountState.open(fixture.stateDir);
    expect(binding.first()).toEqual({ key: member.spki, list_key: null });
    expect(binding.othersEver()).toBe(false);

    service.registerDevice(ACCOUNT, paired.publicKey, "First phone");
    expect(await fixture.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    const device = { ...paired, id: accountDeviceId(serverId, paired.publicKey) };
    expect(await refusal({ fixture, serverId, device }, [ACCOUNT_OPENS_ALL_FEATURE])).toMatchObject({ code: "held", hold: { reason: "join_hold" } });
  });

  test.each([
    ["revoke", JOURNAL_FILE], ["remove", JOURNAL_FILE], ["remove", ACCOUNT_DEVICES_FILE],
    ["block", JOURNAL_FILE], ["block", ACCOUNT_DEVICES_FILE], ["revoke_all", ACCOUNT_DEVICES_FILE],
  ] as const)("P8, T41: offline restart records %s once after replacement of %s failed", async (act, file) => {
    const { fixture, device, member, serverId } = await listedPc();
    const { devices } = fixture.app.context.services;
    const { stateDir } = fixture;
    const rename = privateStateFs.renameSync;
    const fault = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
      if (to === join(stateDir, file)) throw new Error("replacement failed");
      rename(from, to);
    });
    try {
      if (act === "revoke") expect(() => devices.revoke(device.id)).toThrow("replacement failed");
      else if (act === "revoke_all") expect(() => devices.revokeAll()).toThrow("replacement failed");
      else if (act === "remove") await expect(applyAccountRecords(devices, [await selfRemove(device)], serverId)).rejects.toThrow("replacement failed");
      else {
        const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: device.publicKey,
          signer: member.publicKey, target_no: 2, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, member.keys.privateKey);
        expect(await devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied" });
      }
    } finally { fault.mockRestore(); }
    expect(devices.has(device.id)).toBe(false);
    if (act !== "revoke") expect(listedRows(stateDir).map(r => r.id)).toEqual([device.id]);
    fixture.app.stop();
    withOfflineRestart(stateDir, restarted => {
      expect(restarted.isTombstoned(device.publicKey)).toBe(true);
      expect(restarted.has(member.id)).toBe(act !== "revoke_all");
      expect(restarted.has(device.id)).toBe(false);
      expect(listedRows(stateDir)).toEqual([]);
      expect(deviceHistory(stateDir, device.id)).toEqual([["admit", "list"], ["drop", act]]);
    });
  });

  test.each(["before", "after"] as const)("P8, T41: startup finishes an account revoke interrupted %s its journal write", async (cut) => {
    const { fixture, device, member } = await listedPc();
    const { devices } = fixture.app.context.services;
    const path = join(fixture.stateDir, ACCOUNT_DEVICES_FILE);
    const checkpoint = `${path}.at-interrupt`;
    const append = DeviceJournal.prototype.append;
    const failure = spyOn(DeviceJournal.prototype, "append").mockImplementation(function (this: DeviceJournal, entry) {
      if (entry.kind === "drop" && entry.how === "revoke") {
        copyFileSync(path, checkpoint);
        if (cut === "after") append.call(this, entry);
        throw new Error("journal unavailable");
      }
      return append.call(this, entry);
    });
    try { expect(() => devices.revoke(device.id)).toThrow("journal unavailable"); } finally { failure.mockRestore(); }
    const knownAfterFailure = devices.has(device.id);
    expect(devices.isTombstoned(device.publicKey)).toBe(true);
    fixture.app.stop();
    copyFileSync(checkpoint, path);
    withOfflineRestart(fixture.stateDir, restarted => {
      expect({ knownAfterFailure, persisted: listedRows(fixture.stateDir).map(r => r.id), knownAfterRestart: restarted.has(device.id) })
        .toEqual({ knownAfterFailure: false, persisted: [], knownAfterRestart: false });
      expect(restarted.isTombstoned(device.publicKey)).toBe(true);
      expect(restarted.has(member.id)).toBe(true);
      expect(deviceHistory(fixture.stateDir, device.id)).toEqual([["admit", "list"], ["drop", "revoke"]]);
    });
  });

  test("T20, P8: revoke-all intent and all session closes survive a failed account drop journal", async () => {
    const { fixture, device, member } = await listedPc();
    const { devices } = fixture.app.context.services;
    const intent = join(fixture.stateDir, "revoke-all.json");
    const closedWithDeny: string[] = [];
    for (const id of [member.id, device.id]) devices.onRevoke(id, () => { if (existsSync(intent)) closedWithDeny.push(id); });
    const append = DeviceJournal.prototype.append;
    const failure = spyOn(DeviceJournal.prototype, "append").mockImplementation(function (this: DeviceJournal, entry) {
      if (entry.kind === "drop" && entry.how === "revoke_all") throw new Error("journal unavailable");
      return append.call(this, entry);
    });
    try { expect(() => devices.revokeAll()).toThrow("journal unavailable"); } finally { failure.mockRestore(); }
    expect(closedWithDeny.sort()).toEqual([member.id, device.id].sort());
    expect(devices.has(member.id)).toBe(false);
    expect(existsSync(intent)).toBe(true);
    fixture.app.stop();
    withOfflineRestart(fixture.stateDir, restarted => {
      expect(restarted.account()).toBeNull();
      expect(restarted.has(device.id)).toBe(false);
      expect(existsSync(intent)).toBe(false);
    });
  });

  test.each(["local revoke", "account removal"] as const)("T34, G6: a valid list cannot restore a key covered by its %s", async (deny) => {
    const { fixture, device, serverId } = await listedPc();
    const { services } = fixture.app.context;
    if (deny === "local revoke") expect(services.devices.revoke(device.id)).toBe(true);
    else expect(await applyAccountRecords(services.devices, [await selfRemove(device, "2026-11-01T00:00:00.000Z")], serverId)).toMatchObject([{ outcome: "applied" }]);
    expect(await services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(services.devices.isTombstoned(device.publicKey)).toBe(true);
    expect(services.devices.has(device.id)).toBe(false);
  });

  test.each(["enrollment", "held key", "waiting removal"] as const)("T34, G8/G9: a whole read commits without admitting a key blocked by %s", async (gate) => {
    const { fixture, service, serverId, member } = await listedPc();
    const { accountMailbox, accountHolds, devices } = fixture.app.context.services;
    const key = keyOf("k-waiting");
    service.registerDevice(ACCOUNT, key, "Waiting phone");
    if (gate === "enrollment") accountHolds.startEnrolling(member.id);
    else if (gate === "held key") accountHolds.hold([key]);
    else expect(accountMailbox.wait(await signAccountRecord({ v: 1, kind: "remove", key, account: ACCOUNT,
      signer: member.publicKey, id: newRecordId(), issued_at: new Date().toISOString() }, member.keys.privateKey))).toBe(true);
    const append = DeviceJournal.prototype.append;
    using _fence = spyOn(DeviceJournal.prototype, "append").mockImplementation(function (this: DeviceJournal, entry) {
      if (entry.kind === "admit" && entry.key === key) throw new Error("unexpected join notice for blocked key");
      return append.call(this, entry);
    });
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(accountMailbox.error).toBeNull();
    expect(devices.has(accountDeviceId(serverId, key))).toBe(false);
  });

  test("T34, G15: a list stops at 64 unanswered notices and resumes when one is answered", async () => {
    // Exercise all 64 real replacements; the power-loss behavior of fsync is not part of G15.
    using _flush = spyOn(privateStateFs, "fsyncSync").mockImplementation(() => {});
    const { fixture, device, service, serverId } = await listedPc();
    const { accountMailbox, devices } = fixture.app.context.services;
    const [original] = devices.openNotices();
    if (!original) throw new Error("missing initial join notice");
    const ids = Array.from({ length: 65 }, (_, index) => {
      const key = keyOf(`k-${index}`);
      service.registerDevice(ACCOUNT, key, `Phone ${index}`);
      return accountDeviceId(serverId, key);
    });
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.openNotices()).toHaveLength(64);
    expect(devices.openNotices()).toContainEqual(original);
    expect(devices.has(device.id)).toBe(true);
    expect(ids.filter(id => devices.has(id))).toHaveLength(63);

    devices.decideNotice(original.id);
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(ids.filter(id => devices.has(id))).toHaveLength(64);
    expect(devices.openNotices()).toHaveLength(64);
  });

  test("S25: a listed device is held until its notice is out, returning held for Step 2 and auth_failed for old hellos", async () => {
    const pc = await listedPc();
    expect(pc.fixture.app.context.services.devices.has(pc.device.id)).toBe(true);
    const held = await refusal(pc, [ACCOUNT_OPENS_ALL_FEATURE]);
    expect(held).toMatchObject({ code: "held", message: "This device waits for its join hold on this PC", hold: { reason: "join_hold" } });
    expect(Date.parse((held?.hold as { until: string }).until)).toBeGreaterThan(Date.now());
    expect(await refusal(pc, [])).toEqual({ code: "auth_failed", message: "auth_failed" });
  });
});
