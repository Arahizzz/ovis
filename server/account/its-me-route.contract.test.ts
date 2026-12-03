import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { DeviceNotice } from "../../shared/account-devices-api.ts";
import { accountDeviceId } from "../../shared/account-records.ts";
import { ACCOUNT_OPENS_ALL_FEATURE } from "../../shared/relay-mux.ts";
import * as herdr from "../herdr/client.ts";
import { privateStateFs } from "../private-state.ts";
import { relayConnection, relayDevice } from "../relay/test-helpers.ts";
import { keyOf } from "./account-devices.test-helpers.ts";
import { DeviceJournal, JOURNAL_FILE } from "./device-journal.ts";
import { ITS_ME_MIN_AGE_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

async function setupHeldPhone(withObserver = false) {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const snapshot = spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [], agents: [], workspaces: [], tabs: [], layouts: [], version: "fixture", protocol: 22 });
  closes.push(() => clock.mockRestore(), () => snapshot.mockRestore());
  const { fixture, member: sayer, service, serverId } = await createListedPc((close) => closes.push(close));
  now += 2 * ITS_ME_MIN_AGE_MS;
  const { devices, accountMailbox, core } = fixture.app.context.services;
  const observer = withObserver ? await relayDevice(fixture) : undefined;
  const key = keyOf("k-held"), id = accountDeviceId(serverId, key);
  service.registerDevice(ACCOUNT, key, "New phone");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const notice = devices.openNotices().find((e) => e.row === id)!;
  const openSocket = async (device: typeof sayer) => {
    const link = await relayConnection(fixture, { serverId, websocket: core.socketHandlers });
    await link.auth(device, [ACCOUNT_OPENS_ALL_FEATURE]);
    const socket = link.openSocket();
    await socket.opened;
    return { link, socket };
  };
  const sendAndSync = async (socket: Awaited<ReturnType<typeof openSocket>>["socket"], msg: Parameters<typeof socket.send>[0], pingId: number) => {
    socket.send(msg);
    socket.send({ type: "ping", id: pingId });
    await socket.until((m) => m.type === "pong" && m.id === pingId);
  };
  return { fixture, sayer, observer, devices, key, id, notice, openSocket, sendAndSync };
}

test("S2P-11, T53: It's me ends the hold and replays the original admission's close to an offline observer", async () => {
  const { fixture, sayer, observer, devices, key, id, notice, openSocket, sendAndSync } = await setupHeldPhone(true);
  expect(devices.sessionRow(id)).toBeNull();
  const before = await openSocket(observer!);
  const initial = await before.socket.until((m) => m.type === "device-notice-replay");
  if (initial.type !== "device-notice-replay") throw new Error("Missing initial observer replay");
  expect(initial.replay.notices.find((e) => e.id === notice.id)).toMatchObject({ open: true });
  await sendAndSync(before.socket, { type: "notice-seen", seq: notice.seq }, 1);
  before.link.stop();
  await before.link.closed;

  const { socket } = await openSocket(sayer);
  const writes: (readonly DeviceNotice[])[] = [], rename = privateStateFs.renameSync, journalPath = join(fixture.stateDir, JOURNAL_FILE);
  const record = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === journalPath) writes.push(DeviceJournal.open(fixture.stateDir).replay(observer!.id, (e) => e.row === id).notices);
  });
  closes.push(() => record.mockRestore());
  await sendAndSync(socket, { type: "notice-answer", id: notice.id, answer: "its_me" }, 2);

  expect({
    refusal: socket.messages.find((m) => m.type === "error"),
    confirmed: socket.messages.some((m) => m.type === "device-notice" && m.notice.kind === "confirm" && m.notice.how === "its_me" && m.notice.row === id),
    session: devices.sessionRow(id),
    open: devices.openNotices().some((e) => e.id === notice.id),
  }).toMatchObject({ refusal: undefined, confirmed: true, session: { role: "drive", key }, open: false });

  const replay = await (await openSocket(observer!)).socket.until((m) => m.type === "device-notice-replay");
  if (replay.type !== "device-notice-replay") throw new Error("Missing reconnect replay");
  const replayed = replay.replay.notices.filter((e) => e.row === id);
  expect([replay.replay.cut, writes]).toEqual([0, [replayed]]);
  expect(replayed).toMatchObject([{ kind: "confirm", how: "its_me", open: false }, { id: notice.id, kind: "admit", open: false }]);
  expect(replayed.find((e) => e.id === notice.id)?.seq).toBeGreaterThan(notice.seq);
});

test("T53: an It's me the PC cannot record answers notice_decision_failed and the same connection keeps answering", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  closes.push(() => logged.mockRestore());
  const { sayer, devices, notice, openSocket, sendAndSync } = await setupHeldPhone();
  const failing = spyOn(devices, "itsMe").mockImplementation(() => { throw new Error("EIO"); });
  closes.push(() => failing.mockRestore());
  const { socket } = await openSocket(sayer);
  await sendAndSync(socket, { type: "notice-answer", id: notice.id, answer: "its_me" }, 7);
  expect({ called: failing.mock.calls.length, error: socket.messages.find((m) => m.type === "error")?.code, open: devices.openNotices().some((e) => e.id === notice.id) })
    .toEqual({ called: 1, error: "notice_decision_failed", open: true });
});
