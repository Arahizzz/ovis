import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ask, ended, linkRecord, memberRow, pairingPc, sendLink, setUpFor, signedInWith, signIn, vouchFor, type Answer, type Pc } from "./pairing.test-helpers.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });

async function pc(options: Parameters<typeof pairingPc>[0] = {}): Promise<Pc> {
  const made = await pairingPc({ ...options, server: { accountOpensAll: false, ...options.server } });
  pcs.push(made);
  return made;
}
const expectRefused = (a: Answer, status: number, code: string) => expect([a.status, a.body.error?.code]).toEqual([status, code]);
async function vouchAndLink(f: Pc, dev: Awaited<ReturnType<typeof signedInWith>>, account: string) {
  await vouchFor(f, account, dev.key);
  expect((await sendLink(dev.session, await linkRecord(dev.id, account, dev.key))).status).toBe(200);
  expect(await f.status()).toMatchObject({ account, members: 1 });
}

test("on a PC set up for an account, a waiting device whose link names another account is refused and goes at once; the code stays, and a device of that account joins with it", async () => {
  const f = await pc();
  await setUpFor(f, "acct_owner");
  const code = await f.tabCode();
  const other = await signedInWith(f, code);
  expect(JSON.stringify((await ask(other.session, "/api/account/status")).body)).not.toContain("acct_owner");
  const refused = await sendLink(other.session, await linkRecord(other.id, "acct_other", other.key));
  expectRefused(refused, 409, "account_mismatch");
  expect(JSON.stringify(refused.body)).not.toContain("acct_owner");
  expect([await ended(other.session), await ended(other.pairing)]).toEqual(["auth_revoked", "auth_revoked"]);
  expect(await signIn(f, other.id, other.key)).toEqual({ error: "auth_failed" });
  expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [] });
  expect([f.stored(), existsSync(join(f.stateDir, "account-enrolling.json")), f.devices.activePairing()?.code]).toEqual([[], false, code]);
  const owner = await signedInWith(f, code);
  await vouchAndLink(f, owner, "acct_owner");
  expect(f.stored().map(d => [d.id, d.account])).toEqual([[owner.id, "acct_owner"]]);
});

test("on a PC set up for an account, a paired device whose first link names another account is refused and drives on; naming the PC's account, it joins", async () => {
  const f = await pc();
  await setUpFor(f, "acct_owner");
  const device = await signedInWith(f, await f.startedCode());
  expectRefused(await sendLink(device.session, await linkRecord(device.id, "acct_other", device.key)), 409, "account_mismatch");
  expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [device.id] });
  expect((await ask(device.session, "/api/account/status")).status).toBe(200);
  expect((await sendLink(device.session, await linkRecord(device.id, "acct_owner", device.key))).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: "acct_owner", members: 1, unlinked: [] });
});

test("a PC set up for an account its owner no longer uses says what to run on it; once that has named the account in use, the device joins with the code shown then", async () => {
  const f = await pc();
  await setUpFor(f, "acct_before");
  const code = await f.tabCode();
  const first = await signedInWith(f, code);
  const refused = await sendLink(first.session, await linkRecord(first.id, "acct_now", first.key));
  expectRefused(refused, 409, "account_mismatch");
  expect(refused.body.error?.message).toContain("ovis add");
  await setUpFor(f, "acct_now");
  expect(f.devices.activePairing()).toBeNull();
  const fresh = await f.tabCode();
  expect(fresh).not.toBe(code);
  await vouchAndLink(f, await signedInWith(f, fresh, first.key), "acct_now");
});

test("on a PC that no account was named for, a device that waits to link is taken into no account: its link is refused and it goes at once, and nothing of it is written", async () => {
  const f = await pc();
  const code = f.devices.pairingForNoAccount().code;
  const waits = await signedInWith(f, code);
  expect(waits.role).toBe("watch");
  expectRefused(await sendLink(waits.session, await linkRecord(waits.id, "acct_1", waits.key)), 409, "account_mismatch");
  expect([await ended(waits.session), await ended(waits.pairing)]).toEqual(["auth_revoked", "auth_revoked"]);
  expect(await signIn(f, waits.id, waits.key)).toEqual({ error: "auth_failed" });
  expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [] });
  expect([f.stored(), existsSync(join(f.stateDir, "account-enrolling.json"))]).toEqual([[], false]);
  await setUpFor(f, "acct_1");
  await vouchAndLink(f, await signedInWith(f, code), "acct_1");
});

test("a PC that is in an account answers the relay tab's offer as in_account, with no account named for it too", async () => {
  const f = await pc({ rows: [(await memberRow("acct_1")).row] });
  expectRefused(await f.local("/api/relay/offer", { method: "POST", headers: { "x-herdr-update": "1", "x-ovis-no-account-only": "1" } }), 409, "in_account");
});

test("once a PC is in an account, that account decides its links, whatever account was named for it", async () => {
  const f = await pc({ rows: [(await memberRow("acct_1")).row] });
  await setUpFor(f, "acct_named");
  const device = await signedInWith(f, await f.startedCode());
  expect((await sendLink(device.session, await linkRecord(device.id, "acct_1", device.key))).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: "acct_1", members: 2, unlinked: [] });
  const second = await signedInWith(f, await f.startedCode());
  expectRefused(await sendLink(second.session, await linkRecord(second.id, "acct_named", second.key)), 409, "account_mismatch");
});
