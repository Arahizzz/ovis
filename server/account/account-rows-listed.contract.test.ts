import { afterEach, expect, spyOn, test } from "bun:test";
import { newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import type { DeviceConnection, DevicePairedEvent, PairedDevice } from "../../shared/protocol.ts";
import type { Access } from "../access.ts";
import { handleDeviceRequest } from "../devices.ts";
import type { ServerContext } from "../dispatch.ts";
import { handleJoinSeen, JOIN_SEEN_PATH, shownTo, type JoinViewer } from "../join-notices.ts";
import { machinePairingEvents } from "../machine-pairing-events.ts";
import { relayConnection, relayFixture } from "../relay/test-helpers.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { ask, phone } from "./pairing.test-helpers.ts";
import { EXPIRY_DAYS } from "./row-expiry.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });
const listedPc = () => createListedPc((close) => closes.push(close));
type Pc = Awaited<ReturnType<typeof listedPc>>;
const LOCAL: Access = { level: "full", via: "local", role: "drive" };

async function withOffsetNow<T>(offsetMs: number, fn: () => Promise<T> | T): Promise<T> {
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + offsetMs);
  try { return await fn(); } finally { clock.mockRestore(); }
}
async function ownList(port: number): Promise<PairedDevice[]> {
  const res = await fetch(`http://127.0.0.1:${port}/api/devices`);
  expect(res.status).toBe(200);
  return (await res.json() as { devices: PairedDevice[] }).devices;
}
async function handlerList(pc: Pc, live = new Map<string, DeviceConnection>()): Promise<PairedDevice[]> {
  const res = await handleDeviceRequest(new Request("http://127.0.0.1/api/devices"), "/api/devices", pc.fixture.app.context.services.devices, LOCAL, null, undefined, false, { list: () => live, check: async () => {} }, true);
  expect(res.status).toBe(200);
  return (await res.json() as { devices: PairedDevice[] }).devices;
}

test("GET /api/devices lists an account-joined row once, marked through_account, while list(null) keeps devices.json alone", async () => {
  const { fixture, device, member } = await listedPc();
  const { devices } = fixture.app.context.services;
  const rows = await ownList(fixture.app.port), joined = rows.find((r) => r.id === device.id);
  expect([devices.list(null).map((r) => r.id), rows.map((r) => r.id).sort()]).toEqual([[member.id], [member.id, device.id].sort()]);
  expect(joined).toMatchObject({ label: "Laptop", role: "drive", current: false, via_relay: true, through_account: true });
  expect([joined?.account, joined?.account_key, rows.find((r) => r.id === member.id)?.through_account, devices.list(null).map((r) => r.id)]).toEqual([undefined, undefined, undefined, [member.id]]);
});

test("the account-joined row's own session sees itself as this device, and the PC's window sees its connection", async () => {
  const { fixture, device, member, serverId } = await listedPc();
  await withOffsetNow(JOIN_HOLD_MS, async () => {
    const link = await relayConnection(fixture, { serverId });
    await link.auth(device);
    const answer = await ask(link, "/api/devices");
    expect(answer.status).toBe(200);
    const seen = (answer.body as unknown as { devices: PairedDevice[] }).devices;
    expect(seen.find((r) => r.id === device.id)).toMatchObject({ current: true, through_account: true, remote_revoke: "allowed" });
    expect(seen.find((r) => r.id === member.id)).toMatchObject({ current: false, remote_revoke: "older" });
    expect([seen.filter((r) => r.current).length, (await ownList(fixture.app.port)).some((r) => r.current)]).toEqual([1, false]);
  });
});

test("the PC's own window sees how an account-joined row's session reaches it, by the row's id", async () => {
  const pc = await listedPc(), connection: DeviceConnection = { route: "relay", relay: "wss://relay.ovis.sh", rtt_ms: 40, since: new Date().toISOString() };
  const rows = await handlerList(pc, new Map([[pc.device.id, connection]]));
  expect(rows.find((r) => r.id === pc.device.id)).toMatchObject({ through_account: true, connection });
  expect(rows.find((r) => r.id === pc.member.id)?.connection).toBeUndefined();
});

test("an expired account-joined row is not listed, by the clock or by its state", async () => {
  const { fixture, device } = await listedPc();
  expect((await ownList(fixture.app.port)).some((r) => r.id === device.id)).toBe(true);
  await withOffsetNow((EXPIRY_DAYS + 1) * 86_400_000, async () => {
    expect((await ownList(fixture.app.port)).some((r) => r.id === device.id)).toBe(false);
    fixture.app.context.services.accountRows?.store()?.expire();
  });
  expect([fixture.app.context.services.accountRows?.row(device.id)?.state, (await ownList(fixture.app.port)).some((r) => r.id === device.id)]).toEqual(["expired", false]);
});

test.each(["lock", "freeze"] as const)("an account-joined row that cannot sign in here (%s) is not listed as a usable device", async (change) => {
  const pc = await listedPc(), { safetyLog, accountRows } = pc.fixture.app.context.services;
  expect((await handlerList(pc)).some((r) => r.id === pc.device.id)).toBe(true);
  if (change === "lock") expect(safetyLog?.appendLock({ account: ACCOUNT })).toMatchObject({ outcome: "applied" });
  else expect(safetyLog?.append({ got: "snapshot", record: { v: 1, kind: "freeze", id: `f:${"c".repeat(64)}`, account: ACCOUNT, target: pc.device.publicKey, after: 1, signer: "service", signed_at: new Date().toISOString(), signature: "" } }).outcome).toBe("applied");
  expect([accountRows?.row(pc.device.id) !== null, (await handlerList(pc)).some((r) => r.id === pc.device.id)]).toEqual([true, false]);
});

test("the PC's own window renames and revokes an account-joined row by its id, through the routes every row uses", async () => {
  const pc = await listedPc(), { devices, accountRows } = pc.fixture.app.context.services;
  const call = (method: string, body?: unknown) => handleDeviceRequest(new Request(`http://127.0.0.1/api/devices/${pc.device.id}`, {
    method, headers: { origin: "http://127.0.0.1", "x-herdr-machine": "1", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), `/api/devices/${pc.device.id}`, devices, LOCAL, null, undefined, false, undefined, true);
  const renamed = await call("PATCH", { label: "Work laptop" });
  expect([renamed.status, await renamed.json()]).toEqual([200, expect.objectContaining({ id: pc.device.id, label: "Work laptop", through_account: true, current: false })]);
  expect((await handlerList(pc)).find((r) => r.id === pc.device.id)).toMatchObject({ label: "Work laptop", through_account: true });
  expect([(await call("DELETE")).status, accountRows?.row(pc.device.id), (await handlerList(pc)).map((r) => r.id), devices.list(null).map((r) => r.id)]).toEqual([204, null, [pc.member.id], [pc.member.id]]);
});

type Viewer = { access: Access; peer: ServerContext["peer"]; viewer: JoinViewer };
function listen(fixture: Pc["fixture"], { access, peer, viewer }: Viewer) {
  const told: string[] = [], taken: string[] = [];
  closes.push(machinePairingEvents({ ...fixture.app.context, peer } as ServerContext, access, [], viewer).subscribe((e) => {
    if (e.type === "device-paired") told.push(e.label);
    if (e.type === "device-paired-seen") taken.push(e.event_id);
  }));
  return { told, taken };
}
function viewers(pc: Pc): Record<"own" | "member" | "joined" | "watch" | "portal", Viewer> {
  const { devices } = pc.fixture.app.context.services;
  const relayed = (id: string, key: string, role: "drive" | "watch"): Viewer => {
    const device = { id, label: id, role };
    return { access: { level: "full", via: "relay", role, device }, peer: { kind: "relay", device, sessionId: id, serverId: pc.serverId, key }, viewer: { ownWindow: false, since: devices.addedAt(id) } };
  };
  return {
    own: { access: LOCAL, peer: { kind: "socket" }, viewer: { ownWindow: true, since: undefined } },
    member: relayed(pc.member.id, pc.member.publicKey, "drive"),
    joined: relayed(pc.device.id, pc.device.publicKey, "drive"),
    watch: relayed(pc.member.id, pc.member.publicKey, "watch"),
    portal: { access: { level: "full", via: "portal", role: "drive" }, peer: { kind: "socket" }, viewer: { ownWindow: false, since: undefined } },
  };
}

test("one whole read's admissions are one notice, told to this PC's own window alone: no other device, no push, nobody else marks it seen", async () => {
  const pc = await listedPc(), { joins, devices, accountMailbox, core } = pc.fixture.app.context.services;
  const push = spyOn(core.push, "devicePaired"), paired: DevicePairedEvent[] = [], who = viewers(pc);
  closes.push(() => push.mockRestore());
  devices.onPaired((e) => paired.push(e));
  const live = Object.fromEntries(Object.entries(who).map(([name, viewer]) => [name, listen(pc.fixture, viewer).told]));
  expect(Object.fromEntries(Object.entries(who).map(([name, { viewer }]) => [name, joins.waiting().filter((j) => shownTo(j, viewer)).map((j) => j.event.label)])))
    .toEqual({ own: ["Laptop"], member: [], joined: [], watch: [], portal: [] });

  for (const [label, dev] of [["Tablet", await phone()], ["Pixel", await phone()]] as const) pc.service.registerDevice(ACCOUNT, dev.spki, label);
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  expect([live, paired, listen(pc.fixture, who.own).told, listen(pc.fixture, who.member).told])
    .toEqual([{ own: ["Laptop", "Tablet +1"], member: [], joined: [], watch: [], portal: [] }, [], ["Laptop", "Tablet +1"], []]);
  expect(push).not.toHaveBeenCalled();

  const [notice] = joins.waiting().filter((j) => j.event.label === "Tablet +1");
  const mark = ({ access, viewer }: Viewer) => handleJoinSeen(new Request(`http://127.0.0.1${JOIN_SEEN_PATH}`, {
    method: "POST", headers: { origin: "http://127.0.0.1", "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ event_id: notice!.event.event_id }),
  }), joins, access, viewer);
  expect([[await mark(who.member), await mark(who.joined), await mark(who.own)].map((r) => r.status), joins.waiting().map((j) => j.event.label)]).toEqual([[404, 404, 200], ["Laptop"]]);
});

test("Not me takes the notice back from this PC's own window once its row is dropped", async () => {
  const pc = await listedPc(), { joins, devices } = pc.fixture.app.context.services, [notice] = joins.waiting();
  expect(notice?.event.label).toBe("Laptop");
  const own = listen(pc.fixture, viewers(pc).own);
  const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: pc.device.publicKey, signer: pc.member.publicKey, target_no: 2, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, pc.member.keys.privateKey);
  expect(await devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied" });
  expect([devices.has(pc.device.id), own.taken, joins.waiting()]).toEqual([false, [notice!.event.event_id], []]);
});

test("a notice is told once a whole read: not again on a re-read, a sign-in or a restart", async () => {
  const { fixture, device, service, serverId } = await listedPc(), { joins, accountMailbox } = fixture.app.context.services;
  const told: string[] = [];
  joins.onListed((e) => told.push(e.label));
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  await withOffsetNow(JOIN_HOLD_MS, async () => { await (await relayConnection(fixture, { serverId })).auth(device); });
  expect(told).toEqual([]);

  service.registerDevice(ACCOUNT, (await phone()).spki, "Tablet");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const [first] = joins.waiting();
  expect([told, joins.waiting().map((j) => j.event.label), joins.see(first!.event.event_id)]).toEqual([["Tablet"], ["Laptop", "Tablet"], true]);
  fixture.app.stop();

  const reopened = relayFixture(false, { stateDir: fixture.stateDir, accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch } });
  closes.unshift(() => reopened.app.stop());
  const again: string[] = [];
  reopened.app.context.services.joins.onListed((e) => again.push(e.label));
  expect(await reopened.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  expect([again, reopened.app.context.services.joins.waiting().map((j) => j.event.label)]).toEqual([[], ["Tablet"]]);
});
