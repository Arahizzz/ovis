import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { handleDeviceRequest, type DeviceStore } from "../devices.ts";
import { handleRequest } from "../dispatch.ts";
import { caughtUp, relayConnection, relayFixture } from "../relay/test-helpers.ts";
import { memberSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone, type Phone } from "./pairing.test-helpers.ts";
import { applyAccountRecords } from "./records.ts";

const ACCOUNT = "acct_1";
const SERVER_ID = "0123456789abcdef0123456789abcdef";
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });

function pc(token = "") {
  const f = relayFixture(false, { accountOpensAll: true, token });
  fixtures.push(f);
  return { f, devices: f.app.context.services.devices };
}
function snapshotPc() {
  const { fixture: f, firstRead } = memberSnapshotPc();
  fixtures.push(f);
  return { f, devices: f.app.context.services.devices, firstRead };
}
async function member(devices: DeviceStore): Promise<Phone & { id: string }> {
  const k = await phone(), id = devices.pairRelay(devices.startPairing().code, "Phone", k.spki)!.device.id;
  devices.linkAccountKey(id, k.spki, k.spki, ACCOUNT);
  return { ...k, id };
}
const signRemove = (key: string, by: Phone) =>
  signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key, issued_at: new Date().toISOString(), id: newRecordId(), signer: by.spki }, by.keys.privateKey);
const applyRemove = async (devices: DeviceStore, key: string, by: Phone) =>
  (await applyAccountRecords(devices, [await signRemove(key, by)], SERVER_ID))[0]!;

async function remote(f: ReturnType<typeof relayFixture>, caller: Phone & { id: string }) {
  const link = await relayConnection(f);
  caughtUp(f);
  await link.auth({ keys: caller.keys, publicKey: caller.spki, id: caller.id });
  return async (method: "GET" | "POST" | "DELETE", target: string) => {
    const res = await link.open(target, { method, headers: [["content-type", "application/json"], ["x-herdr-machine", "1"]] }).response;
    const text = await res.text();
    return { status: res.status, body: (text === "" ? {} : JSON.parse(text)) as { error?: { code: string; message: string }; devices?: { id: string; remote_revoke?: string }[]; revoke_all?: string } };
  };
}

const local = (f: ReturnType<typeof relayFixture>) => async (method: string, target: string) => {
  const base = `http://127.0.0.1:${f.app.port}`;
  return { status: (await fetch(base + target, { method, headers: { origin: base, "x-herdr-machine": "1" } })).status };
};

describe("remote Revokes reach the caller itself and the rows that joined after it (rule B)", () => {
  test("T19: remote self or all-newer targets pass, but older or incomparable duplicates refuse the whole Revoke", async () => {
    const { f, devices } = pc();
    const [older, caller, newer, self] = [await member(devices), await member(devices), await member(devices), await member(devices)];
    const ask = await remote(f, caller), listed = (await ask("GET", "/api/devices")).body;
    expect(Object.fromEntries(listed.devices!.map(r => [r.id, r.remote_revoke]))).toMatchObject({ [older.id]: "older", [caller.id]: "allowed", [newer.id]: "allowed" });
    expect(listed.revoke_all).toBe("local_only");
    const refused = await ask("DELETE", `/api/devices/${older.id}`);
    expect([refused.status, refused.body.error, devices.has(older.id)])
      .toEqual([403, { code: "older_device", message: "removing an older device is done from that PC or from an older device" }, true]);
    expect([(await ask("DELETE", `/api/devices/${newer.id}`)).status, devices.has(newer.id)]).toEqual([204, false]);
    await (await remote(f, self))("DELETE", `/api/devices/${self.id}`).catch(() => undefined);
    expect(devices.has(self.id)).toBe(false);

    const shared = await phone(), first = devices.pairRelay(devices.startPairing().code, "Old", shared.spki)!.device.id;
    const middle = await member(devices), second = devices.pairRelayApproved("New", shared.spki, { path: "account", addedBy: middle.id })!.device.id;
    expect([(await (await remote(f, middle))("DELETE", `/api/devices/${second}`)).status, devices.has(first), devices.has(second)]).toEqual([403, true, true]);
  });

  test("T20: relay Revoke all is refused, but PC-local loopback Revoke all is allowed", async () => {
    const { f, devices } = pc(), [oldest] = [await member(devices), await member(devices)];
    const refused = await (await remote(f, oldest))("POST", "/api/devices/revoke-all");
    expect([refused.status, refused.body.error, devices.list(null).length]).toEqual([403, { code: "local_required", message: "Revoke all is done at that PC" }, 2]);
    expect([(await local(f)("POST", "/api/devices/revoke-all")).status, devices.list(null).length]).toEqual([200, 0]);
  });

  test.each([
    ["Tailscale owner", "Revoke", "", "DELETE", 204],
    ["Tailscale owner", "Revoke all", "", "POST", 200],
    ["access-token owner", "Revoke", "test-revoke-token", "DELETE", 204],
    ["access-token owner", "Revoke all", "test-revoke-token", "POST", 200],
  ] as const)("S11-2, T20: %s can use PC-level %s only while unlocked", async (_login, action, token, method, status) => {
    const owner = "owner@example.com", { f, devices } = pc(token), screen = await phone();
    const { codeId } = devices.redeemCode(devices.startPairing().code, "code", screen.spki) as { codeId: string };
    const target = devices.admitConfirmed({ codeId, key: screen.spki, label: "Screen", source: "screen" })!;
    const log = f.app.context.services.safetyLog!, other = await member(devices);
    const path = action === "Revoke all" ? "/api/devices/revoke-all" : `/api/devices/${target.id}`;
    const req = (headers: Record<string, string> = {}, verb: string = method, route = path) =>
      new Request(`http://127.0.0.1${route}`, { method: verb, headers: { host: "127.0.0.1", origin: "http://127.0.0.1", "x-herdr-machine": "1", ...headers } });
    const ctx = {
      ...f.app.context, requestIP: () => ({ address: "127.0.0.1" }), timeout: () => {},
      services: { ...f.app.context.services, identityOf: async () => ({ owner, soleLogin: null, dnsName: null, tailnetIp: null, tagged: false }) },
    };
    const tailscale = { "tailscale-user-login": owner, "x-forwarded-for": "100.64.0.1" };
    const creds: Record<string, string> = token === "" ? tailscale : { authorization: `Bearer ${token}` };
    const ask = () => handleRequest(req(creds), ctx);

    for (const via of ["open", "portal"] as const) expect((await handleDeviceRequest(req(), path, devices, { level: "full", via, role: "drive" }, null)).status).toBe(403);
    if (token === "") expect((await handleRequest(req({ ...tailscale, "tailscale-user-login": "visitor@example.com" }), ctx))?.status).toBe(403);
    const lock = log.appendLock({ account: ACCOUNT });
    expect([lock.outcome, (await ask())?.status, devices.has(target.id)]).toEqual(["applied", 403, true]);
    expect(log.appendUnlock(lock.id, { account: ACCOUNT }).outcome).toBe("applied");

    const listed = await handleRequest(req(creds, "GET", "/api/devices"), ctx);
    expect([(await ask())?.status, devices.has(target.id), devices.has(other.id)]).toEqual([status, false, action === "Revoke"]);
    const body = await listed?.json();
    expect(body).not.toHaveProperty("revoke_all");
    expect(body?.devices).toContainEqual(expect.objectContaining({ id: target.id }));
    expect(body?.devices.find((r: { id: string }) => r.id === target.id)).not.toHaveProperty("remote_revoke");
  });

  test.each([
    ["R1/T19: self-Revoke does not extend to an older twin", (older: string, later: string) => [later, later] as const],
    ["R1/T19: self-Revoke does not silently remove a newer twin either", (older: string) => [older, older] as const],
    ["S11-3, R1: a caller cannot revoke a newer twin of its own key", (older: string, later: string) => [older, later] as const],
  ] as const)("%s", async (title, pick) => {
    const { devices, firstRead } = snapshotPc(), older = await member(devices), other = title.startsWith("S11-3") ? await member(devices) : null;
    await firstRead();
    if (other) expect([devices.remoteRevoke(older.id, older.id), devices.remoteRevoke(older.id, other.id)]).toEqual(["allowed", "allowed"]);
    const later = devices.pairRelayApproved("Later", older.spki, { path: "account", addedBy: older.id })!;
    expect(devices.remoteRevoke(...pick(older.id, later.device.id))).toBe("unorderable");
  });

  test("T19: a watch caller sees read_only for every row it cannot Revoke", async () => {
    const { f, devices } = pc(), [watch, newer] = [await member(devices), await member(devices)];
    devices.update(watch.id, { role: "watch" });
    const ask = await remote(f, watch), list = await ask("GET", "/api/devices");
    expect(list.status).toBe(200);
    expect(await ask("DELETE", `/api/devices/${newer.id}`)).toMatchObject({ status: 403, body: { error: { code: "read_only" } } });
    expect(list.body.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: watch.id, remote_revoke: "read_only" }),
      expect.objectContaining({ id: newer.id, remote_revoke: "read_only" }),
    ]));
  });

  test("P21/T36: a member cannot sign a remove when the target has no known admission age", async () => {
    const { devices } = pc();
    expect(devices.removeAuthority((await member(devices)).spki, (await phone()).spki, ACCOUNT)).toBe(false);
  });

  test.each(["a newer key", "its own key"])("T36: a mailbox-held member cannot sign a remove for %s", async targetKind => {
    const { f, devices, firstRead } = snapshotPc(), signer = await member(devices);
    const target = targetKind === "its own key" ? signer : await member(devices);
    await firstRead();
    f.app.context.services.accountHolds.hold([signer.spki]);
    const gates = f.app.context.services.accountMailbox.gates();
    expect(gates.held(signer.spki)).toBe(true);
    const record = await signRemove(target.spki, signer);
    using write = spyOn(devices, "removeAccountKey").mockReturnValue(false);
    expect(await applyAccountRecords(devices, [record], SERVER_ID, Date.now(), gates)).toEqual([{ id: record.id, outcome: "refused", code: "removal_pending" }]);
    expect(write).not.toHaveBeenCalled();
  });

  test("T36: signed leave or an older member's authorized remove can commit, with all duplicates checked", async () => {
    const { devices, firstRead } = snapshotPc(), [older, target, leaving] = [await member(devices), await member(devices), await member(devices)];
    await firstRead();
    expect(await applyRemove(devices, older.spki, leaving)).toMatchObject({ outcome: "refused", code: "older_device" });
    expect(devices.has(older.id)).toBe(true);
    expect([(await applyRemove(devices, target.spki, older)).outcome, devices.has(target.id)]).toEqual(["applied", false]);
    expect([(await applyRemove(devices, leaving.spki, leaving)).outcome, devices.has(leaving.id)]).toEqual(["applied", false]);
    const shared = await member(devices), signer = await member(devices);
    devices.pairRelayApproved("Late", shared.spki, { path: "account", addedBy: signer.id });
    expect(await applyRemove(devices, shared.spki, signer)).toMatchObject({ outcome: "refused", code: "older_device" });
    expect(devices.has(shared.id)).toBe(true);
  });

  test("T37: account-joined row Revoke of a newer row grants no signed remove authority", async () => {
    const { f, devices, firstRead } = snapshotPc(), [first, caller] = [await member(devices), await member(devices)];
    await firstRead();
    const added = devices.pairRelayApproved("Added", (await phone()).spki, { path: "account", addedBy: first.id })!.device.id;
    expect((await (await remote(f, caller))("DELETE", `/api/devices/${added}`)).status).toBe(204);
    expect(await applyRemove(devices, first.spki, caller)).toMatchObject({ outcome: "refused", code: "older_device" });
    expect(devices.has(first.id)).toBe(true);
  });

  test("T20: a valid non-local reset request reaches the reset authorization check", async () => {
    const token = "test-reset-drive-token", { f, devices } = pc(token), origin = `http://127.0.0.1:${f.app.port}`;
    await member(devices);
    const refused = await fetch(`${origin}/api/relay/reset-identity`, { method: "POST", headers: { origin, "x-herdr-update": "1", authorization: `Bearer ${token}` } });
    expect([refused.status, await refused.json(), devices.list(null).length])
      .toEqual([403, { error: { code: "local_required", message: "Resetting the relay identity is done at that PC" } }, 1]);
  });
});
