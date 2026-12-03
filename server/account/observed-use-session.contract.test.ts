import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { parseAccountDevicesFile, parseSnapshotPage } from "../../shared/account-snapshot.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType, type MuxFrame } from "../../shared/relay-mux.ts";
import { bounded, deferred, relayConnection, relayDevice, TestClock } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE, AccountDeviceStore } from "./account-devices.ts";
import { DeviceJournal } from "./device-journal.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { ask } from "./pairing.test-helpers.ts";
import { RemovalEvidence } from "./removal-evidence.ts";

const EXPIRE_MS = 60 * 86_400_000;
const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

async function pc() {
  const clock = new TestClock();
  clock.advance(Date.UTC(2026, 0, 1, 12));
  const time = spyOn(Date, "now").mockImplementation(() => clock.now());
  closes.push(() => time.mockRestore());
  const listed = await createListedPc(close => closes.push(close), clock);
  expect(listed.fixture.app.context.services.devices.accountError).toBeNull();
  const row = () => parseAccountDevicesFile(JSON.parse(readFileSync(join(listed.fixture.stateDir, ACCOUNT_DEVICES_FILE), "utf8")))
    .devices.find(c => c.id === listed.device.id)!;
  clock.advance(10_000);
  const link = await relayConnection(listed.fixture, { serverId: listed.serverId, websocket: listed.fixture.app.context.services.core.socketHandlers });
  expect((await link.auth(listed.device, [ACCOUNT_OPENS_ALL_FEATURE])).role).toBe("drive");
  return { ...listed, clock, row, link, services: listed.fixture.app.context.services };
}
type Machine = Awaited<ReturnType<typeof pc>>;

async function expirePc() {
  const machine = await pc();
  const original = machine.row();
  machine.clock.advance(EXPIRE_MS);
  return { ...machine, original };
}
const readOk = async (m: Machine) => expect(await m.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
async function tryAuth(machine: Machine, signer = machine.device, onFrame?: (frame: MuxFrame) => void) {
  const returning = await relayConnection(machine.fixture, { serverId: machine.serverId });
  if (onFrame) returning.onFrame = onFrame;
  return bounded(Promise.race([returning.auth(signer, [ACCOUNT_OPENS_ALL_FEATURE]).then(() => "authenticated", () => returning.serverError), returning.serverError]));
}

test("T55: temporary list ineligibility preserves an expired admission", async () => {
  const machine = await expirePc();
  const { accountMailbox } = machine.services;
  expect(machine.row().state).toBe("expired");
  const fetchPage = accountMailbox.snapshotPage.bind(accountMailbox);
  const restricted = spyOn(accountMailbox, "snapshotPage").mockImplementation(async (...args) => {
    const answer = await fetchPage(...args);
    if (!("page" in answer)) return answer;
    const page = parseSnapshotPage(answer.page);
    return { page: { ...page, devices: page.devices.map(d => d.key === machine.device.publicKey ? { ...d, eligible: false } : d) } };
  });
  try { await readOk(machine); } finally { restricted.mockRestore(); }
  await readOk(machine);
  expect(machine.row()).toMatchObject({ state: "expired", origin: machine.original.origin });
});

test("P9/T54: the PC journals expiry and closes a silent session without a whole read", async () => {
  const machine = await pc();
  const socket = machine.link.openSocket();
  await socket.opened;
  await socket.until(message => message.type === "features");
  machine.service.opensAll = false;
  machine.clock.advance(EXPIRE_MS);
  const drops = DeviceJournal.open(machine.fixture.stateDir).entries().filter(e => e.row === machine.device.id && e.kind === "drop");
  expect([drops.map(e => e.how), machine.row().state, machine.services.devices.canDrive(machine.device.id)]).toEqual([["expired"], "expired", false]);
  expect(await bounded(socket.closed)).toMatchObject({ code: 1008 });
  expect(await bounded(machine.link.serverError)).toBe("auth_changed");
  await bounded(machine.link.closed);
});

test("P9/T54: an idle session cannot refresh its day while whole reads fail", async () => {
  const machine = await expirePc();
  const lastDay = machine.original.last_signin_day;
  machine.service.opensAll = false;
  expect(await machine.services.accountMailbox.readSnapshot()).toMatchObject({ committed: false, reason: "page_failed" });
  expect(await bounded(Promise.race([ask(machine.link, "/api/devices").then(a => a.status, () => machine.link.serverError), machine.link.serverError]))).toBe("auth_changed");
  expect(machine.row()).toMatchObject({ state: "expired", last_signin_day: lastDay });
  machine.service.opensAll = true;
  await readOk(machine);
  expect(machine.row()).toMatchObject({ state: "expired", last_signin_day: lastDay });
});

test("P9/T54: a proved sign-in refuses an idle admission when the service is down", async () => {
  const machine = await expirePc();
  machine.service.opensAll = false;
  expect([await tryAuth(machine), await bounded(machine.link.serverError)]).toEqual(["not_listed", "auth_changed"]);
  expect(machine.row()).toMatchObject({ state: "expired", last_signin_day: machine.original.last_signin_day });
});

test("T55/S27: only the expired device's proved attempt gets a new admission, notice and hold", async () => {
  const machine = await expirePc();
  const previous = machine.original.origin.admit_no;
  await readOk(machine);
  expect([machine.row().state, await bounded(machine.link.serverError)]).toEqual(["expired", "auth_changed"]);
  await readOk(machine);
  expect(machine.row()).toMatchObject({ state: "expired", origin: { admit_no: previous } });

  let holdReason: string | undefined;
  expect(await tryAuth(machine, machine.device, f => { if (f.type === FrameType.SESSION_ERROR) holdReason = f.payload.hold?.reason; })).toBe("held");
  expect(holdReason).toBe("join_hold");
  expect(machine.row()).toMatchObject({ state: "hold", last_signin_day: null, origin: { admit_no: previous + 1 }, hold_until: new Date(machine.clock.now() + 10_000).toISOString() });
  const history = DeviceJournal.open(machine.fixture.stateDir).entries().filter(e => e.row === machine.device.id);
  expect(history.map(({ kind, how, no }) => [kind, how, no])).toEqual([["admit", "list", previous], ["drop", "expired", null], ["admit", "list", previous + 1]]);
  expect(machine.services.devices.openNotices().filter(n => n.row === machine.device.id)).toContainEqual(expect.objectContaining({ kind: "admit", no: previous + 1, account: "acct_1" }));
  machine.clock.advance(10_000);
  const ready = await relayConnection(machine.fixture, { serverId: machine.serverId });
  expect([(await ready.auth(machine.device, [ACCOUNT_OPENS_ALL_FEATURE])).role, (await ask(ready, "/api/devices")).status]).toEqual(["drive", 200]);
});

test("a returning expired key with a waiting block is refused and the list reports no readmission", async () => {
  const machine = await expirePc();
  const { devices, safetyLog } = machine.services, target = machine.device.publicKey;
  expect(machine.row().state).toBe("expired");
  const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, target_no: 2,
    signer: machine.member.publicKey, signer_no: 1, signed_at: new Date(machine.clock.now()).toISOString(), nonce: newRecordId() }, machine.member.keys.privateKey);
  expect(safetyLog?.wait({ record, got: "mailbox", signer_removed: false })).toBe(true);
  const commits = spyOn(AccountDeviceStore.prototype, "commitList");
  try {
    expect([await tryAuth(machine), devices.removedByAccount(target), devices.openNotices().some(n => n.key === target)]).toEqual(["auth_failed", true, false]);
    expect(commits.mock.results.map(r => r.value)).toEqual([{ admitted: [], dropped: [] }]);
  } finally { commits.mockRestore(); }
});

test("readmission origin and confirmation follow a local Revoke at the same wall time", async () => {
  const machine = await expirePc();
  const other = await relayDevice(machine.fixture);
  expect(machine.services.devices.revoke(other.id)).toBe(true);
  const [revoked] = RemovalEvidence.open(machine.fixture.stateDir, null).standingRevokes(other.publicKey);
  expect(await tryAuth(machine)).toBe("held");
  const row = machine.row();
  expect(Date.parse(row.origin.at)).toBeGreaterThan(Date.parse(revoked!.at));
  expect(row.confirmed_at).toBe(row.origin.at);
});

test.each(["wrong proof", "failed read"] as const)("T55/S27: %s cannot authorize later background readmission", async failure => {
  const machine = await expirePc();
  await readOk(machine);
  if (failure === "failed read") machine.service.opensAll = false;
  const signer = failure === "wrong proof" ? { ...machine.member, id: machine.device.id } : machine.device;
  expect(await tryAuth(machine, signer)).toBe(failure === "wrong proof" ? "auth_failed" : "not_listed");
  machine.service.opensAll = true;
  await readOk(machine);
  expect(machine.row()).toMatchObject({ state: "expired", origin: { admit_no: machine.original.origin.admit_no } });
});

test("T55/S27: a proved sign-in's snapshot can commit after its five-second reply", async () => {
  const machine = await expirePc();
  const { accountMailbox, devices } = machine.services, previous = machine.original.origin.admit_no;
  const returning = await relayConnection(machine.fixture, { serverId: machine.serverId });
  const started = deferred<void>(), release = deferred<void>(), page = accountMailbox.snapshotPage.bind(accountMailbox);
  const gate = spyOn(accountMailbox, "snapshotPage").mockImplementation(async (...args) => { const ans = await page(...args); started.resolve(); await release.promise; return ans; });
  jest.useFakeTimers();
  jest.setSystemTime(machine.clock.now());
  try {
    const reply = returning.auth(machine.device, [ACCOUNT_OPENS_ALL_FEATURE]).then(() => "authenticated", () => returning.serverError);
    await started.promise;
    const read = accountMailbox.pull();
    machine.clock.advance(5_001);
    jest.advanceTimersByTime(5_001);
    expect([await reply, machine.row().state]).toEqual(["not_listed", "expired"]);
    release.resolve();
    await read;
    expect(machine.row()).toMatchObject({ state: "hold", origin: { admit_no: previous + 1 }, hold_until: new Date(Date.now() + 10_000).toISOString() });
    expect(devices.openNotices()).toContainEqual(expect.objectContaining({ row: machine.device.id, kind: "admit", no: previous + 1 }));
  } finally { release.resolve(); gate.mockRestore(); jest.useRealTimers(); }
});

test("T55/S27: a failed readmission journal keeps the expired row barred from background reads", async () => {
  const machine = await expirePc();
  await readOk(machine);
  const append = DeviceJournal.prototype.append;
  const fault = spyOn(DeviceJournal.prototype, "append").mockImplementation(function (this: DeviceJournal, entry, ...rest) {
    if (entry.kind === "admit" && entry.key === machine.device.publicKey) throw new Error("readmission journal unavailable");
    return append.call(this, entry, ...rest);
  });
  try { await tryAuth(machine); expect(machine.services.accountMailbox.error).toBe("readmission journal unavailable"); }
  finally { fault.mockRestore(); }
  await readOk(machine);
  expect(machine.row()).toMatchObject({ state: "expired", origin: { admit_no: machine.original.origin.admit_no } });
});
