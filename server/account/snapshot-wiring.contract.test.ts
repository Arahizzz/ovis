import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BlockReceipt } from "../../shared/account-devices-api.ts";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType } from "../../shared/relay-mux.ts";
import { bounded, deferred, relayAccountFixture, relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { HandedLifts } from "./handed-lift.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { AccountMailbox } from "./mailbox.ts";
import { ask, phone } from "./pairing.test-helpers.ts";
import { applyAccountRecords } from "./records.ts";
import { SafetyLog } from "./safety-log.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

async function server(accountOpensAll: boolean) {
  const service = new FakeAccountService();
  service.opensAll = true;
  const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, { accountOpensAll, accountService: { url: "https://account.test", fetch: service.fetch } });
  closes.push(() => fixture.close());
  const { services } = fixture.app.context;
  const serverId = await registerSnapshotPc(service, fixture);
  const identity = services.relay.currentIdentity()!;
  const token = service.issueToken(ACCOUNT);
  service.registerDevice(ACCOUNT, (await phone()).spki, "Laptop");
  const commit = async () => expect(await services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  return { service, services, member, identity, serverId, token, fixture, commit };
}
type Member = Awaited<ReturnType<typeof server>>["member"];
const signAdd = (m: Member, key: string, opts: { label?: string; role?: "drive" | "watch"; at?: string } = {}) =>
  signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key, signer: m.publicKey, label: opts.label ?? "Tablet", role: opts.role ?? "drive", issued_at: opts.at ?? "2026-11-01T00:00:00.000Z", id: newRecordId() }, m.keys.privateKey);
const signBlock = (m: Member, target: string, opts: { account?: string; signerNo?: number; targetNo?: number; at?: string } = {}) =>
  signSafetyRecord({ v: 1, kind: "block", account: opts.account ?? ACCOUNT, target, target_no: opts.targetNo ?? 2, signer: m.publicKey, signer_no: opts.signerNo ?? 1, signed_at: opts.at ?? "2026-11-01T00:00:00.000Z", nonce: newRecordId() }, m.keys.privateKey);
const postService = (service: FakeAccountService, token: string, path: string, body: unknown) =>
  service.fetch(new Request(`https://account.test${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));

describe("S2-24 the server wires the whole read only under the release flag (G1, P24)", () => {
  test("flag off: a null mailbox challenge reports the native property-read error", async () => {
    const { services, identity } = await server(false);
    const mailbox = new AccountMailbox({ devices: services.devices, identity: () => identity, service: "https://account.test", fetch: async () => Response.json(null) });
    const challenge = JSON.parse("null") as Record<string, unknown>;
    let expected: string;
    try { void challenge.challenge_id; throw new Error("expected a null challenge"); }
    catch (error) { if (!(error instanceof TypeError)) throw error; expected = error.message; }
    expect([await mailbox.pull(), mailbox.error]).toEqual([0, expected]);
  });

  test("H1/T38/T42: a recent member's signed add promotes without shedding the hold on restart", async () => {
    const { services, service, member, serverId, fixture, commit } = await server(true);
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    closes.push(() => clock.mockRestore());
    await commit();
    const notice = services.devices.openNotices().find((e) => e.label === "Laptop");
    if (!notice?.key || !notice.row) throw new Error("Missing laptop admission");
    const record = await signAdd(member, notice.key, { label: "Laptop", role: "watch", at: new Date(now).toISOString() });
    expect((await applyAccountRecords(services.devices, [record], serverId, now))[0]).toMatchObject({ outcome: "applied" });
    expect([services.devices.hasKey(notice.key), services.devices.sessionRow(notice.row)]).toEqual([true, null]);
    fixture.app.stop();
    now += 20_000;
    const restarted = relayFixture(false, { stateDir: fixture.stateDir, accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch } });
    closes.unshift(() => restarted.app.stop());
    const after = restarted.app.context.services;
    expect(after.devices.sessionRow(notice.row)).toBeNull();
    expect(await after.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    now += 9_999;
    expect(after.devices.sessionRow(notice.row)).toBeNull();
    now += 1;
    expect(after.devices.sessionRow(notice.row)).toMatchObject({ role: "watch", key: notice.key });
  });

  test("P17/T34: older paired and list rows can replay the published admission", async () => {
    const { services, service, member, commit } = await server(true);
    const { devices } = services;
    await commit();
    const laptop = devices.openNotices().find((e) => e.label === "Laptop")!;
    const { spki: key } = await phone(), published: string[] = [];
    devices.onNotice((e) => { if (e.key === key) published.push(e.id); });
    service.registerDevice(ACCOUNT, key, "Tablet");
    await commit();
    const tablet = devices.openNotices().find((e) => e.key === key)!;
    expect({ published, paired: devices.noticeReplay(member.id)?.notices.some((n) => n.id === tablet.id), listed: devices.noticeReplay(laptop.row!)?.notices.some((n) => n.id === tablet.id) })
      .toEqual({ published: [tablet.id], paired: true, listed: true });
  });

  test("a row is never told of its own key's admission: another row of the same key is that same device", async () => {
    const { services, member, commit } = await server(true);
    await commit();
    const laptop = services.devices.openNotices().find((e) => e.label === "Laptop")!;
    expect([services.devices.noticeFor(member.id, laptop) !== null, services.devices.noticeFor(member.id, { ...laptop, key: member.publicKey })]).toEqual([true, null]);
  });

  test("G1: with OVIS_ACCOUNT_OPENS_ALL on, the PC's mailbox reads and commits the account's snapshot", async () => {
    const { service, services, commit } = await server(true);
    expect(services.devices.account()).toBe(ACCOUNT);
    await commit();
    expect(service.requests.some((r) => r.includes("/v1/pc/snapshot"))).toBe(true);
  });

  test("T15, P6: a mailed signed add waits across failed reads and settle until the whole read commits", async () => {
    const { services, service, serverId, token, member, commit } = await server(true);
    const { spki: key } = await phone();
    service.registerDevice(ACCOUNT, key, "Tablet");
    expect((await postService(service, token, "/v1/records", { server_ids: [serverId], record: await signAdd(member, key) })).ok).toBe(true);
    service.opensAll = false;
    await services.accountMailbox.pull();
    await services.accountMailbox.settle();
    expect(services.devices.hasKey(key)).toBe(false);
    service.opensAll = true;
    await commit();
    expect(services.devices.hasKey(key)).toBe(true);
  });

  test.each(["mailed while locked", "handed before a read", "enrollment before a read"] as const)(
    "T15, P6, P14, P23: %s add is decided only by the whole read",
    async (delivery) => {
      const { services, service, serverId, token, member, fixture, commit } = await server(true);
      const { spki: key } = await phone(), record = await signAdd(member, key);
      if (delivery === "mailed while locked") {
        const log = services.safetyLog!, lock = log.appendLock({ account: ACCOUNT });
        expect([lock.outcome, (await postService(service, token, "/v1/records", { server_ids: [serverId], record })).ok]).toEqual(["applied", true]);
        await services.accountMailbox.pull();
        expect([services.devices.hasKey(key), log.appendUnlock(lock.id, { account: ACCOUNT }).outcome]).toEqual([false, "applied"]);
      } else {
        service.opensAll = false;
        const link = await relayConnection(fixture, { serverId });
        await link.auth(member);
        const route = delivery === "enrollment before a read" ? "/api/account/enroll" : "/api/account/records";
        expect((await ask(link, route, { method: "POST", body: { account: ACCOUNT, records: [record] } })).status).toBe(200);
        await services.accountMailbox.settle();
        expect(await services.accountMailbox.readSnapshot()).not.toMatchObject({ committed: true });
        expect(services.devices.hasKey(key)).toBe(false);
        service.opensAll = true;
      }
      await commit();
      expect(services.devices.hasKey(key)).toBe(delivery !== "mailed while locked");
    },
  );

  test("T60: the mailbox acknowledges a block only after the PC has its numbered receipt", async () => {
    const { services, service, identity, member, fixture } = await server(true);
    const target = await relayDevice(fixture), record = await signBlock(member, target.publicKey), acknowledged: unknown[] = [];
    const mailbox = new AccountMailbox({
      devices: services.devices, identity: () => identity, service: "https://account.test",
      fetch: async (request) => {
        if (new URL(request.url).pathname !== "/v1/pc/mailbox") return service.fetch(request);
        const { ack } = await request.json();
        if (ack === 2) acknowledged.push(services.safetyLog?.receipt(record.id));
        return Response.json({ records: ack === null ? [{ seq: 1, record: { kind: "block" } }, { seq: 2, record }] : [] });
      },
    });
    await mailbox.pull();
    expect([acknowledged, services.devices.has(target.id)]).toEqual([[{ outcome: "applied", id: record.id, n: 1 }], false]);
  });

  test("T52, P14: a handed lift requests a read but a snapshot without it keeps the freeze", async () => {
    const { services, service, serverId, member, token, fixture, commit } = await server(true);
    const target = await relayDevice(fixture), signerNo = service.registerDevice(ACCOUNT, member.publicKey, "Signer"), targetNo = service.registerDevice(ACCOUNT, target.publicKey, "Target");
    const at = "2026-11-01T00:00:00.000Z";
    const block = await signBlock(member, target.publicKey, { signerNo, targetNo, at });
    const lift = await signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, target: block.id, signer: member.publicKey, signer_no: signerNo, signed_at: at }, member.keys.privateKey);
    expect((await services.devices.applyBlock(block, "handed")).outcome).toBe("applied");
    const link = await relayConnection(fixture, { serverId });
    await link.auth(member);
    const snaps = () => service.requests.filter((p) => p.includes("/v1/pc/snapshot")).length;
    const before = snaps();
    service.opensAll = false;
    const answer = await ask(link, "/api/account/records", { method: "POST", body: { records: [lift] } });
    await services.accountMailbox.settle();
    const waiting = () => new HandedLifts(fixture.stateDir).pending();
    expect([snaps(), answer.body.results, waiting()]).toEqual([before + 1, [{ id: lift.id, outcome: "refused", code: "read_pending" }], [lift]]);
    service.opensAll = true;
    await commit();
    expect([waiting(), services.safetyLog?.state().blocks.map(({ record }) => record.id)]).toEqual([[lift], [block.id]]);
    for (const record of [block, lift]) expect((await postService(service, token, "/v1/safety-records", { record })).ok).toBe(true);
    expect(await services.accountMailbox.readSnapshot()).toMatchObject({ committed: true, liftsRefused: 0 });
    expect([waiting(), SafetyLog.open(fixture.stateDir).receipt(lift.id)]).toEqual([[], expect.objectContaining({ outcome: "applied" })]);
  });

  test.each([
    ["a proved signer's refusal carries its PC receipts", "proved"],
    ["a proved signer's refusal excludes blocks signed under an earlier account binding", "earlier"],
    ["an unproved signer's refusal carries no receipts", "unproved"],
    ["a refusal without negotiation carries no receipts", "legacy"],
    ["an unknown key's refusal carries no receipts", "unknown"],
    ["an ordered key's refusal carries no receipts when its log is empty", "empty"],
  ] as const)("T60: %s", async (_name, scenario) => {
    const { services, service, member, serverId, fixture, commit } = await server(true);
    if (scenario === "earlier") {
      const prior = await signBlock(member, (await phone()).spki, { account: "acct_previous", at: "2026-10-01T00:00:00.000Z" });
      expect([
        services.safetyLog?.append({ record: prior, got: "handed", asof: { signer_no: 1, target_no: 2, after: 0, joined: 0, signer_removed: false } }).outcome,
        services.safetyLog?.appendLift(prior.id, { account: prior.account }, { cause: "screen" }).outcome,
      ]).toEqual(["applied", "applied"]);
    }
    service.registerDevice(ACCOUNT, member.publicKey, "Signer");
    await commit();
    const stranger = await phone(), plain = { code: "auth_failed", message: "auth_failed" };
    let expected: typeof plain & { readonly receipts?: readonly BlockReceipt[] } = plain;
    if (scenario !== "empty") {
      const receipt = await services.devices.applyBlock(await signBlock(member, (await relayDevice(fixture)).publicKey), "handed");
      expect(receipt.outcome).toBe("applied");
      if (scenario === "proved" || scenario === "earlier") expected = { ...plain, receipts: [receipt] };
    }
    expect(services.devices.revoke(member.id)).toBe(true);
    const publicKey = scenario === "unknown" ? stranger.spki : member.publicKey;
    const keys = scenario === "unknown" || scenario === "unproved" ? stranger.keys : member.keys;
    const link = await relayConnection(fixture, { serverId }), reply = deferred<unknown>();
    link.onFrame = (frame) => { if (frame.type === FrameType.SESSION_ERROR) reply.resolve(frame.payload); };
    const before = service.requests.length;
    void link.auth({ publicKey, keys, id: accountDeviceId(serverId, publicKey) }, scenario === "legacy" ? [] : [ACCOUNT_OPENS_ALL_FEATURE]).catch(() => {});
    expect([await bounded(reply.promise), service.requests.slice(before).filter((r) => r === "POST /v1/pc/snapshot")]).toEqual([expected, ["POST /v1/pc/snapshot"]]);
  });

  test("P24: with the flag off the PC never asks for a snapshot", async () => {
    const { service, services } = await server(false);
    expect(await services.accountMailbox.readSnapshot()).toBeNull();
    await services.accountMailbox.pull();
    expect(service.requests.some((r) => r.includes("/v1/pc/snapshot"))).toBe(false);
  });
});
