import { afterEach, expect, spyOn, test } from "bun:test";
import { decodeOffer } from "../../shared/relay-offer.ts";
import { CODE_TTL_MS, PAIRING_LINK_MS, PAIRING_USES } from "../devices.ts";
import { handleRelayRequest } from "../relay/routes.ts";
import { TestClock } from "../relay/test-helpers.ts";
import { ask, ended, linkRecord, memberRow, pair, pairingPc, phone, sendLink, setUpFor, signedInWith, signIn, vouchFor, type Answer, type Pc } from "./pairing.test-helpers.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });

async function pc(options: Parameters<typeof pairingPc>[0] = {}) {
  const made = await pairingPc(options);
  pcs.push(made);
  const clock = new TestClock();
  made.devices.useClock(clock);
  return Object.assign(made, { clock });
}

const forAccount = (f: Pc, account: string, path = "/api/relay/offer") =>
  f.local(path, { method: "POST", headers: { "x-herdr-update": "1", "x-ovis-expect-account": account } });
function codeOf(answer: Answer): string {
  const code = typeof answer.body.url === "string" ? decodeOffer(answer.body.url)?.code : undefined;
  if (answer.status !== 200 || code === undefined) throw new Error(`The offer gave no code: ${answer.status} ${JSON.stringify(answer.body)}`);
  return code;
}
const idOf = (answer: Answer) => (answer.body.pairing as { id: string }).id;
async function acctOffer(f: Pc, account = "acct_owner") {
  const offer = await forAccount(f, account);
  return { offer, code: codeOf(offer), id: idOf(offer) };
}
const state = async (f: Pc, id: unknown) => (await f.local("/api/relay/offer/keep", { method: "POST", headers: { "x-herdr-update": "1" }, body: { id } })).body;
const expectEnded = async (f: Pc, id: string, why: string, extra: Record<string, unknown> = {}) =>
  expect(await state(f, id)).toMatchObject({ state: "ended", ended: { why }, ...extra });
const expectRefused = (a: Answer, status: number, code: string) => expect([a.status, a.body.error?.code]).toEqual([status, code]);
async function withWallClock<T>(ms: number, fn: (wall: ReturnType<typeof spyOn>) => Promise<T>): Promise<T> {
  const wall = spyOn(Date, "now").mockReturnValue(ms);
  try { return await fn(wall); } finally { wall.mockRestore(); }
}
async function vouchAndLink(f: Pc, dev: Awaited<ReturnType<typeof signedInWith>>, account = "acct_owner") {
  await vouchFor(f, account, dev.key);
  return sendLink(dev.session, await linkRecord(dev.id, account, dev.key));
}

test("a code made for an account: its answer repeats the account and names it; a device that links into another account goes and the code stays, and one of that account joins with it", async () => {
  const f = await pc();
  const { offer, code, id } = await acctOffer(f);
  expect([offer.status, offer.body.expect_account]).toEqual([200, "acct_owner"]);
  expect(id).toMatch(/^[0-9a-f]{32}$/);
  expect(await state(f, id)).toEqual({ state: "live", id, expect_account: "acct_owner", expires_at: offer.body.expires_at, waiting: [], turned_away: [], service_retry_ms: 0 });

  const other = await signedInWith(f, code);
  expect([other.role, await f.listed(), (await ask(other.session, "/api/devices")).body.error?.code]).toEqual(["watch", [], "link_required"]);
  const refused = await sendLink(other.session, await linkRecord(other.id, "acct_other", other.key));
  expectRefused(refused, 409, "account_mismatch");
  expect(JSON.stringify(refused.body)).not.toContain("acct_owner");
  expect([await ended(other.session), await ended(other.pairing), await signIn(f, other.id, other.key), f.stored(), f.devices.activePairing()?.code])
    .toEqual(["auth_revoked", "auth_revoked", { error: "auth_failed" }, [], code]);
  expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [] });
  expect(await state(f, id)).toMatchObject({ state: "live" });

  const owner = await signedInWith(f, code);
  expect((await vouchAndLink(f, owner)).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: "acct_owner", members: 1 });
  expect(f.stored().map(d => [d.id, d.account])).toEqual([[owner.id, "acct_owner"]]);
  await expectEnded(f, id, "joined", { id, expect_account: "acct_owner", joined: { device_id: owner.id } });
});

test("a code made for an account takes its devices into that account alone, whatever account was named for the PC", async () => {
  const f = await pc();
  await setUpFor(f, "acct_named");
  const { code } = await acctOffer(f);
  const named = await signedInWith(f, code);
  expectRefused(await sendLink(named.session, await linkRecord(named.id, "acct_named", named.key)), 409, "account_mismatch");
  expect(await f.status()).toMatchObject({ account: null, members: 0 });
  expect((await vouchAndLink(f, await signedInWith(f, code))).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: "acct_owner", members: 1 });
});

test("its devices wait as the relay tab's do: one that has not linked in time goes, and the code ends once its five pairings are spent", async () => {
  const f = await pc();
  const { code, id } = await acctOffer(f);
  const late = await signedInWith(f, code);
  f.clock.advance(PAIRING_LINK_MS);
  expect([await ended(late.session), await ended(late.pairing)]).toEqual(["auth_revoked", "auth_revoked"]);
  expect(await state(f, id)).toMatchObject({ state: "live" });
  for (let use = 1; use < PAIRING_USES; use++) expect("error" in await pair(f, code, await phone())).toBe(false);
  f.clock.advance(PAIRING_LINK_MS);
  const endedState = await state(f, id);
  expect(endedState).toMatchObject({ state: "ended", ended: { why: "overused" } });
  expect(["joined" in endedState, f.devices.activePairing(), await f.listed()]).toEqual([false, null, []]);
});

test.each(["nothing", "a read of the code", "a pairing that came too late"] as const)(
  `a device that paired before its code ran out still links in its own ${PAIRING_LINK_MS / 1000} seconds, with %s in between`,
  async (between) => {
    const f = await pc();
    const { offer, code, id } = await acctOffer(f);
    const owner = await signedInWith(f, code);
    await withWallClock(Date.parse(String(offer.body.expires_at)) + 1, async () => {
      if (between === "a read of the code") expect(await state(f, id)).toMatchObject({ state: "live" });
      if (between === "a pairing that came too late") expect(await pair(f, code, await phone())).toMatchObject({ error: "auth_failed" });
      await vouchFor(f, "acct_owner", owner.key);
      f.clock.advance(PAIRING_LINK_MS - 1);
      expect((await sendLink(owner.session, await linkRecord(owner.id, "acct_owner", owner.key))).status).toBe(200);
      expect(await f.status()).toMatchObject({ account: "acct_owner", members: 1 });
      await expectEnded(f, id, "joined", { joined: { device_id: owner.id } });
    });
  },
);

test.each([
  ["a code kept past its ten minutes for a device that paired with it in time pairs no new device when the wall clock is set back", true],
  ["a code that the wall clock once put past its ten minutes pairs no new device when that clock is set back, while the device that paired in time still links", false],
] as const)("%s", async (_title, advanceMonotonic) => {
  const f = await pc();
  const { offer, code } = await acctOffer(f);
  const expires = Date.parse(String(offer.body.expires_at));
  if (advanceMonotonic) f.clock.advance(CODE_TTL_MS - 1000);
  const owner = await signedInWith(f, code);
  if (advanceMonotonic) f.clock.advance(2000);
  await withWallClock(expires + 1, async (wall) => {
    expect(await pair(f, code, await phone())).toMatchObject({ error: "auth_failed" });
    wall.mockReturnValue(expires - 60_000);
    expect(await pair(f, code, await phone())).toMatchObject({ error: "auth_failed" });
    expect((await vouchAndLink(f, owner)).status).toBe(200);
    expect(await f.status()).toMatchObject({ account: "acct_owner", members: 1 });
  });
});

test("a code whose ten minutes are over ends expired once the last device that paired with it in time has had its seconds", async () => {
  const f = await pc();
  const { offer, code, id } = await acctOffer(f);
  const late = await signedInWith(f, code);
  await withWallClock(Date.parse(String(offer.body.expires_at)) + 1, async () => {
    expect(await state(f, id)).toMatchObject({ state: "live" });
    f.clock.advance(PAIRING_LINK_MS);
    expect([await ended(late.session), await ended(late.pairing)]).toEqual(["auth_revoked", "auth_revoked"]);
    const after = await state(f, id);
    expect(after).toMatchObject({ state: "ended", ended: { why: "expired" } });
    expect(["joined" in after, f.devices.activePairing()]).toEqual([false, null]);
  });
});

test("a PC in an account makes no code for an account, on the offer and on the typed code, and the code pending stays", async () => {
  const f = await pc({ rows: [(await memberRow("acct_1")).row] });
  const pending = f.devices.startPairing().code;
  for (const path of ["/api/relay/offer", "/api/relay/code"]) expectRefused(await forAccount(f, "acct_1", path), 409, "in_account");
  expect(f.devices.activePairing()?.code).toBe(pending);
  expectRefused(await f.local("/api/relay/code", { method: "POST", headers: { "x-herdr-update": "1" } }), 409, "code_unavailable");
});

test("a header that names no account is refused, and the code pending stays", async () => {
  const f = await pc();
  const pending = f.devices.startPairing().code;
  for (const path of ["/api/relay/offer", "/api/relay/code"]) {
    for (const account of ["not an id", "acct/1", "a".repeat(65)]) expectRefused(await forAccount(f, account, path), 400, "invalid_account");
  }
  expect(f.devices.activePairing()?.code).toBe(pending);
});

test("an offer for the same account gets the same code; one for another account, an offer without the header and the relay tab's offer each start their own", async () => {
  const f = await pc();
  await setUpFor(f, "acct_named");
  const [first, again] = [await acctOffer(f), await acctOffer(f)];
  expect([again.code, again.id]).toEqual([first.code, first.id]);
  const another = await acctOffer(f, "acct_other");
  expect([another.code !== first.code, another.id !== first.id]).toEqual([true, true]);
  await expectEnded(f, first.id, "replaced", { expect_account: "acct_owner" });

  const plain = await f.local("/api/relay/offer", { method: "POST", headers: { "x-herdr-update": "1" } });
  expect([Object.keys(plain.body).sort(), codeOf(plain) !== another.code]).toEqual([["expires_at", "pairing", "url"], true]);
  await expectEnded(f, another.id, "replaced");

  const owner = await acctOffer(f);
  const tab = await f.tabCode();
  expect(tab).not.toBe(owner.code);
  await expectEnded(f, owner.id, "replaced");
  expect((await acctOffer(f)).code).not.toBe(tab);
});

test("an offer that names a code another code replaced since starts none: the code pending and the device that waits under it stay", async () => {
  const f = await pc();
  const mine = f.devices.startAccountPairing("acct_owner").pairing.id;
  const theirs = f.devices.startAccountPairing("acct_owner");
  const waiting = await signedInWith(f, theirs.code);
  for (const headers of [{ "x-ovis-expect-account": "acct_owner", "x-ovis-pairing": mine }, { "x-ovis-pairing": mine }] as Record<string, string>[]) {
    expectRefused(await f.local("/api/relay/offer", { method: "POST", headers: { "x-herdr-update": "1", ...headers } }), 409, "pairing_gone");
  }
  expect([f.devices.activePairing()?.code, (await ask(waiting.session, "/api/devices")).body.error?.code]).toEqual([theirs.code, "link_required"]);
  expect(await state(f, theirs.pairing.id)).toMatchObject({ state: "live" });
  expect((await vouchAndLink(f, waiting)).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: "acct_owner", members: 1 });
});

test("a device that loses drive access while its read of a code is on its way reads nothing", async () => {
  const f = await pc();
  const paired = (label: string) => { const m = f.devices.pair(f.devices.startPairing().code, label, "drive")!; f.devices.match(m.token); return m.device.id; };
  const [laptop, tablet, phoneId] = [paired("Laptop"), paired("Tablet"), paired("Phone")];
  const id = f.devices.pairingForAccount("acct_owner").pairing.id, base = `http://127.0.0.1:${f.app.port}`;
  const read = (caller: string) => {
    let finish = () => {};
    const body = new ReadableStream<Uint8Array>({ start(c) { finish = () => { c.enqueue(new TextEncoder().encode(JSON.stringify({ id }))); c.close(); }; } });
    const answer = handleRelayRequest(new Request(`${base}/api/relay/offer/keep`, { method: "POST", headers: { origin: base, "x-herdr-update": "1", "content-type": "application/json" }, body }),
      "/api/relay/offer/keep", f.app.context, caller);
    return { finish, answer: answer.then(async r => [r.status, await r.json()]) };
  };
  const [kept, revoked, demoted] = [read(phoneId), read(laptop), read(tablet)];
  f.devices.revoke(laptop);
  f.devices.update(tablet, { role: "watch" });
  for (const call of [kept, revoked, demoted]) call.finish();
  expect(await kept.answer).toEqual([200, expect.objectContaining({ state: "live", id })]);
  expect(await revoked.answer).toEqual([401, { error: { code: "unauthorized", message: "this device is no longer paired" } }]);
  expect(await demoted.answer).toEqual([403, { error: { code: "read_only", message: "this device can only watch" } }]);
});

test("the read of a code by its id: unknown ids, a body with none, and a code that was cancelled, revoked, guessed or ran out of time", async () => {
  const f = await pc();
  expect(await state(f, "0".repeat(32))).toEqual({ state: "unknown" });
  expectRefused(await f.local("/api/relay/offer/keep", { method: "POST", headers: { "x-herdr-update": "1" }, body: {} }), 400, "invalid_body");

  const cancelled = await acctOffer(f);
  await f.local("/api/devices/pair/cancel", { method: "POST", headers: { "x-herdr-machine": "1" }, body: {} });
  await expectEnded(f, cancelled.id, "cancelled");

  const laptop = f.devices.pair(f.devices.startPairing().code, "Laptop", "drive")!;
  f.devices.match(laptop.token);
  const held = f.devices.pairingForAccount("acct_owner", laptop.device.id);
  f.devices.revoke(laptop.device.id);
  await expectEnded(f, held.pairing.id, "revoked");

  const revoked = await acctOffer(f);
  expect((await f.local("/api/devices/revoke-all", { method: "POST", headers: { "x-herdr-machine": "1" } })).status).toBe(200);
  await expectEnded(f, revoked.id, "revoked");

  const guessed = await acctOffer(f);
  const wrong = guessed.code === "000000" ? "000001" : "000000";
  for (let tries = 0; tries < 5; tries++) expect(await pair(f, wrong, await phone())).toMatchObject({ error: "auth_failed" });
  await expectEnded(f, guessed.id, "guessed");

  const expired = await acctOffer(f);
  await withWallClock(Date.parse(String(expired.offer.body.expires_at)) + 1, () => expectEnded(f, expired.id, "expired"));
  expect(f.devices.activePairing()).toBeNull();
});
