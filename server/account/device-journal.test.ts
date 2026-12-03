import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeviceNotice, NoticeReplay } from "../../shared/account-devices-api.ts";
import { parseSnapshotPage } from "../../shared/account-snapshot.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DEVICE_COOKIE } from "../auth.ts";
import { DeviceStore, readDeviceRegistry } from "../devices.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { DeviceJournal, JOURNAL_FILE, JOURNAL_MAX, OPEN_NOTICES_MAX } from "./device-journal.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const [ROW_A, ROW_B, ROW_C] = ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"];
const BAD_THROW = { toString() { throw new Error("no message"); } };
const dirs = tempTracker("ovis-device-journal-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); dirs.cleanup(); });

const stateDir = () => dirs.make();
const key = async () => (await phone()).spki;
const openJournal = () => { const dir = stateDir(); return { dir, journal: DeviceJournal.open(dir) }; };

function store(dir: string, journal?: DeviceJournal): DeviceStore {
  const safety = SafetyLog.open(dir);
  journal ??= DeviceJournal.open(dir, () => safety.ensureFile());
  return new DeviceStore(dir, null, null, { safety, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, safety), journal });
}
const admit = (journal: DeviceJournal, row: string, no: number) =>
  journal.append({ kind: "admit", how: "list", key: null, no, row, label: `Phone ${row}`, by: null, account: "acct_1" });
const appendDrops = (journal: DeviceJournal, count: number, row: string, no: number, label: string) => {
  for (let i = 0; i < count; i++) journal.append({ kind: "drop", how: "list", key: null, no, row, label, by: null, account: "acct_1" });
};
const blockJournal = (dir: string) => { const file = join(dir, JOURNAL_FILE); rmSync(file); mkdirSync(file); };

async function frames(port: number, cookie: string, count: number): Promise<{ list: { type: string; [field: string]: unknown }[]; socket: WebSocket }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } } as unknown as string[]);
  const list: { type: string; [field: string]: unknown }[] = [];
  await new Promise<void>((resolve, reject) => {
    socket.onmessage = event => { list.push(JSON.parse(String(event.data))); if (list.length >= count) resolve(); };
    socket.onerror = () => reject(new Error("socket failed"));
  });
  return { list, socket };
}

describe("the device journal (P10, P15)", () => {
  test.each([
    ["recognized claims", { provider: "google", two_step: "set" }, "google", "set"],
    ["missing claims", {}, null, "unknown"],
    ["unrecognized claims", { provider: "garbage", two_step: "garbage" }, null, "unknown"],
    ["unknown two-step without a provider", { two_step: "unknown" }, null, "unknown"],
  ] as const)("T34: replay projects %s from a list admission", async (_scenario, claims, method, two_step) => {
    const { dir, journal } = openJournal();
    const evidence = RemovalEvidence.open(dir, SafetyLog.open(dir));
    const devKey = await key();
    const page = parseSnapshotPage({
      v: 1, snapshot: "a".repeat(32), account: "acct_1", server_id: "b".repeat(32), version: 1, methods_version: 0, page: 0, last: true,
      devices: [{ key: devKey, no: 2, label: "Phone", eligible: true, ...claims }], removed: [], blocks: [], lifts: [], freezes: [],
    });
    journal.recordAccountRow({ ...page.devices[0]!, kind: "admit", row: ROW_A, account: page.account }, evidence);
    journal.openListedRows([ROW_A]);
    const replay = DeviceJournal.open(dir).replay(ROW_B, () => true);
    expect(replay.notices).toMatchObject([{ kind: "admit", how: "list", key: devKey, method, two_step }]);
    expect(replay.notices[0]).not.toHaveProperty("provider");
  });

  test("T34: replay carries no sign-in claim for a non-list pairing", async () => {
    const dir = stateDir();
    const devices = store(dir);
    const paired = devices.pairRelay(devices.startPairing().code, "Phone", await key())!;
    expect(DeviceJournal.open(dir).replay(ROW_B, () => true).notices)
      .toMatchObject([{ kind: "admit", row: paired.device.id, method: null, two_step: null }]);
  });

  test("T57, #5035: reconnect replays unseen notices before other events, and a code pairing with no account is told once", async () => {
    const f = relayFixture(false, { accountOpensAll: true, token: "a-token-long-enough-to-be-a-real-one" });
    fixtures.push(f);
    const devices = f.app.context.services.devices;
    const older = devices.pair(devices.startPairing().code, "Laptop", "drive")!;
    devices.match(older.token);
    const newer = devices.pairRelay(devices.startPairing().code, "Phone", await key())!;
    const cookie = `${DEVICE_COOKIE}=${older.token}`;

    const first = await frames(f.app.port, cookie, 2);
    expect(first.list.map(frame => frame.type)).toEqual(["features", "device-notice-replay"]);
    const replay = first.list[1]!["replay"] as NoticeReplay;
    const notice = replay.notices.find(n => n.row === newer.device.id && n.kind === "admit") as DeviceNotice;
    expect(notice).toMatchObject({ open: false, label: "Phone" });
    expect(replay.notices.some(n => n.row === older.device.id)).toBe(false);

    const pong = new Promise<void>(resolve => { first.socket.onmessage = e => { if ((JSON.parse(String(e.data)) as { type: string }).type === "pong") resolve(); }; });
    first.socket.send(JSON.stringify({ type: "notice-seen", seq: notice.seq }));
    first.socket.send(JSON.stringify({ type: "ping", id: 1 }));
    await pong;
    first.socket.close();
    expect(devices.openNotices()).toEqual([]);
    const again = await frames(f.app.port, cookie, 2);
    expect((again.list[1]!["replay"] as NoticeReplay).notices).toEqual([]);
    again.socket.close();
  });

  test("#5035: a journal that kept an admission with no account open closes it once, and a row that saw it is told", () => {
    const { dir, journal } = openJournal();
    const listed = admit(journal, ROW_A, 5);
    const coded = journal.append({ kind: "admit", how: "code", key: null, no: 6, row: ROW_B, label: "iPhone", by: null, account: null });
    const file = join(dir, JOURNAL_FILE);
    const old = JSON.parse(readFileSync(file, "utf8")) as { open: unknown[] };
    writeFileSync(file, JSON.stringify({ ...old, open: [...old.open, coded] }));
    const stuck = DeviceJournal.open(dir);
    stuck.ack(ROW_C, coded.seq);
    stuck.closeUnanswerable();
    const reopened = DeviceJournal.open(dir);
    expect(reopened.openNotices().map(e => e.id)).toEqual([listed.id]);
    const replayed = reopened.replay(ROW_C, () => true).notices.filter(n => n.id === coded.id);
    expect(replayed).toEqual([expect.objectContaining({ open: false })]);
    reopened.ack(ROW_C, replayed[0]!.seq);
    expect(reopened.replay(ROW_C, () => true).notices.filter(n => n.id === coded.id)).toEqual([]);
  });

  test("T57: a departed row's undecided admission survives trimming and stays actionable", () => {
    const { dir, journal } = openJournal();
    const kept = admit(journal, ROW_A, 5);
    appendDrops(journal, 1_050, ROW_B, 6, "Other");
    const reopened = DeviceJournal.open(dir);
    expect(reopened.entries().length).toBeLessThanOrEqual(1_000);
    expect([reopened.entries().some(e => e.id === kept.id), reopened.openNotices().map(e => e.id)]).toEqual([false, [kept.id]]);
    const replay = reopened.replay(ROW_C, () => true);
    expect(replay.cut).toBeGreaterThan(0);
    expect(replay.notices.find(n => n.id === kept.id)).toMatchObject({ open: true, row: ROW_A });
    reopened.ack(ROW_C, reopened.entries().at(-1)!.seq);
    expect(DeviceJournal.open(dir).openNotices()).toHaveLength(1);
    reopened.decide(kept.id);
    expect(DeviceJournal.open(dir).openNotices()).toHaveLength(0);
  }, 30_000);

  test("S2P-10, T57: reconnect replays a decision made after the device acknowledged the open admission", () => {
    const { dir, journal } = openJournal();
    const admission = admit(journal, ROW_A, 5), tells = () => true;
    expect(journal.replay(ROW_B, tells).notices).toMatchObject([{ id: admission.id, open: true }]);
    journal.ack(ROW_B, admission.seq);
    expect(journal.decide(admission.id)).toBe(true);
    const reopened = DeviceJournal.open(dir);
    const replayed = reopened.replay(ROW_B, tells).notices;
    expect(replayed).toMatchObject([{ id: admission.id, kind: "admit", open: false }]);
    const [close] = replayed;
    expect(close!.seq).toBeGreaterThan(admission.seq);
    expect(reopened.replay(ROW_C, tells).notices).toEqual([close!]);
    reopened.ack(ROW_B, close!.seq);
    expect(reopened.replay(ROW_B, tells).notices).toEqual([]);
  });

  test("dori LOW 2: a second decision on a strict journal preserves the first write failure", () => {
    const { dir, journal } = openJournal();
    const admission = admit(journal, ROW_A, 5);
    blockJournal(dir);
    expect(() => journal.decide(admission.id)).toThrow();
    const original = journal.strict!;
    expect(original).not.toBeNull();
    expect(() => journal.decide(admission.id)).toThrow(original);
    expect([journal.strict, journal.openNotices()]).toEqual([original, [admission]]);
  });

  test("S2P-10: owner reconciliation records a close for the orphan but keeps an owned admission open", () => {
    const { dir, journal } = openJournal();
    const [lost, kept] = [admit(journal, ROW_A, 5), admit(journal, ROW_B, 6)];
    journal.ack(ROW_C, kept.seq);
    journal.settleList(e => e.id === kept.id);
    const reopened = DeviceJournal.open(dir);
    expect(reopened.openNotices().map(e => e.id)).toEqual([kept.id]);
    expect(reopened.replay(ROW_C, () => true)).toMatchObject({ cut: 0, notices: [{ id: kept.id, open: true }, { id: lost.id, open: false }] });
  });

  test("G14: failed journal write admits nobody and a throwing listener skips nobody else", async () => {
    const dir = stateDir(), devices = store(dir), heard: string[] = [];
    devices.onPaired(() => { throw new Error("a listener that fails"); });
    devices.onPaired(e => { heard.push(e.device_id); });
    const first = devices.pairRelay(devices.startPairing().code, "Phone", await key())!;
    expect([heard, DeviceJournal.open(dir).entries().map(e => [e.kind, e.row])]).toEqual([[first.device.id], [["admit", first.device.id]]]);
    blockJournal(dir);
    const second = await key();
    expect(() => devices.pairRelay(devices.startPairing().code, "Tablet", second)).toThrow();
    const registry = readDeviceRegistry(join(dir, "devices.json"));
    expect([registry.kind === "ok" && registry.devices.some(r => r.relay_public_key === second), heard.length]).toEqual([false, 1]);
  });

  test.each([
    ["G14: with the flag on, a listener that throws a value with no message skips nobody either", "paired"],
    ["P10: a notice listener that throws a value with no message skips no other listener", "notice"],
  ] as const)("%s", async (_title, which) => {
    const devices = store(stateDir()), heard: unknown[] = [];
    if (which === "paired") {
      devices.onPaired(() => { throw BAD_THROW; });
      devices.onPaired(e => { heard.push(e.device_id); });
    } else {
      devices.onNotice(() => { throw BAD_THROW; });
      devices.onNotice(e => { heard.push(e.seq); });
    }
    const paired = devices.pairRelay(devices.startPairing().code, "Phone", await key())!;
    expect(which === "paired" ? heard : heard.length).toEqual(which === "paired" ? [paired.device.id] : 1);
  });

  test("with the flag off, a pairing listener that throws fails the pairing, as on main", async () => {
    const devices = new DeviceStore(stateDir());
    devices.onPaired(() => { throw new Error("a listener that fails"); });
    const k = await key();
    expect(() => devices.pairRelay(devices.startPairing().code, "Phone", k)).toThrow("a listener that fails");
  });

  test("S19: a journal whose entries, open notices or seen values are malformed is strict, never read", () => {
    for (const bad of [
      { v: 1, next_seq: 2, entries: [null], seen: {}, open: [], trimmed: 0 },
      { v: 1, next_seq: 2, entries: [], seen: {}, open: [{ seq: "x" }], trimmed: 0 },
      { v: 1, next_seq: 2, entries: [], seen: { row: "one" }, open: [], trimmed: 0 },
      { v: 1, next_seq: 1, entries: [{ seq: 5, id: "a", at: "2026-10-01T00:00:00.000Z", kind: "admit", how: "code", key: null, no: null, row: "r", label: "", by: null, account: null }], seen: {}, open: [], trimmed: 0 },
    ]) {
      const dir = stateDir();
      writeFileSync(join(dir, JOURNAL_FILE), JSON.stringify(bad), { mode: 0o600 });
      expect(DeviceJournal.open(dir).strict).not.toBeNull();
    }
  });

  test("G15: unanswered notice cap stops new list admissions without trimming open notices", () => {
    const { dir, journal } = openJournal();
    for (let i = 0; i < OPEN_NOTICES_MAX - 1; i++) admit(journal, i.toString(16).padStart(16, "0"), i + 1);
    expect(journal.admitsFromList()).toBe(true);
    admit(journal, "ffffffffffffffff", 999);
    expect(journal.admitsFromList()).toBe(false);
    const path = join(dir, JOURNAL_FILE);
    const doc = JSON.parse(readFileSync(path, "utf8")) as { next_seq: number; entries: unknown[] };
    for (let i = doc.entries.length; i < JOURNAL_MAX; i++) {
      doc.entries.push({ kind: "drop", how: "list", key: null, no: 1, row: "eeeeeeeeeeeeeeee", label: "x", by: null, account: "acct_1", seq: doc.next_seq++, id: `drop${i}`, at: new Date(0).toISOString() });
    }
    writeFileSync(path, JSON.stringify(doc));
    const full = DeviceJournal.open(dir);
    full.append({ kind: "drop", how: "list", key: null, no: 1, row: "eeeeeeeeeeeeeeee", label: "x", by: null, account: "acct_1" });
    const reopened = DeviceJournal.open(dir);
    expect([reopened.entries().length, reopened.openNotices().length]).toEqual([JOURNAL_MAX, OPEN_NOTICES_MAX]);
    reopened.decide(reopened.openNotices()[0]!.id);
    expect(reopened.admitsFromList()).toBe(true);
  });
});
