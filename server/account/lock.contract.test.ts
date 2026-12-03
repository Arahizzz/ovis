/**
 * The lock where access is decided (device-row-states rows P11, S24, N1-N7, R7, T46): with a lock in this PC's log, a
 * row not approved at this PC's screen, a loopback window without screen proof and every grant that is not a row are
 * refused, while this PC's own programs keep working. A PC in no account offers no lock.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConfirm } from "../../scripts/plugin-confirm.ts";
import { newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { FrameType } from "../../shared/relay-mux.ts";
import { handleRequest } from "../dispatch.ts";
import { LockSignal, untilLockFrom } from "../lock-boundary.ts";
import { bindTestPc } from "../pc-add-policy.test-helpers.ts";
import { bounded, deferred, relayFixture } from "../relay/test-helpers.ts";
import { provingDevice } from "./key-proof.test-helpers.ts";
import { firstPairingRead, memberRow, pairingPc, signIn, type Pc } from "./pairing.test-helpers.ts";
import { PcAccountState, type ClearReason } from "./pc-binding.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });

const BRIDGE_TOKEN = "b".repeat(64);
const FWD = { "x-forwarded-for": "100.64.0.9" };
const linux = test.skipIf(process.platform !== "linux");

async function openPc(options: Parameters<typeof pairingPc>[0] = {}) {
  const made = await pairingPc({ ...options, server: { accountOpensAll: true, ...options.server } });
  pcs.push(made);
  return made;
}
const post = (pc: Pc, path: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  pc.local(path, { method: "POST", headers: { "x-herdr-machine": "1", ...headers }, body });
const healthAuth = async (pc: Pc, headers?: Record<string, string>) =>
  (await pc.local("/api/health", { headers })).body.auth as { own_window?: boolean; reason?: string } | undefined;

function ownerChannel() {
  const told: { pending: { id: string; action: { kind: string } }[] }[] = [];
  let push!: (line: string) => void;
  const input = new ReadableStream<Uint8Array>({ start(c) { push = (line) => c.enqueue(new TextEncoder().encode(line)); } });
  return {
    desktopOwner: { input, write: (line: string) => { told.push(JSON.parse(line)); } },
    push,
    approve(kind: string) {
      const open = told.at(-1)?.pending.find((e) => e.action.kind === kind);
      if (!open) throw new Error(`nothing waits for ${kind}`);
      push(`${JSON.stringify({ approve: open.id })}\n`);
    },
  };
}
async function expectLocalSnapshot(pc: Pc) {
  const snapshot = { version: "fixture", protocol: 22, agents: [], layouts: [], panes: [], tabs: [], workspaces: [] };
  const read = spyOn(pc.app.context.services.core, "clientSnapshot").mockResolvedValue(snapshot);
  try {
    const tried = await pc.local("/api/session", { headers: { authorization: `Bearer ${BRIDGE_TOKEN}` } });
    expect([tried.status, tried.body]).toEqual([200, { snapshot }]);
  } finally { read.mockRestore(); }
}
async function lockedPc() {
  const member = await memberRow("acct_1");
  const made = await openPc({ rows: [member.row], server: { bridgeToken: BRIDGE_TOKEN } });
  expect(made.app.context.services.safetyLog!.appendLock({ account: "acct_1" }).outcome).toBe("applied");
  return Object.assign(made, { member });
}
async function screenedPc(serviceBound = false) {
  const member = await memberRow("acct_1");
  const ch = ownerChannel();
  const made = await openPc({
    rows: [member.row],
    ...(serviceBound ? { prepare(dir: string) { const s = PcAccountState.open(dir); s.migrate(null, true); s.bindByService("acct_1"); } } : {}),
    server: { desktopOwner: ch.desktopOwner },
  });
  return Object.assign(made, { member, approve: ch.approve });
}
type ScreenedPc = Awaited<ReturnType<typeof screenedPc>>;
async function approveProving(made: ScreenedPc, code: string) {
  const paired = await provingDevice(made, code);
  await paired.pending;
  const admitted = deferred<string>();
  paired.link.onFrame = (frame) => { if (frame.type === FrameType.AUTH_OK) admitted.resolve(frame.payload.device_id); };
  made.approve("approve_key");
  return { id: await bounded(admitted.promise), device: paired.device };
}
async function confirmAction(made: ScreenedPc, path: string, kind: "lock" | "unlock", body: Record<string, unknown> = {}) {
  const asked = await post(made, path, body);
  expect(asked.status).toBe(202);
  const done = made.app.context.services.localConfirms!.answer(String(asked.body.confirm));
  made.approve(kind);
  expect(await bounded(done)).toBe("approved");
}

test("T46: a locked PC refuses relay sign-in from a row that could sign in before the lock", async () => {
  const member = await memberRow("acct_1");
  const made = await openPc({ rows: [member.row] });
  await firstPairingRead(made);
  expect(await signIn(made, member.row.id, member.key)).not.toHaveProperty("error");
  expect(made.app.context.services.safetyLog?.appendLock({ account: "acct_1" }).outcome).toBe("applied");
  expect(await signIn(made, member.row.id, member.key)).toEqual({ error: "auth_failed" });
});

test("N4: a locked PC refuses a loopback window that gave no screen proof", async () => {
  const tried = await (await lockedPc()).local("/api/devices");
  expect([tried.status, tried.body.error?.code]).toEqual([403, "locked"]);
});

test("N6: this PC's own programs keep working while it is locked", async () => { await expectLocalSnapshot(await lockedPc()); });

test("T46: an unlocked PC is as before", async () => { expect((await (await openPc({ prepare: bindTestPc })).local("/api/devices")).status).toBe(200); });

test("T46: a PC in no account offers no lock", async () => {
  const made = await openPc();
  const tried = await post(made, "/api/account/lock");
  expect([tried.status, tried.body.error?.code, made.app.context.services.localConfirms]).toEqual([404, "not_found", undefined]);
});

test("T47: on a locked PC, this PC's own window may read the lock and ask for an unlock, which only the screen grants", async () => {
  const made = await lockedPc();
  const read = await made.local("/api/account/lock");
  const lockId = read.body.locked as string;
  expect([read.status, (await post(made, "/api/account/unlock", { lock: lockId })).status, (await made.local("/api/account/lock")).body.locked, (await made.local("/api/devices")).body.error?.code])
    .toEqual([200, 202, lockId, "locked"]);
  expect(lockId).toMatch(/./);
});

test("T47: a forwarded window gets no such passage on a locked PC", async () => {
  expect((await (await lockedPc()).local("/api/account/lock", { headers: FWD })).status).toBeGreaterThanOrEqual(400);
});

test("P11: a lock holds whatever account it names, the PC's binding or another", async () => {
  const made = await openPc({ rows: [(await memberRow("acct_1")).row] });
  expect(made.app.context.services.safetyLog!.appendLock({ account: "acct_other" }).outcome).toBe("applied");
  expect((await made.local("/api/devices")).body.error?.code).toBe("locked");
});

test.each([
  ["S19: a log that cannot be read is stricter than locked: no window without screen proof gets in, yet it can read why", "account-log.json", true],
  ["S19/P11: an admission order that cannot be read refuses a loopback window as an unreadable log does, and the lock says strict", "account-pc.json", false],
] as const)("%s", async (_name, file, checkSnapshot) => {
  const made = await openPc({
    rows: [(await memberRow("acct_1")).row], startRelay: false, server: { bridgeToken: BRIDGE_TOKEN },
    prepare: (dir) => { writeFileSync(join(dir, file), "not json", { mode: 0o600 }); },
  });
  if (!checkSnapshot) expect(made.devices.failsClosed).toBe(true);
  const tried = await made.local("/api/devices");
  expect([tried.status, tried.body.error?.code, (await made.local("/api/account/lock")).body.strict]).toEqual([403, "strict", true]);
  if (checkSnapshot) await expectLocalSnapshot(made);
});

test("P11: a lock taken under the PC's account holds after that binding is cleared and the PC bound to another account", async () => {
  const made = await lockedPc();
  const binding = PcAccountState.open(made.stateDir);
  binding.clear("identity_reset", "pc");
  binding.bind("acct_2", made.member.key.spki);
  expect((await made.local("/api/devices")).body.error?.code).toBe("locked");
});

test("S19: while the log cannot be read, the PC's screen still confirms acts", async () => {
  const ch = ownerChannel();
  const made = await openPc({ startRelay: false, server: { desktopOwner: ch.desktopOwner }, prepare: (dir) => { writeFileSync(join(dir, "account-log.json"), "not json", { mode: 0o600 }); } });
  const confirms = made.app.context.services.localConfirms!;
  const { id } = confirms.request({ kind: "leave_account" }, { title: "Leave the account", lines: [] });
  ch.push(`${JSON.stringify({ approve: id })}\n`);
  expect(await bounded(confirms.answer(id))).toBe("approved");
});

test("N4: no browser window drives a locked PC this release, whatever cookie it brings", async () => {
  const made = await lockedPc();
  for (const cookie of ["ovis_screen=1", "ovis_token=x", `ovis_device=${"a".repeat(64)}`]) {
    expect((await made.local("/api/devices", { headers: { cookie } })).body.error?.code).toBe("locked");
  }
});

test("ordinary requests enforce the lock without looking up the lock or confirm controls", async () => {
  const f = relayFixture(false, { accountOpensAll: true });
  try {
    const lookups: string[] = [];
    const services = new Proxy(f.app.context.services, { get(target, key, receiver) {
      if (key === "lockRoutes" || key === "localConfirms" || key === "pendingRedemptions") lookups.push(key);
      return Reflect.get(target, key, receiver);
    } });
    const read = (path: string) => handleRequest(new Request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } }), { ...f.app.context, services, requestIP: () => ({ address: "127.0.0.1" }), timeout() {} });
    services.devices.bindByService("acct_bench");
    expect([(await read("/api/devices"))?.status, lookups]).toEqual([200, []]);
    expect(services.safetyLog?.appendLock({ account: "acct_bench" }).outcome).toBe("applied");
    const denied = await read("/api/devices");
    expect([denied?.status, await denied?.json(), lookups]).toEqual([403, expect.objectContaining({ error: expect.objectContaining({ code: "locked" }) }), []]);
    expect(await (await read("/api/health"))?.json()).toMatchObject({ auth: { own_window: true } });
    expect(lookups.splice(0)).toEqual(["lockRoutes"]);
    expect([(await read("/api/account/local-confirm"))?.status, lookups]).toEqual([403, ["localConfirms"]]);
  } finally { f.close(); }
});

test("N4: on a locked PC, a direct loopback window gets 403 locked on everything but reading the lock and asking for an unlock", async () => {
  const made = await lockedPc();
  for (const [path, method] of [["/api/devices", "GET"], ["/api/session", "GET"], ["/api/account/status", "GET"], ["/api/account/lock", "POST"], ["/api/relay/offer", "POST"]] as const) {
    const tried = await made.local(path, { method, headers: { "x-herdr-machine": "1", "x-herdr-update": "1" }, ...(method === "POST" ? { body: {} } : {}) });
    expect([path, tried.status, tried.body.error?.code]).toEqual([path, 403, "locked"]);
  }
  expect((await made.local("/api/account/lock")).status).toBe(200);
});

test("T46/S24: the screen's approval of a lock ends a connection already open on a grant that is not a row", async () => {
  const made = await screenedPc();
  const socket = new WebSocket(`ws://127.0.0.1:${made.app.port}/ws`);
  const opened = deferred<void>(), closed = deferred<number>();
  socket.onopen = () => opened.resolve();
  socket.onclose = (event) => closed.resolve(event.code);
  await bounded(opened.promise);
  expect((await post(made, "/api/account/lock")).status).toBe(202);
  made.approve("lock");
  await bounded(closed.promise);
  expect(made.app.context.services.safetyLog!.state().locked).toBe(true);
});

test("P11/T47: an unlock the screen approves ends the lock it names, under the account that lock was taken in, whatever the binding is now", async () => {
  const made = await screenedPc();
  const log = made.app.context.services.safetyLog!;
  const lock = log.appendLock({ account: "acct_old" });
  expect(lock.outcome).toBe("applied");
  await confirmAction(made, "/api/account/unlock", "unlock", { lock: lock.id });
  expect(log.state().locked).toBe(false);
});

test("T47/N4: on a PC with an access token, the owner's own window (loopback, the token) may read the lock and ask for an unlock, which only the screen grants", async () => {
  const made = await openPc({ rows: [(await memberRow("acct_1")).row], startRelay: false, server: { token: "owner-token" } });
  const lock = made.app.context.services.safetyLog!.appendLock({ account: "acct_1" });
  const auth = { authorization: "Bearer owner-token" };
  const read = await made.local("/api/account/lock", { headers: auth });
  expect([read.status, read.body.locked, (await post(made, "/api/account/unlock", { lock: lock.id }, auth)).status, (await made.local("/api/devices", { headers: auth })).body.error?.code])
    .toEqual([200, lock.id, 202, "locked"]);
  expect((await made.local("/api/account/lock", { headers: { ...auth, ...FWD } })).status).toBeGreaterThanOrEqual(400);
});

const clearReasons = ["unlisted", "identity_reset", "revoke_all"] as const satisfies readonly ClearReason[];

linux("a standing Not me after unlisting accepts only a screen-confirmed phone", async () => {
  const made = await screenedPc();
  await firstPairingRead(made);
  const { devices, safetyLog } = made.app.context.services;
  const target = await memberRow("acct_1");
  const block = await signSafetyRecord({ v: 1, kind: "block", account: "acct_1", signer: made.member.key.spki, signer_no: 1, target: target.key.spki, target_no: 2, signed_at: new Date().toISOString(), nonce: newRecordId() }, made.member.key.keys.privateKey);
  expect(safetyLog?.append({ record: block, got: "handed", asof: { signer_no: 1, target_no: 2, joined: 0, after: 0, signer_removed: false } }).outcome).toBe("applied");
  expect(safetyLog?.append({ got: "snapshot", record: { kind: "freeze", v: 1, id: `f:${block.id}`, account: "acct_1", target: target.key.spki, after: 1, signed_at: block.signed_at, signer: "service", signature: "" } }).outcome).toBe("applied");
  expect([devices.clearAccountBinding("unlisted", "account"), devices.pairRelay(devices.startPairing().code, "Target", target.key.spki), (await made.local("/api/account/lock")).body.bound]).toEqual([true, null, false]);
  const fresh = await approveProving(made, devices.startPairing().code);
  expect(await signIn(made, fresh.id, fresh.device)).toHaveProperty("role", "drive");
  expect(safetyLog?.inForce.blocks.map((e) => e.record.id)).toContain(block.id);
  expect(devices.pairRelay(devices.startPairing().code, "Still blocked", target.key.spki)).toBeNull();
});

linux.each(clearReasons.flatMap((reason) => (["screen", "terminal"] as const).map((channel) => [reason, channel] as const)))(
  "a standing lock remains owner-unlockable after %s via %s",
  async (reason, channel) => {
    const made = await screenedPc(reason === "unlisted");
    await firstPairingRead(made);
    const { devices, safetyLog } = made.app.context.services;
    const kept = await approveProving(made, await made.offerCode());
    expect(devices.removeKey({ target: made.member.key.spki, by: "local" })).toHaveProperty("removed");
    const phoneRoles = async () => {
      const roles = [];
      for (const [row, key] of [[kept.id, kept.device], [made.member.row.id, made.member.key]] as const) {
        const result = await signIn(made, row, key);
        roles.push("error" in result ? result.error : result.role);
        if ("link" in result) result.link.stop();
      }
      return roles;
    };
    const before = await phoneRoles();
    expect(before).toEqual(["drive", "auth_failed"]);
    await confirmAction(made, "/api/account/lock", "lock");
    const lock = safetyLog?.state().locks.at(-1)?.record.id;
    if (!lock) throw new Error("Owner approval did not establish a lock");
    if (reason === "unlisted") {
      const serverId = made.app.context.services.relay.currentIdentity()!.server_id;
      expect((await made.account.fetch(new Request(`https://account.test/v1/pcs/${serverId}`, { method: "DELETE", headers: { authorization: `Bearer ${made.account.issueToken("acct_1")}` } }))).status).toBe(204);
      await made.app.context.services.accountMailbox.readSnapshot();
      expect(PcAccountState.open(made.stateDir).clears().at(-1)).toMatchObject({ reason: "unlisted", by: "account" });
    } else expect(devices.clearAccountBinding(reason, "pc")).toBe(true);
    expect([devices.account(), safetyLog?.state().locked, (await made.local("/api/devices")).body.error?.code]).toEqual([null, true, "locked"]);
    expect([made.app.context.services.keyProofPairings, made.app.context.services.pendingRedemptions].every(Boolean)).toBe(true);

    let page = "";
    const confirmOpts = { stateDir: made.stateDir, platform: "linux" as const, uid: process.getuid?.(), env: { DISPLAY: "fixture" }, out() {} };
    const confirmExit = await runConfirm({ ...confirmOpts, open: (url) => { page = url; } });
    const [auth, lockState, off] = [await healthAuth(made), await made.local("/api/account/lock"), await post(made, "/api/account/unlock", { lock })];
    expect({ ownWindow: auth?.own_window, state: lockState.status, lock: lockState.body.locked, bound: lockState.body.bound, unlock: off.status, confirmExit })
      .toEqual({ ownWindow: true, state: 200, lock, bound: false, unlock: 202, confirmExit: 0 });
    expect((await made.local("/api/account/lock", { headers: { "x-forwarded-for": "100.64.0.7" } })).status).toBeGreaterThanOrEqual(400);
    const remote = await post(made, "/api/account/unlock", { lock }, { "x-forwarded-for": "100.64.0.7" });
    expect([remote.status, remote.body.error?.code, (await post(made, "/api/account/lock")).status !== 202, safetyLog?.state().locked]).toEqual([403, "local_required", true, true]);
    const confirmId = String(off.body.confirm);
    const done = made.app.context.services.localConfirms!.answer(confirmId);
    if (channel === "screen") made.approve("unlock");
    else {
      expect(await (await fetch(page)).text()).toContain(`/confirm/${confirmId}`);
      const form = new URL(`confirm/${confirmId}`, page);
      const detail = await fetch(form);
      expect(detail.status).toBe(200);
      const nonce = /name="nonce" value="([^"]+)"/.exec(await detail.text())?.[1];
      if (!nonce) throw new Error("The local confirmation form did not offer an answer");
      expect((await fetch(form, { method: "POST", headers: { origin: form.origin }, body: new URLSearchParams({ nonce, answer: "approve" }) })).status).toBe(200);
    }
    expect([await bounded(done), safetyLog?.state().locked, await phoneRoles(), devices.isTombstoned(made.member.key.spki)]).toEqual(["approved", false, before, true]);
    expect([(await post(made, "/api/account/lock")).status !== 202, (await healthAuth(made))?.own_window, await runConfirm({ ...confirmOpts, open() {} })]).toEqual([true, undefined, 1]);
  },
);

test("T46/S24: a connection whose upgrade was admitted before a lock's approval and opens after it ends as it opens", () => {
  const signal = new LockSignal(), lifetime = untilLockFrom(signal);
  signal.fire();
  let closed = 0;
  lifetime(() => { closed++; });
  expect(closed).toBe(1);
});

test("R10: health tells a window whether it is this PC's own (the lock routes' rule): loopback yes, the token from loopback yes, forwarded no", async () => {
  const made = await lockedPc();
  const tokened = await openPc({ rows: [(await memberRow("acct_1")).row], startRelay: false, server: { token: "owner-token" } });
  expect([(await healthAuth(made))?.own_window, (await healthAuth(made, FWD))?.own_window, (await healthAuth(tokened, { authorization: "Bearer owner-token" }))?.own_window]).toEqual([true, undefined, true]);
});

test("S36-1: a lock or unlock asked by a window that is not this PC's own is refused local_required, locked or not", async () => {
  for (const lock of [true, false]) {
    const made = await openPc({ rows: [(await memberRow("acct_1")).row] });
    const id = lock ? made.app.context.services.safetyLog!.appendLock({ account: "acct_1" }).id : null;
    for (const path of ["/api/account/lock", "/api/account/unlock"]) {
      const tried = await post(made, path, { lock: id }, FWD);
      expect({ lock, path, status: tried.status, code: tried.body.error?.code }).toEqual({ lock, path, status: 403, code: "local_required" });
    }
    expect(made.app.context.services.localConfirms!.pending()).toEqual([]);
  }
});

test("T46, t13r: a code a member started from afar ends with the screen-approved lock, and a device that brings it afterwards is refused", async () => {
  const made = await screenedPc();
  const code = made.devices.startPairing(Date.now(), { remote: true, startedBy: null, memberRequired: false }).code;
  await confirmAction(made, "/api/account/lock", "lock");
  expect([made.app.context.services.safetyLog!.state().locked, made.devices.activePairing()]).toEqual([true, null]);
  const before = made.stored().length;
  expect((await made.local("/api/devices/pair", { method: "POST", body: { code, label: "Intruder" } })).status).toBeGreaterThanOrEqual(400);
  expect(made.stored().length).toBe(before);
});

test("S36-1: through dispatch, a Tailscale login, a token from another address, the open LAN and a gated LAN all get local_required for both requests, locked or not, and nothing reaches the screen", async () => {
  for (const [via, token, gated] of [["tailscale", "", true], ["remote token", "owner-token", true], ["open LAN", "", false], ["gated LAN", "", true]] as const) {
    const f = relayFixture(false, { accountOpensAll: true, token });
    f.app.context.services.devices.bindByService("acct_lock");
    try {
      const { devices, safetyLog, localConfirms } = f.app.context.services;
      if (gated) devices.pairRelay(devices.startPairing().code, "Phone", "k".repeat(43));
      const context = {
        ...f.app.context, requestIP: () => ({ address: via === "tailscale" ? "127.0.0.1" : "192.168.1.20" }), timeout: () => {},
        services: { ...f.app.context.services, identityOf: async () => ({ owner: "owner@example.com", soleLogin: null, dnsName: null, tailnetIp: null, tagged: false }) },
      };
      const credentials: Record<string, string> = via === "tailscale" ? { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.1" } : via === "remote token" ? { authorization: "Bearer owner-token" } : {};
      for (const locked of [false, true]) {
        const lock = locked ? safetyLog!.appendLock({ account: "acct_1" }) : null;
        for (const path of ["/api/account/lock", "/api/account/unlock"]) {
          const answer = await handleRequest(new Request(`http://127.0.0.1${path}`, {
            method: "POST", headers: { host: "127.0.0.1", origin: "http://127.0.0.1", "x-herdr-machine": "1", "content-type": "application/json", ...credentials },
            body: JSON.stringify(lock === null ? {} : { lock: lock.id }),
          }), context);
          const body = await answer?.json() as { error?: { code: string } } | undefined;
          expect({ via, locked, path, status: answer?.status, code: body?.error?.code }).toEqual({ via, locked, path, status: 403, code: "local_required" });
        }
        if (lock !== null) safetyLog!.appendUnlock(lock.id, { account: "acct_1" });
      }
      expect(localConfirms?.pending() ?? []).toEqual([]);
    } finally { f.close(); }
  }
});

test("T47, N4: a window that is not this PC's own gets health 'locked' on a locked PC, not a pairing prompt", async () => {
  expect((await healthAuth(await lockedPc(), FWD))?.reason).toBe("locked");
});
