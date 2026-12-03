import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DeviceStore } from "../devices.ts";
import { bounded, relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { linkRecord, phone, sendLink } from "./pairing.test-helpers.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

function mockNow(initial: number) {
  const time = { now: initial }, clock = spyOn(Date, "now").mockImplementation(() => time.now);
  closes.push(() => clock.mockRestore());
  return time;
}
async function setupLinkedMember() {
  const pc = await createListedPc((close) => closes.push(close));
  const { devices, accountMailbox, accountRows } = pc.fixture.app.context.services;
  const linkedMember = await relayDevice(pc.fixture);
  devices.linkAccountKey(linkedMember.id, linkedMember.publicKey, linkedMember.publicKey, ACCOUNT);
  return { ...pc, devices, accountMailbox, accountRows, linkedMember };
}
async function registerTablet(service: Awaited<ReturnType<typeof createListedPc>>["service"], accountMailbox: { readSnapshot: () => Promise<unknown> }) {
  const target = await phone();
  service.registerDevice(ACCOUNT, target.spki, "Tablet");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  return target;
}
async function recentlyPromoted() {
  const pc = await createListedPc((close) => closes.push(close));
  const { devices, accountMailbox } = pc.fixture.app.context.services;
  const time = mockNow(Date.now() + 3_600_001);
  const recent = await relayDevice(pc.fixture);
  devices.linkAccountKey(recent.id, recent.publicKey, recent.publicKey, ACCOUNT);
  const { spki: key } = await registerTablet(pc.service, accountMailbox);
  const notice = devices.openNotices().find((n) => n.key === key)!, id = notice.row!;
  const approve = (addedBy: string) => devices.pairRelayApproved("Tablet", key, { path: "account", addedBy, id });
  expect([approve(recent.id)?.device.id, devices.sessionRow(id)]).toEqual([id, null]);
  time.now++;
  return { fixture: pc.fixture, devices, elder: pc.member, approve, id, key, notice: notice.id };
}

test("T38: a signed member link transfers an already-live listing to its existing member row", async () => {
  const { fixture, device, member } = await createListedPc((close) => closes.push(close));
  const { accountRows, devices } = fixture.app.context.services;
  mockNow(Date.now() + JOIN_HOLD_MS);
  expect(accountRows?.access(device.id)).toEqual({ ok: true });
  const link = await relayConnection(fixture);
  await link.auth(member);
  const signed = await linkRecord(member.id, ACCOUNT, { spki: member.publicKey, keys: member.keys }, { spki: device.publicKey, keys: device.keys });
  expect([(await sendLink(link, signed)).status, accountRows?.row(device.id), devices.list(null, true).filter((r) => r.account_key === device.publicKey).map((r) => r.id)]).toEqual([200, null, [member.id]]);
});

test.each([false, true])("S25/P17/T38: a member link retires the listing; established approver = %s", async (established) => {
  const { service, devices, accountRows, accountMailbox, linkedMember } = await setupLinkedMember();
  const time = mockNow(Date.now() + (established ? 3_600_001 : 1));
  const { spki } = await registerTablet(service, accountMailbox);
  const [listed] = accountRows?.rowsByKey(spki) ?? [];
  if (!listed || listed.state !== "hold") throw new Error("Expected a held listing");
  expect([devices.linkAccountKey(linkedMember.id, linkedMember.publicKey, spki, ACCOUNT)?.id, accountRows?.rowsByKey(spki), devices.sessionRow(linkedMember.id)])
    .toEqual([linkedMember.id, [], established ? { role: "drive", key: spki, provisional: false } : null]);
  if (!established && listed.hold_until !== null) { time.now = Date.parse(listed.hold_until); expect(devices.sessionRow(linkedMember.id)?.key).toBe(spki); }
});

test("flag off: a colliding member approval refuses without reading carried notices", async () => {
  const { fixture, elder, id, key } = await recentlyPromoted();
  fixture.app.stop();
  const devices = new DeviceStore(fixture.stateDir), notices = spyOn(devices, "openNotices");
  closes.push(() => notices.mockRestore());
  expect([devices.pairRelayApproved("Tablet", key, { path: "account", addedBy: elder.id, id }), devices.sessionRow(id)]).toEqual([null, null]);
  expect(notices).not.toHaveBeenCalled();
});

test("flag off: a held member survives rollback listed but cannot sign in or sign records", async () => {
  const { fixture, service, devices, accountMailbox, linkedMember } = await setupLinkedMember();
  const target = await registerTablet(service, accountMailbox);
  expect([devices.linkAccountKey(linkedMember.id, linkedMember.publicKey, target.spki, ACCOUNT)?.id, devices.sessionRow(linkedMember.id)]).toEqual([linkedMember.id, null]);
  fixture.app.stop();

  const path = join(fixture.stateDir, "devices.json"), before = readFileSync(path);
  const off = relayFixture(false, { stateDir: fixture.stateDir, accountOpensAll: false, accountService: { url: "https://account.test", fetch: service.fetch } });
  closes.push(() => off.close());
  const legacy = off.app.context.services.devices, link = await relayConnection(off);
  await expect(link.auth({ id: linkedMember.id, keys: target.keys, publicKey: target.spki })).rejects.toThrow();
  expect([await bounded(link.serverError), legacy.list(null).some((r) => r.id === linkedMember.id), legacy.sessionRow(linkedMember.id), legacy.accountSigner(target.spki, ACCOUNT, true), readFileSync(path)])
    .toEqual(["auth_failed", true, null, null, before]);
  expect(legacy.revokeAll()).toContain(linkedMember.id);
});

test("H1/T38: an established member's later digits release the same carried hold", async () => {
  const { devices, elder, approve, id, key, notice } = await recentlyPromoted();
  expect([approve(elder.id)?.device.id, devices.openNotices().some((n) => n.id === notice)]).toEqual([id, true]);
  expect(devices.sessionRow(id)).toMatchObject({ role: "drive", key });
});

test("T38/P22: confirming the promoted key on the PC screen releases its hold", async () => {
  const { devices, id, key } = await recentlyPromoted();
  const reservation = devices.redeemCode(devices.startPairing().code, "code", key);
  if (!reservation.ok) throw new Error(`Code reservation failed: ${reservation.reason}`);
  expect([devices.admitConfirmed({ codeId: reservation.codeId, key, label: "Tablet", source: "screen" })?.id, devices.originOf(id)?.from]).toEqual([id, "pc"]);
  expect(devices.sessionRow(id)).toMatchObject({ role: "drive", key });
});
