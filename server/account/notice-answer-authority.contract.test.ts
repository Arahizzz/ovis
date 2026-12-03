import { afterEach, expect, spyOn, test } from "bun:test";
import { accountDeviceId, newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { ACCOUNT_OPENS_ALL_FEATURE } from "../../shared/relay-mux.ts";
import * as herdr from "../herdr/client.ts";
import { relayConnection, relayDevice } from "../relay/test-helpers.ts";
import { DeviceJournal } from "./device-journal.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

type ListedPc = Awaited<ReturnType<typeof createListedPc>>;

async function openSocketAs(pc: ListedPc, device: ListedPc["member"]) {
  const link = await relayConnection(pc.fixture, { serverId: pc.serverId, websocket: pc.fixture.app.context.services.core.socketHandlers });
  await link.auth(device, [ACCOUNT_OPENS_ALL_FEATURE]);
  const socket = link.openSocket();
  await socket.opened;
  return { link, socket };
}

test.each(["listed", "transferred"] as const)("S2P-10: Not me on a %s admission replays its close to an offline observer", async (kind) => {
  const pc = await createListedPc(close => closes.push(close));
  const { fixture, member, serverId, service } = pc;
  const { devices, accountMailbox } = fixture.app.context.services;
  const [observer, target] = [await relayDevice(fixture), await phone()];
  const targetId = accountDeviceId(serverId, target.spki);
  service.registerDevice(ACCOUNT, target.spki, "New phone");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const notice = devices.openNotices().find(entry => entry.row === targetId)!;
  expect(notice).toBeDefined();

  const { link: before, socket: observing } = await openSocketAs(pc, observer);
  const initial = await observing.until(m => m.type === "device-notice-replay");
  if (initial.type !== "device-notice-replay") throw new Error("Missing observer replay");
  expect(initial.replay.notices.find(e => e.id === notice.id)).toMatchObject({ open: true });
  observing.send({ type: "notice-seen", seq: notice.seq });
  observing.send({ type: "ping", id: 10 });
  await observing.until(m => m.type === "pong" && m.id === 10);
  before.stop();
  await before.closed;

  if (kind === "transferred") {
    expect(devices.pairRelayApproved("New phone", target.spki, { path: "account", addedBy: member.id, id: targetId })?.device.id).toBe(targetId);
    expect(devices.openNotices().find(e => e.id === notice.id)).toEqual(notice);
  }
  let atRemoval: ReturnType<DeviceJournal["replay"]> | undefined;
  closes.push(devices.onNotice(entry => {
    if (entry.row === targetId && (entry.kind === "remove" || entry.kind === "drop")) {
      atRemoval = DeviceJournal.open(fixture.stateDir).replay(observer.id, n => n.id === notice.id);
    }
  }));
  const block = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: target.spki,
    target_no: 3, signer: member.publicKey, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, member.keys.privateKey);
  const { socket: answering } = await openSocketAs(pc, member);
  answering.send({ type: "notice-answer", answer: "not_me", id: notice.id, blocks: [block] });
  expect(await answering.until(m => m.type === "notice-answer-result")).toMatchObject({ receipts: [{ outcome: "applied", id: block.id }] });
  expect(devices.has(targetId)).toBe(false);
  expect(devices.openNotices().some(e => e.id === notice.id)).toBe(false);

  const { socket: reconnected } = await openSocketAs(pc, observer);
  const replay = await reconnected.until(m => m.type === "device-notice-replay");
  if (replay.type !== "device-notice-replay") throw new Error("Missing reconnect replay");
  expect(replay.replay.cut).toBe(0);
  expect(replay.replay.notices.filter(e => e.id === notice.id)).toMatchObject([{ id: notice.id, kind: "admit", open: false }]);
  expect(atRemoval?.notices).toMatchObject([{ id: notice.id, kind: "admit", open: false }]);
});

test("a same-account watch member cannot block a listed device or decide its notice", async () => {
  const pc = await createListedPc(close => closes.push(close));
  const { devices, safetyLog } = pc.fixture.app.context.services;
  const notice = devices.openNotices().find(e => e.row === pc.device.id)!;
  devices.update(pc.member.id, { role: "watch" });
  expect(devices.list(null, true).find(r => r.id === pc.member.id)).toMatchObject({ role: "watch", account: ACCOUNT });
  const before = safetyLog!.entries().map(e => e.record.id);
  const block = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: pc.device.publicKey, target_no: 2,
    signer: pc.member.publicKey, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, pc.member.keys.privateKey);
  const { socket } = await openSocketAs(pc, pc.member);
  socket.send({ type: "notice-answer", answer: "not_me", id: notice.id, blocks: [block] });
  await socket.until(m => m.type === "notice-answer-result" && m.id === notice.id);
  expect(devices.openNotices().map(e => e.id)).toContain(notice.id);
  expect(safetyLog!.entries().map(e => e.record.id)).toEqual(before);
});

test.each([
  ["admitted device", true], ["different account", true], ["other same-account row", false], ["other block target", true],
  ["stored receipt", true],
] as const)("G15/T57/P8: Not me from %s leaves open = %s", async (actor, staysOpen) => {
  const pc = await createListedPc(close => closes.push(close));
  const { devices } = pc.fixture.app.context.services;
  const notice = devices.openNotices().find(n => n.row === pc.device.id)!;
  if (actor === "admitted device") {
    expect(devices.pairRelayApproved("Laptop", pc.device.publicKey, { path: "account", addedBy: pc.member.id, id: pc.device.id })?.device.id).toBe(pc.device.id);
    expect(devices.openNotices().some(n => n.id === notice.id)).toBe(true);
  }
  using _clock = spyOn(Date, "now").mockReturnValue(Date.now() + JOIN_HOLD_MS + 1);
  using _snapshot = spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [], agents: [], workspaces: [], tabs: [], layouts: [], version: "fixture", protocol: 22 });
  using _block = spyOn(devices, "applyBlock").mockImplementation(async (_r, _g, onRaise) => {
    if (actor !== "stored receipt") onRaise?.();
    return { outcome: "applied", id: "fixture", n: 1 };
  });
  let caller = actor === "admitted device" ? pc.device : pc.member;
  if (actor === "different account") {
    const foreign = await phone();
    const row = devices.addAccountDevice({ id: "bbbbbbbbbbbbbbbb", key: foreign.spki, label: "Other", role: "drive", account: "acct_other", addedBy: pc.member.id });
    caller = { id: row.id, keys: foreign.keys, publicKey: foreign.spki };
  }
  const { socket } = await openSocketAs(pc, caller);
  socket.send({ type: "notice-answer", answer: "not_me", id: notice.id, blocks: [{
    v: 1, kind: "block", id: "fixture", account: "acct_1", signer: caller.publicKey,
    target: actor === "other block target" ? "unrelated-fixture-key" : pc.device.publicKey,
    target_no: 2, signer_no: 1, signed_at: new Date().toISOString(), nonce: "fixture", signature: "",
  }] });
  await socket.until(m => m.type === "notice-answer-result");
  expect(devices.openNotices().some(n => n.id === notice.id)).toBe(staysOpen);
});
