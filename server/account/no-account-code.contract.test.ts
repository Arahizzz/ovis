import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNT_RECORD_PREFIX, newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import type { DevicePairedEvent } from "../../shared/protocol.ts";
import type { HttpRequest } from "../../shared/relay-mux-engine.ts";
import { DIRECT_CARRIER } from "../../shared/relay-mux.ts";
import { PAIRING_LINK_MS, PAIRING_USES } from "../devices.ts";
import { handleRequest } from "../dispatch.ts";
import { privateStateFs } from "../private-state.ts";
import { LEAVING_MS } from "../relay/session.ts";
import { bounded, deferred, TestClock } from "../relay/test-helpers.ts";
import { ask, ended, linkRecord, nextAsk, pair, pairingPc, phone, sendLink, setUpFor, signedInWith, signIn, untilNextRead, vouchFor, type Answer, type Link, type Pc, type Phone } from "./pairing.test-helpers.ts";

const pcs: Pc[] = [];
afterEach(async () => { mock.restore(); for (const pc of pcs.splice(0)) await pc.close(); });

async function pc() {
  const made = await pairingPc({ server: { accountOpensAll: false } });
  pcs.push(made);
  await setUpFor(made, "acct_1");
  const clock = new TestClock();
  made.devices.useClock(clock);
  return Object.assign(made, { clock });
}
async function tabRow(opts?: Parameters<typeof signedInWith>[3], key?: Phone) {
  const f = await pc();
  const code = await f.tabCode();
  const row = await signedInWith(f, code, key, opts);
  return { f, code, row };
}

const waitingStatus = (id: string) => ({ account: null, members: 0, unlinked: [id], own_word: [], removals: [], adds: [], blocked: [], enrolling: false, blocked_all: false, mailbox: { last_pull_at: null, error: null } });
const barrier = (f: Pc): unknown => { const p = join(f.stateDir, "account-enrolling.json"); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null; };
const tombstones = (f: Pc) => JSON.parse(readFileSync(join(f.stateDir, "account-tombstones.json"), "utf8")).tombstones;
const remove = (f: Pc, id: string) => f.local(`/api/devices/${id}`, { method: "DELETE", headers: { "x-herdr-machine": "1" } });
const removeAll = (f: Pc) => f.local("/api/devices/revoke-all", { method: "POST", headers: { "x-herdr-machine": "1" } });
const expectRefused = (a: Answer, status: number, code: string) => expect([a.status, a.body.error?.code]).toEqual([status, code]);
const link = async (session: Link, id: string, key: Phone, acct = "acct_1", to = key) => sendLink(session, await linkRecord(id, acct, key, to));

function routed() {
  const reached: string[] = [];
  const dispatch: typeof handleRequest = (req, ctx) => { reached.push(`${req.method} ${new URL(req.url).pathname}`); return handleRequest(req, ctx); };
  return { reached, dispatch };
}
function holdRecordCheck() {
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  const prefix = new TextEncoder().encode(ACCOUNT_RECORD_PREFIX);
  const reached = deferred<void>(), gate = deferred<void>();
  let held = false;
  spyOn(crypto.subtle, "verify").mockImplementation(async (alg, key, sig, data) => {
    const bytes = new Uint8Array(ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data);
    if (!held && prefix.every((b, i) => bytes[i] === b)) { held = true; reached.resolve(); await gate.promise; }
    return verify(alg, key, sig, data);
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}
async function withUnwritableDevices<T>(fn: () => Promise<T>, seen: () => void = () => {}): Promise<T> {
  const rename = privateStateFs.renameSync;
  const spy = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (!String(to).endsWith("devices.json")) return rename(from, to);
    seen();
    throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
  });
  try { return await fn(); } finally { spy.mockRestore(); }
}
async function pairOk(f: Pc, code: string, key?: Phone) {
  const made = await pair(f, code, key ?? await phone());
  if ("error" in made) throw new Error(`The pairing was refused: ${made.error}`);
  return made;
}
async function signsIn(f: Pc, id: string, key: Phone): Promise<string> {
  const session = await signIn(f, id, key);
  return "error" in session ? session.error : session.role;
}
async function vouchAndLink(f: Pc, row: { id: string; key: Phone; session: Link }, account = "acct_1") {
  await vouchFor(f, account, row.key);
  return link(row.session, row.id, row.key, account);
}

test("a device that pairs with the relay tab's code is no device of the PC: its role is watch, and it is in no list and on no disk", async () => {
  const f = await pc();
  const code = await f.tabCode();
  const announced: DevicePairedEvent[] = [];
  f.devices.onPaired(e => { announced.push(e); });
  const row = await signedInWith(f, code);
  expect([row.role, await f.listed(), f.stored(), announced, f.devices.activePairing()?.code]).toEqual(["watch", [], [], [], code]);
  expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [] });
});

test("a waiting device makes two calls and nothing else, on the session that paired and on the one that signed in", async () => {
  const seen = routed();
  const { row } = await tabRow({ dispatch: seen.dispatch });
  const refused: [HttpRequest["method"], string][] = [
    ["GET", "/api/health"], ["GET", "/api/session"], ["GET", "/api/machines"], ["GET", "/api/devices"], ["POST", "/api/pane/input"],
    ["GET", "/api/account/introduction"], ["GET", "/api/relay"], ["GET", "/api/nothing"], ["GET", "/"],
    ["POST", "/api/account/status"], ["HEAD", "/api/account/status"], ["GET", "/api/account/link"], ["GET", "/api/account/statuses"],
    ["POST", "/api/account/records"], ["POST", "/api/account/enroll"], ["POST", "/api/devices/pair/start"], ["DELETE", `/api/devices/${"0".repeat(16)}`],
  ];
  for (const session of [row.session, row.pairing]) {
    for (const [method, target] of refused) {
      const answer = await ask(session, target, method === "POST" || method === "DELETE" ? { method, body: { pane_id: "1", text: "echo typed" } } : { method });
      expect([method, target, answer.status]).toEqual([method, target, 403]);
      if (method !== "HEAD") expect([method, target, answer.body.error?.code]).toEqual([method, target, "link_required"]);
    }
    const socket = session.mux.openWs({ target: "/ws", headers: [], protocols: [] });
    await session.flush();
    expect(socket.rejection?.response?.status).toBe(403);
    expect(JSON.parse(await new Response(socket.rejection?.body).text())).toMatchObject({ error: { code: "link_required" } });
    const status = await ask(session, "/api/account/status?fresh=1");
    expect([status.status, status.body]).toEqual([200, waitingStatus(row.id)]);
  }
  expect(seen.reached).toEqual(["GET /api/account/status", "GET /api/account/status"]);
});

test("the id of a waiting device signs in with the key it paired with, and with no other", async () => {
  const [f, key] = [await pc(), await phone()];
  const made = await pairOk(f, await f.tabCode(), key);
  expect([await signIn(f, made.id, await phone()), await signsIn(f, made.id, key)]).toEqual([{ error: "auth_failed" }, "watch"]);
});

test("the link of a waiting device is taken only from a session that signed in with its key: the session that paired is refused, and the device waits on", async () => {
  const { f, row } = await tabRow();
  expectRefused(await link(row.pairing, row.id, row.key), 403, "link_not_owner");
  expect([(await f.status()).account, (await vouchAndLink(f, row)).status]).toEqual([null, 200]);
  expect(await f.status()).toMatchObject({ account: "acct_1", members: 1 });
});

test(`a waiting device that has not linked after ${PAIRING_LINK_MS / 1000} seconds is gone: no session, no row, and its key signs in no more`, async () => {
  const { f, code, row } = await tabRow();
  f.clock.advance(PAIRING_LINK_MS - 1);
  expect((await ask(row.session, "/api/account/status")).status).toBe(200);
  f.clock.advance(1);
  expect([await ended(row.session), await ended(row.pairing), await signIn(f, row.id, row.key)]).toEqual(["auth_revoked", "auth_revoked", { error: "auth_failed" }]);
  expect([f.stored(), await f.listed(), existsSync(join(f.stateDir, "account-tombstones.json"))]).toEqual([[], [], false]);
  const next = await pair(f, code, await phone());
  expect("error" in next ? next.error : next.role).toBe("watch");
});

test("a waiting device whose time is over is gone at its next call, also where the timer that drops it has not run", async () => {
  const { f, row } = await tabRow();
  f.clock.tasks.clear();
  f.clock.advance(PAIRING_LINK_MS);
  expectRefused(await ask(row.session, "/api/account/status"), 403, "link_required");
  expect([await ended(row.session), await signIn(f, row.id, row.key)]).toEqual(["auth_revoked", { error: "auth_failed" }]);
});

test("a waiting device whose connection dropped signs in again a second before its time is over, and its link joins", async () => {
  const [f, key] = [await pc(), await phone()];
  const made = await pairOk(f, await f.tabCode(), key);
  made.link.stop();
  await bounded(made.link.closed);
  f.clock.advance(PAIRING_LINK_MS - 1_000);
  const session = await signIn(f, made.id, key);
  if ("error" in session) throw new Error(`The sign-in was refused: ${session.error}`);
  expect((await vouchAndLink(f, { id: made.id, key, session: session.link })).status).toBe(200);
  f.clock.advance(2_000);
  expect((await ask(session.link, "/api/account/status")).body).toMatchObject({ account: "acct_1", members: 1, unlinked: [] });
});

test("a link still being checked when a waiting device's time runs out is answered link_required and writes nothing; then its session ends", async () => {
  const { f, row } = await tabRow();
  const check = holdRecordCheck();
  const answer = link(row.session, row.id, row.key);
  await bounded(check.reached);
  f.clock.advance(PAIRING_LINK_MS);
  check.release();
  expectRefused(await answer, 403, "link_required");
  expect([await ended(row.session), f.stored(), barrier(f), (await f.status()).account]).toEqual(["auth_revoked", [], null, null]);
});

test(`a request a waiting device never finishes does not keep its session: ${LEAVING_MS / 1000} seconds after the device is gone, the session ends`, async () => {
  const sessions = new TestClock();
  const { f, row } = await tabRow({ clock: sessions });
  row.session.mux.openHttp({ target: "/api/account/link", method: "POST", headers: [["content-type", "application/json"], ["x-herdr-machine", "1"]], body: "stream" });
  await row.session.flush();
  f.clock.advance(PAIRING_LINK_MS);
  await expect(row.session.open("/api/account/status").response).rejects.toMatchObject({ code: "refused" });
  sessions.advance(LEAVING_MS - 1);
  await expect(row.session.open("/api/account/status").response).rejects.toMatchObject({ code: "refused" });
  sessions.advance(1);
  expect(await ended(row.session)).toBe("auth_revoked");
});

test("the link of a waiting device makes it a member, announced once; the code ends, and the devices that still waited under it go", async () => {
  const f = await pc();
  const code = await f.tabCode();
  const announced: DevicePairedEvent[] = [];
  f.devices.onPaired(e => { announced.push(e); });
  const [other, row] = [await signedInWith(f, code), await signedInWith(f, code)];
  expect((await vouchAndLink(f, row)).status).toBe(200);
  expect(announced.map(e => e.device_id)).toEqual([row.id]);
  expect(f.stored()).toEqual([expect.objectContaining({ id: row.id, role: "drive", account: "acct_1", relay_public_key: row.key.spki })]);
  expect([await ended(other.session), f.devices.activePairing(), await pair(f, code, await phone())]).toEqual(["auth_revoked", null, { error: "auth_failed" }]);
});

test(`the code takes ${PAIRING_USES} pairings and no more; it ends as the last device that waited under it goes`, async () => {
  const { f, code, row: first } = await tabRow();
  for (let paired = 1; paired < PAIRING_USES; paired++) await signedInWith(f, code);
  expect([await pair(f, code, await phone()), f.devices.activePairing()?.code, (await ask(first.session, "/api/account/status")).status])
    .toEqual([{ error: "auth_failed" }, code, 200]);
  f.clock.advance(PAIRING_LINK_MS);
  expect(f.devices.activePairing()).toBeNull();
});

test("a waiting device sends five links; the sixth turns it away, whatever it holds", async () => {
  const { f, row } = await tabRow();
  for (let sent = 0; sent < 5; sent++) expect((await sendLink(row.session, { not: "a record" })).body.error?.code).toBe("record_invalid");
  expectRefused(await link(row.session, row.id, row.key), 403, "link_required");
  expect([await ended(row.session), (await f.status()).account]).toEqual(["auth_revoked", null]);
});

test("ending the code takes the devices that wait under it", async () => {
  const { f, code, row } = await tabRow();
  const cancelled = await f.local("/api/devices/pair/cancel", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { code } });
  expect([cancelled.status, cancelled.body.cancelled, await ended(row.session), await ended(row.pairing), await signIn(f, row.id, row.key)])
    .toEqual([200, true, "auth_revoked", "auth_revoked", { error: "auth_failed" }]);
});

test("a waiting device is told none of this PC's direct carriers; a device that drives is", async () => {
  const f = await pc();
  const carriers = ["ws://192.168.0.10:7319"], options = { directCarriers: () => carriers };
  const [drives, waits] = [await phone(), await phone()];
  const driver = await pairOk(f, await f.startedCode(), drives);
  const driving = await signIn(f, driver.id, drives, options, [DIRECT_CARRIER]);
  expect("error" in driving ? driving.error : driving.direct).toEqual(carriers);
  const waiter = await pairOk(f, await f.tabCode(), waits);
  const session = await signIn(f, waiter.id, waits, options, [DIRECT_CARRIER]);
  expect("error" in session ? session.error : [session.role, session.direct]).toEqual(["watch", undefined]);
});

test("a device whose key this PC removed earlier joins again through the code; a link that would move a waiting device to a removed key is refused", async () => {
  const f = await pc();
  const [back, gone] = [await phone(), await phone()];
  for (const key of [back, gone]) expect((await remove(f, (await pairOk(f, await f.startedCode(), key)).id)).status).toBe(204);
  expect([...(await f.status()).blocked ?? []].sort()).toEqual([back.spki, gone.spki].sort());
  const code = await f.tabCode();
  const mover = await signedInWith(f, code);
  await vouchFor(f, "acct_1", gone);
  await vouchFor(f, "acct_1", back);
  expectRefused(await link(mover.session, mover.id, mover.key, "acct_1", gone), 409, "tombstoned");
  expect((await ask(mover.session, "/api/account/status")).status).toBe(200);
  const row = await signedInWith(f, code, back);
  untilNextRead(f);
  expect((await link(row.session, row.id, back)).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: "acct_1", members: 1, blocked: [gone.spki] });
});

test.each([
  ["a device", remove, 204],
  ["every device", removeAll, 200],
] as [string, (f: Pc, id: string) => Promise<Answer>, number][])(
  "removing %s on the PC takes the device that waits to link with a removed key, at once: its link is not answered, and the key stays removed",
  async (_what, removal, answered) => {
    const [f, key] = [await pc(), await phone()];
    const first = await pairOk(f, await f.startedCode(), key);
    const waits = await signedInWith(f, await f.tabCode(), key);
    expect((await removal(f, first.id)).status).toBe(answered);
    const res = await link(waits.session, waits.id, key).then(a => a.status, () => ended(waits.session));
    expect([res, await ended(waits.pairing), await signsIn(f, waits.id, key), f.stored()]).toEqual(["auth_revoked", "auth_revoked", "auth_failed", []]);
    expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [], blocked: [key.spki] });
  },
);

test("a removal whose device list cannot be written still takes the device that waits with that key", async () => {
  const [f, key] = [await pc(), await phone()];
  const first = await pairOk(f, await f.startedCode(), key);
  const waits = await signedInWith(f, await f.tabCode(), key);
  expect((await withUnwritableDevices(() => remove(f, first.id))).status).toBe(500);
  expect([await signsIn(f, waits.id, key), (await f.status()).blocked]).toEqual(["auth_failed", [key.spki]]);
});

test("an account's removal of a key takes the device that waits with it", async () => {
  const { f, row } = await tabRow();
  expect(f.devices.removeAccountKey(row.key.spki, "acct_1", { id: newRecordId(), issuedAt: new Date().toISOString() })).toBe(true);
  expect([await signsIn(f, row.id, row.key), await ended(row.session)]).toEqual(["auth_failed", "auth_revoked"]);
});

test("a key an account removed stays out when its device pairs with the relay tab's code: its link is refused tombstoned, nothing is written, and the removal stands", async () => {
  const f = await pc();
  const member = await signedInWith(f, await f.startedCode());
  expect((await link(member.session, member.id, member.key)).status).toBe(200);
  const key = await phone();
  await pairOk(f, await f.startedCode(), key);
  const removal = await signAccountRecord({ v: 1, kind: "remove", account: "acct_1", key: key.spki, issued_at: new Date().toISOString(), id: newRecordId(), signer: member.key.spki }, member.key.keys.privateKey);
  expect((await ask(member.session, "/api/account/records", { method: "POST", body: { records: [removal] } })).body.results).toEqual([{ id: removal.id, outcome: "applied" }]);
  expect(tombstones(f)).toEqual([expect.objectContaining({ key: key.spki, record_id: removal.id })]);
  expect((await remove(f, member.id)).status).toBe(204);
  const row = await signedInWith(f, await f.tabCode(), key);
  const before = [f.stored(), barrier(f)];
  expect(before).toEqual([[], { by: member.id, confirmed: true }]);
  expectRefused(await vouchAndLink(f, row), 409, "tombstoned");
  expect([f.devices.linkAccountKey(row.id, key.spki, key.spki, "acct_1"), f.stored(), barrier(f)]).toEqual([null, ...before]);
  expect(tombstones(f)).toContainEqual(expect.objectContaining({ key: key.spki, record_id: removal.id }));
  expect(await f.status()).toMatchObject({ account: null, members: 0, blocked: expect.arrayContaining([key.spki]) });
  expect((await ask(row.session, "/api/account/status")).status).toBe(200);
});

test("an offer asked for without the header never carries the relay tab's code: it starts a code of its own, which ends that one, and its device drives at once and is listed", async () => {
  const f = await pc();
  let started = 0;
  f.devices.onPairingStarted(() => { started += 1; });
  const tab = await f.tabCode();
  const waits = await signedInWith(f, tab);
  expect([started, f.devices.activePairing()?.code]).toEqual([1, tab]);
  const code = await f.offerCode();
  expect([started, f.devices.activePairing()?.code, await ended(waits.session), await f.offerCode(), started]).toEqual([2, code, "auth_revoked", code, 2]);
  const device = await pairOk(f, code);
  expect([device.role, (await f.listed()).map(l => [l.id, l.role]), f.stored().map(s => s.id)]).toEqual(["drive", [[device.id, "drive"]], [device.id]]);
});

test("a waiting device whose link is refused, or whose time runs out, leaves no enrollment barrier; the owner's device then joins, and its enrollment ends the wait", async () => {
  const { f, code, row } = await tabRow();
  expectRefused(await sendLink(row.session, { ...await linkRecord(row.id, "acct_1", row.key), account: "acct_9" }), 400, "signature_invalid");
  expect([barrier(f), (await f.status()).enrolling]).toEqual([null, false]);
  f.clock.advance(PAIRING_LINK_MS);
  expect([await ended(row.session), barrier(f)]).toEqual(["auth_revoked", null]);
  const owner = await signedInWith(f, code);
  expect([(await vouchAndLink(f, owner)).status, barrier(f)]).toEqual([200, { by: owner.id, confirmed: true }]);
  const add = await signAccountRecord({ v: 1, kind: "add", account: "acct_1", key: (await phone()).spki, label: "Laptop", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: owner.key.spki }, owner.key.keys.privateKey);
  expect((await ask(owner.session, "/api/account/enroll", { method: "POST", body: { account: "acct_1", records: [add], last: true } })).body.results).toEqual([{ id: add.id, outcome: "applied" }]);
  expect([barrier(f), await f.status()]).toEqual([null, expect.objectContaining({ account: "acct_1", members: 2, enrolling: false })]);
});

test("the barrier of a waiting device's link is on disk before its row, and is taken back when the row cannot be written: the device waits on, and the same link then joins", async () => {
  const { f, row } = await tabRow();
  await vouchFor(f, "acct_1", row.key);
  const record = await linkRecord(row.id, "acct_1", row.key);
  let atRowWrite: unknown;
  expectRefused(await withUnwritableDevices(() => sendLink(row.session, record), () => { atRowWrite = barrier(f); }), 500, "internal_error");
  expect([atRowWrite, barrier(f), f.stored()]).toEqual([{ by: row.id }, null, []]);
  untilNextRead(f);
  expect((await sendLink(row.session, record)).status).toBe(200);
  expect([barrier(f), await f.status()]).toEqual([{ by: row.id, confirmed: true }, expect.objectContaining({ account: "acct_1", members: 1, enrolling: true })]);
});

test("a waiting device's link whose row cannot be written leaves the barrier of another link that is on its way", async () => {
  const f = await pc();
  const [paired, waits] = [await signedInWith(f, await f.startedCode()), await signedInWith(f, await f.tabCode())];
  await vouchFor(f, "acct_1", paired.key);
  await vouchFor(f, "acct_1", waits.key);
  const check = holdRecordCheck();
  const first = link(paired.session, paired.id, paired.key);
  await bounded(check.reached);
  expect(barrier(f)).toEqual({ by: paired.id });
  expectRefused(await withUnwritableDevices(() => link(waits.session, waits.id, waits.key)), 500, "internal_error");
  expect(barrier(f)).toEqual({ by: paired.id });
  const asked = nextAsk(f);
  check.release();
  await asked;
  untilNextRead(f);
  expect([(await first).status, barrier(f)]).toEqual([200, { by: paired.id, confirmed: true }]);
});
