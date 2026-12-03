import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { readDeviceRegistry, type DeviceStore, type StoredDevice } from "../devices.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { ADMISSION_FILE } from "./admission-order.ts";
import { ACCOUNT, memberSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { pcRecordId, SafetyLog } from "./safety-log.ts";

const [AT, ID_A, ID_B, ID_C, ID_D] = ["2026-10-01T00:00:00.000Z", "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc", "dddddddddddddddd"];
const temps = tempTracker("ovis-order-dirs-");
const extraPaths: string[] = [];
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
  for (const p of extraPaths.splice(0)) rmSync(p, { recursive: true, force: true });
  temps.cleanup();
});

const dir = () => temps.make();
const pair = () => [dir(), dir()] as const;
const newKey = async () => (await phone()).spki;
const originAt = (admit_no: number, how: "code" | "link" = "code") => ({ from: "remote" as const, how, by: null, admit_no, at: AT });
const row = (id: string, extra: Partial<StoredDevice> = {}): StoredDevice => ({ id, label: "Phone", role: "drive", token_hash: "a".repeat(64), created_at: AT, last_seen_at: null, ...extra }) as StoredDevice;
const put = (at: string, devices: StoredDevice[]) => writeFileSync(join(at, "devices.json"), JSON.stringify({ gate_closed_at: AT, devices }), { mode: 0o600 });
const putOrder = (at: string, next_admit: number) => writeFileSync(join(at, ADMISSION_FILE), JSON.stringify({ v: 1, next_admit, binding: null, clears: [], first: null, others_ever: false }), { mode: 0o600 });
const persisted = (at: string) => { const r = readDeviceRegistry(join(at, "devices.json")); return r.kind === "ok" ? Object.fromEntries(r.devices.map((d) => [d.id, d.origin])) : null; };
const start = (at: string, sibling: string | undefined, accountOpensAll: boolean) => { const f = relayFixture(false, { stateDir: at, ...(sibling ? { siblingStateDir: sibling } : {}), accountOpensAll }); fixtures.push(f); return f; };
const startDevices = (at: string, sibling: string | undefined, flag: boolean) => start(at, sibling, flag).app.context.services.devices;
const stop = (f: ReturnType<typeof relayFixture>) => { f.app.stop(); fixtures.splice(fixtures.indexOf(f), 1); };
const pairOne = async (d: DeviceStore, label = "Phone") => d.pairRelay(d.startPairing().code, label, await newKey())!.device.id;
const addLock = (at: string) => SafetyLog.open(at).append({ record: { v: 1, id: pcRecordId(), kind: "lock", account: "acct", target: null, signer: "pc", signed_at: AT, signature: "" } as SafetyRecord, got: "pc" });
const readMaybe = (at: string, file: string) => { try { return readFileSync(join(at, file), "utf8"); } catch { return null; } };

describe("a row's age is its own folder's word (P21, P22, T50)", () => {
  test("T50: only this folder's rows from before the upgrade are stamped legacy; a sibling's row keeps its own number there and none here", () => {
    const [a, b] = pair();
    put(a, [row(ID_A)]);
    putOrder(b, 2);
    put(b, [row(ID_B, { origin: originAt(1) })]);
    start(a, b, true);
    expect([persisted(a), persisted(b)]).toEqual([
      { [ID_A]: expect.objectContaining({ from: "legacy", admit_no: 0 }), [ID_B]: undefined },
      { [ID_A]: undefined, [ID_B]: expect.objectContaining({ from: "remote", admit_no: 1 }) },
    ]);
  });

  test("P22, T27, flag off (with it on, S2-17 drops a row whose keys differ): twins with two origins for one key keep none; a folder keeps its own origin exactly when its copy holds the key the row ends up with", async () => {
    const [a, b] = pair();
    const [keyA, firstKey, movedKey, ourOld, ourNew] = await Promise.all([newKey(), newKey(), newKey(), newKey(), newKey()]);
    putOrder(a, 9);
    putOrder(b, 9);
    const linked = { account: "acct", linked_at: "2026-10-02T00:00:00.000Z", link_moved_key: true };
    put(a, [row(ID_A, { relay_public_key: keyA, origin: originAt(1) }), row(ID_C, { relay_public_key: firstKey, origin: originAt(2) }), row(ID_D, { relay_public_key: ourNew, ...linked, origin: originAt(4, "link") })]);
    put(b, [row(ID_A, { relay_public_key: keyA, origin: originAt(3) }), row(ID_C, { relay_public_key: movedKey, ...linked, origin: originAt(5, "link") }), row(ID_D, { relay_public_key: ourOld, origin: originAt(6) })]);
    start(a, b, false);
    expect([persisted(a), persisted(b)]).toEqual([
      { [ID_A]: undefined, [ID_C]: undefined, [ID_D]: expect.objectContaining({ how: "link", admit_no: 4 }) },
      { [ID_A]: undefined, [ID_C]: expect.objectContaining({ how: "link", admit_no: 5 }), [ID_D]: undefined },
    ]);
  });

  test("T50: a row copied into a folder that never started with the flag is no row of its own there at its first start", async () => {
    const [a, b] = pair();
    put(a, []);
    const first = start(a, undefined, true);
    const aLocal = await pairOne(first.app.context.services.devices, "A local");
    stop(first);
    stop(start(a, b, true));
    expect(persisted(b)).toEqual({ [aLocal]: undefined });
    const bLocal = await pairOne(startDevices(b, a, true), "B local");
    expect(persisted(b)).toEqual({ [aLocal]: undefined, [bLocal]: expect.objectContaining({ from: "remote", admit_no: 1 }) });
  });

  test("P22: a twin keeps its own folder's origin across starts with a sibling: a copy with none erases nothing", async () => {
    const [a, b] = pair();
    put(a, [row(ID_A)]);
    put(b, []);
    const first = start(a, b, true);
    const paired = await pairOne(first.app.context.services.devices);
    stop(first);
    for (let i = 0; i < 3; i++) stop(start(a, b, true));
    expect([persisted(a), persisted(b)]).toEqual([
      { [ID_A]: expect.objectContaining({ from: "legacy", admit_no: 0 }), [paired]: expect.objectContaining({ from: "remote", admit_no: 1 }) },
      { [ID_A]: undefined, [paired]: undefined },
    ]);
  });

  test("P21: a missing order file beside numbered rows fails closed before a sibling merge can touch them", () => {
    const [a, b] = pair();
    put(a, [row(ID_A, { origin: originAt(1) }), row(ID_B, { origin: originAt(2) }), row(ID_C, { origin: originAt(3) })]);
    put(b, []);
    expect([startDevices(a, b, true).failsClosed, Object.values(persisted(a)!).map((o) => o?.admit_no)]).toEqual([true, [1, 2, 3]]);
  });

  test("T50: a key a merge brings to an old row on its first start is no key this folder held before the upgrade", async () => {
    const [a, b] = pair();
    const [oldKey, linkedKey] = [await newKey(), await newKey()];
    put(a, [row(ID_A, { relay_public_key: oldKey })]);
    putOrder(b, 5);
    put(b, [row(ID_A, { relay_public_key: linkedKey, account: "acct", linked_at: "2026-10-02T00:00:00.000Z", link_moved_key: true, origin: originAt(4, "link") })]);
    stop(start(a, b, false));
    start(a, b, true);
    expect([persisted(a), persisted(b)]).toEqual([{ [ID_A]: undefined }, { [ID_A]: expect.objectContaining({ how: "link", admit_no: 4 }) }]);
  });

  test("P22: a link that moves a key names no approver, whoever approved the key before it", async () => {
    const [a, b] = pair();
    const memberKey = await newKey(), oldKey = await newKey();
    put(a, [row(ID_A, { relay_public_key: memberKey, account: ACCOUNT, linked_at: AT })]);
    put(b, []);
    const { fixture, firstRead } = memberSnapshotPc({ stateDir: a, siblingStateDir: b });
    fixtures.push(fixture);
    await firstRead();
    const { devices } = fixture.app.context.services;
    const id = devices.pairRelay(devices.startPairing(Date.now(), { remote: true, startedBy: ID_A, memberRequired: true, by: null }).code, "Phone", oldKey)!.device.id;
    expect(persisted(a)?.[id]).toMatchObject({ how: "member", by: memberKey, admit_no: 1 });
    devices.linkAccountKey(id, oldKey, await newKey(), ACCOUNT);
    expect(persisted(a)?.[id]).toMatchObject({ how: "link", by: null, admit_no: 2 });
  });

  test("P21: an order file missing or behind this folder's own numbered rows is strict, even when a sibling merge removes those rows", async () => {
    for (const damage of ["missing", "behind"] as const) {
      const [a, b] = pair();
      put(a, []);
      const first = start(a, undefined, true);
      const ids = [await pairOne(first.app.context.services.devices), await pairOne(first.app.context.services.devices), await pairOne(first.app.context.services.devices)];
      stop(first);
      stop(start(a, b, true));
      const there = start(b, undefined, true);
      for (const id of ids) there.app.context.services.devices.revoke(id);
      stop(there);
      if (damage === "missing") rmSync(join(a, ADMISSION_FILE)); else putOrder(a, 2);
      addLock(b);
      const logs = () => [a, b].map((at) => readMaybe(at, "account-log.json"));
      const before = logs();
      stop(start(a, b, true));
      expect([logs(), startDevices(a, b, true).failsClosed, Object.keys(persisted(a)!).sort()]).toEqual([before, true, [...ids].sort()]);
      for (const siblingFlag of [true, false]) {
        const healthy = start(b, a, siblingFlag);
        expect(() => healthy.app.context.services.devices.startPairing()).toThrow();
        stop(healthy);
        expect([startDevices(a, b, true).failsClosed, Object.keys(persisted(a)!).sort()]).toEqual([true, [...ids].sort()]);
      }
    }
  });

  test("P21: a key this folder numbers on an imported row makes it its own, and the order is checked against it", async () => {
    const [a, b] = pair(), oldKey = await newKey();
    put(a, []);
    putOrder(b, 2);
    put(b, [row(ID_B, { relay_public_key: oldKey, origin: originAt(1) })]);
    const first = start(a, b, true);
    first.app.context.services.devices.linkAccountKey(ID_B, oldKey, await newKey(), "acct");
    stop(first);
    const linked = (readDeviceRegistry(join(a, "devices.json")) as { devices: StoredDevice[] }).devices[0]!;
    expect(linked).toMatchObject({ origin: { how: "link", admit_no: 1 } });
    expect(linked.imported).toBeUndefined();
    rmSync(join(a, ADMISSION_FILE));
    expect(startDevices(a, b, true).failsClosed).toBe(true);
  });

  test("P22: a key replaced with the release flag off keeps no age of the key before it", async () => {
    const at = dir(), oldKey = await newKey();
    putOrder(at, 2);
    put(at, [row(ID_A, { relay_public_key: oldKey, origin: originAt(1) })]);
    startDevices(at, undefined, false).linkAccountKey(ID_A, oldKey, await newKey(), "acct");
    expect(persisted(at)).toEqual({ [ID_A]: undefined });
  });

  test("P22: two folders that each numbered a row 1 keep only their own after a flag-off merge and a flag-on start", () => {
    const [a, b] = pair();
    for (const [at, id] of [[a, ID_A], [b, ID_B]] as const) { putOrder(at, 2); put(at, [row(id, { origin: originAt(1) })]); }
    stop(start(a, b, false));
    expect([startDevices(a, b, true).failsClosed, persisted(a), persisted(b)]).toEqual([
      false,
      { [ID_A]: expect.objectContaining({ admit_no: 1 }), [ID_B]: undefined },
      { [ID_A]: undefined, [ID_B]: expect.objectContaining({ admit_no: 1 }) },
    ]);
  });

  test("S19: a folder whose sibling's order is damaged is not merged with it and fails closed, flag on or off, writing nothing", () => {
    for (const flag of [true, false]) {
      const [a, b] = pair();
      put(b, [row(ID_B, { origin: originAt(1) })]);
      const devices = startDevices(a, b, flag);
      expect(devices.gated).toBe(true);
      expect(() => devices.startPairing()).toThrow();
      expect([existsSync(join(a, "devices.json")), persisted(b)]).toEqual([false, { [ID_B]: expect.objectContaining({ admit_no: 1 }) }]);
    }
  });

  test("S29: a folder whose order is damaged is blocked at every start, flag on or off, sibling or not, and writes nothing", async () => {
    for (const damage of ["missing", "behind"] as const) {
      const at = dir(), keys = [await newKey(), await newKey()];
      put(at, keys.map((k, n) => row(`${"a".repeat(15)}${n}`, { relay_public_key: k, origin: originAt(n + 1) })));
      if (damage === "behind") putOrder(at, 2);
      writeFileSync(join(at, "account-tombstones.pending.json"), JSON.stringify({ v: 1, tombstones: [{ key: keys[0], account: "", record_id: "local", removed_at: "2026-10-02T00:00:00.000Z" }] }), { mode: 0o600 });
      addLock(at);
      const files = () => ["devices.json", "account-log.json", ADMISSION_FILE, "account-tombstones.json", "account-tombstones.pending.json"].map((f) => readMaybe(at, f));
      const before = files();
      for (const flag of [false, true]) {
        const started = start(at, undefined, flag);
        expect(started.app.context.services.devices.gated).toBe(true);
        expect(() => started.app.context.services.devices.startPairing()).toThrow();
        stop(started);
        expect(files()).toEqual(before);
      }
    }
  });

  test("P22: with the release flag off a twin keeps this folder's own origin, never the sibling's", () => {
    const [a, b] = pair();
    put(a, [row(ID_A)]);
    put(b, [row(ID_A, { origin: originAt(1) })]);
    start(a, b, false);
    expect([persisted(a), persisted(b)]).toEqual([{ [ID_A]: undefined }, { [ID_A]: expect.objectContaining({ admit_no: 1 }) }]);
  });

  test("P22: a merge with the flag off, then a start with it on, neither locks this PC nor takes the sibling's number, whichever dir had the flag", () => {
    for (const flagOnFirst of ["sibling", "this"] as const) {
      const [a, b] = pair();
      const [numbered, plain] = flagOnFirst === "sibling" ? [b, a] : [a, b];
      putOrder(numbered, 4);
      put(numbered, [row(ID_B, { origin: originAt(3) })]);
      put(plain, []);
      stop(start(plain, numbered, false));
      expect(persisted(plain)).toEqual({ [ID_B]: undefined });
      expect([startDevices(plain, numbered, true).failsClosed, persisted(plain), persisted(numbered)])
        .toEqual([false, { [ID_B]: undefined }, { [ID_B]: expect.objectContaining({ admit_no: 3 }) }]);
    }
  });

  test("P21: a folder opened by its real path and through a link to it is one order", () => {
    const at = dir(), linked = `${at}-link`;
    symlinkSync(at, linked);
    extraPaths.push(linked);
    expect(PcAccountState.open(linked)).toBe(PcAccountState.open(at));
  });

  test("P22: digits approved with no member name the path digits and no approver, whatever code is pending", async () => {
    const at = dir();
    put(at, [row(ID_A, { relay_public_key: await newKey(), account: "acct", linked_at: AT })]);
    const devices = startDevices(at, undefined, true);
    devices.startPairing(Date.now(), { remote: true, startedBy: ID_A, memberRequired: true, by: null });
    const id = devices.pairRelayApproved("Digits", await newKey(), { path: "code" })!.device.id;
    expect(persisted(at)?.[id]).toMatchObject({ how: "digits", by: null });
  });

  test("P22: with the release flag off a merge copies a sibling's row with no origin, and an unreadable origin is no age, not a bad registry", () => {
    const [a, b] = pair();
    put(a, []);
    put(b, [row(ID_B, { origin: originAt(1) })]);
    start(a, b, false);
    expect([persisted(a), persisted(b)?.[ID_B]]).toEqual([{ [ID_B]: undefined }, expect.objectContaining({ admit_no: 1 })]);
    const c = dir();
    put(c, [row(ID_C, { origin: { from: "nowhere" } as never })]);
    expect(readDeviceRegistry(join(c, "devices.json")).kind).toBe("ok");
  });

  test("P21: one folder has one order handle, and no number is given twice", () => {
    const at = dir(), [first, second] = [PcAccountState.open(at), PcAccountState.open(at)];
    expect(second).toBe(first);
    first.migrate(null, false);
    expect([first.admit("remote", "code", null, Date.now()).admit_no, second.admit("remote", "code", null, Date.now()).admit_no]).toEqual([1, 2]);
  });

  test("P21: an order file behind the numbers its rows carry is damage", () => {
    const at = dir();
    putOrder(at, 2);
    put(at, [row(ID_A, { origin: originAt(3) })]);
    expect(startDevices(at, undefined, true).accountError).not.toBeNull();
  });

  test("P22: by names the member who approved, and only a member", async () => {
    const at = dir(), devices = startDevices(at, undefined, true);
    const outsider = await pairOne(devices, "Outsider");
    const added = devices.pairRelay(devices.startPairing(Date.now(), { remote: true, startedBy: outsider, memberRequired: false, by: null }).code, "By code", await newKey())!.device.id;
    expect(persisted(at)?.[added]).toMatchObject({ how: "code", by: null });
  });

  test("T50: the legacy pass runs at start even while the old tombstone file cannot be read", () => {
    const at = dir();
    put(at, [row(ID_A)]);
    mkdirSync(join(at, "account-tombstones.json"));
    start(at, undefined, true);
    expect(persisted(at)?.[ID_A]).toMatchObject({ from: "legacy", admit_no: 0 });
  });
});
