/**
 * The account's word (docs/account.md, "The account's word"): while a code made to put a PC in an account lives, a
 * link passes only when the account service holds that account's admission for the link's key at this PC.
 */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { decodeOffer } from "../../shared/relay-offer.ts";
import { PAIRING_LINK_MS } from "../devices.ts";
import { bounded, deferred, TestClock } from "../relay/test-helpers.ts";
import { VOUCH_READ_GAP_MS, VOUCH_READ_MS } from "./mailbox.ts";
import { ask, ended, linkRecord, memberRow, nextAsk, pair, pairingPc, phone, sendLink, setUpFor, signedInWith, untilNextRead, vouchFor, type Answer, type Link, type Pc, type Phone } from "./pairing.test-helpers.ts";

const OWNER = "acct_owner";
const pcs: Pc[] = [];
afterEach(async () => { setSystemTime(); for (const p of pcs.splice(0)) await p.close(); });

async function pc(options: Parameters<typeof pairingPc>[0] = {}) {
  const made = await pairingPc({ ...options, server: { accountOpensAll: false, ...options.server } });
  pcs.push(made);
  const clock = new TestClock();
  made.devices.useClock(clock);
  return Object.assign(made, { clock });
}
type WordPc = Awaited<ReturnType<typeof pc>>;
type SignedDevice = { id: string; session: Link; key: Phone };

const offer = (f: Pc, headers: Record<string, string> = {}, path = "/api/relay/offer") =>
  f.local(path, { method: "POST", headers: { "x-herdr-update": "1", ...headers } });
const forAccount = (f: Pc, account = OWNER, path = "/api/relay/offer") => offer(f, { "x-ovis-expect-account": account }, path);
const tabOffer = (f: Pc) => offer(f, { "x-ovis-no-account-only": "1" });
function codeOf(answer: Answer): string {
  const code = typeof answer.body.url === "string" ? decodeOffer(answer.body.url)?.code : undefined;
  if (answer.status !== 200 || code === undefined) throw new Error(`The offer gave no code: ${answer.status} ${JSON.stringify(answer.body)}`);
  return code;
}
const idOf = (answer: Answer) => (answer.body.pairing as { id: string }).id;
const state = async (f: Pc, id: unknown) => (await f.local("/api/relay/offer/keep", { method: "POST", headers: { "x-herdr-update": "1" }, body: { id } })).body;
const refusal = (answer: Answer) => [answer.status, answer.body.error?.code];
const codeAt = (made: number, ms: number) => setSystemTime(new Date(made + 10 * 60_000 - ms));
const link = async (d: SignedDevice, account = OWNER, to = d.key) => sendLink(d.session, await linkRecord(d.id, account, d.key, to));
const linkAfter = async (f: WordPc, d: SignedDevice, account = OWNER, to = d.key) => { untilNextRead(f); return bounded(link(d, account, to)); };
async function vouchedDevice(f: WordPc, code: string, account = OWNER, opts?: Parameters<typeof vouchFor>[3]) {
  const key = await phone();
  await vouchFor(f, account, key, opts);
  return signedInWith(f, code, key);
}
async function askWaiting(f: WordPc, run: () => Promise<Answer>): Promise<{ readonly answer: Promise<Answer> }> {
  const asked = nextAsk(f), answer = run();
  await asked;
  return { answer };
}
function serviceCalls() {
  const calls: string[] = [];
  let answer: ((request: Request) => Promise<Response> | undefined) | undefined;
  return {
    calls, count: (path: string) => calls.filter((c) => c === path).length,
    set: (next: typeof answer) => { answer = next; },
    fetch: async (request: Request, service: { fetch: (request: Request) => Promise<Response> }) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/pc/")) calls.push(path);
      return await (answer?.(request) ?? service.fetch(request));
    },
  };
}
async function setupOffer(account = OWNER) {
  const service = serviceCalls();
  const f = await pc({ accountFetch: service.fetch });
  const opened = await forAccount(f, account);
  return { service, f, opened, code: codeOf(opened), offerId: idOf(opened) };
}
const tooMany = (retryAfter?: string) => Promise.resolve(new Response(JSON.stringify({ error: { code: "rate_limited" } }), {
  status: 429, headers: { "content-type": "application/json", ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }) },
}));
function holdMailbox(service: ReturnType<typeof serviceCalls>, f: Pc) {
  const atMailbox = deferred<void>(), held = deferred<void>();
  service.set((req) => {
    if (new URL(req.url).pathname !== "/v1/pc/mailbox") return undefined;
    service.set(undefined);
    atMailbox.resolve();
    return held.promise.then(() => f.account.fetch(req));
  });
  return { reached: bounded(atMailbox.promise), release: () => held.resolve() };
}
async function expectUnbound(f: Pc) {
  expect(f.stored()).toEqual([]);
  expect(await f.status()).toMatchObject({ account: null, members: 0 });
}

test("a device its account did not vouch for is refused and goes, and the code stays; with the account's admission for its key a device joins", async () => {
  const { f, code, offerId } = await setupOffer();
  const stranger = await signedInWith(f, code);
  await vouchFor(f, "acct_other", stranger.key);
  expect(refusal(await link(stranger))).toEqual([403, "unverified_device"]);
  expect([await ended(stranger.session), await ended(stranger.pairing)]).toEqual(["auth_revoked", "auth_revoked"]);
  const unsigned = await signedInWith(f, code);
  expect(refusal(await linkAfter(f, unsigned))).toEqual([403, "unverified_device"]);
  await expectUnbound(f);
  expect(await state(f, offerId)).toMatchObject({ state: "live", waiting: [],
    turned_away: [{ n: 1, id: stranger.id, why: "unverified", link: "asked" }, { n: 2, id: unsigned.id, why: "unverified", link: "asked" }] });
  const owner = await vouchedDevice(f, code);
  expect((await linkAfter(f, owner)).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: OWNER, members: 1, own_word: [] });
  expect(f.stored().map((d) => [d.id, d.account, d.joined_by])).toEqual([[owner.id, OWNER, "service"]]);
});

test("the offer of a code made for an account and of the relay tab's code carries the mark; a plain offer does not", async () => {
  const f = await pc();
  await setUpFor(f, OWNER);
  expect([decodeOffer((await forAccount(f)).body.url as string)?.admission, decodeOffer((await tabOffer(f)).body.url as string)?.admission, "admission" in decodeOffer((await offer(f)).body.url as string)!]).toEqual([1, 1, false]);
});

test("the key asked about is the one the device holds once linked: an admission for the key it paired with, of another account, or for another PC lets nothing in", async () => {
  const [{ f, code }, other] = [await setupOffer(), await pc()];
  const [paired, moved] = [await phone(), await phone()];
  await vouchFor(f, OWNER, paired);
  await vouchFor(f, "acct_other", moved);
  await vouchFor(f, OWNER, moved, { server: other.app.context.services.relay.currentIdentity()! });
  expect(refusal(await link(await signedInWith(f, code, paired), OWNER, moved))).toEqual([403, "unverified_device"]);
  await vouchFor(f, OWNER, moved);
  expect((await linkAfter(f, await signedInWith(f, code, await phone()), OWNER, moved)).status).toBe(200);
  expect(f.stored().map((d) => d.relay_public_key)).toEqual([moved.spki]);
});

test("while the account service does not answer a link gets 503 with when to ask again, within the bound; the device and the code stay, and the same link joins once it answers", async () => {
  const { service, f, code, offerId } = await setupOffer();
  const device = await vouchedDevice(f, code);
  const record = await linkRecord(device.id, OWNER, device.key);
  service.set(() => new Promise<Response>(() => {}));
  const waiting = (await askWaiting(f, () => sendLink(device.session, record))).answer;
  expect(await state(f, offerId)).toMatchObject({ waiting: [{ id: device.id, link: "asked" }] });
  f.clock.advance(VOUCH_READ_MS);
  const late = await bounded(waiting);
  expect(refusal(late)).toEqual([503, "account_unavailable"]);
  expect(Number(late.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await state(f, offerId)).toMatchObject({ state: "live", waiting: [{ id: device.id, link: "service_unreachable" }], turned_away: [] });
  service.set(() => Promise.resolve(new Response("{}", { status: 503 })));
  untilNextRead(f);
  expect(refusal(await bounded(sendLink(device.session, record)))).toEqual([503, "account_unavailable"]);
  service.set(undefined);
  untilNextRead(f);
  expect((await bounded(sendLink(device.session, record))).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: OWNER, members: 1 });
});

test("a 429 that names a long wait: links are answered at once with that wait, no call is made before it, the device's 30 seconds are not made longer, and after the wait a device joins", async () => {
  const { service, f, code, offerId } = await setupOffer();
  const device = await vouchedDevice(f, code);
  const record = await linkRecord(device.id, OWNER, device.key);
  service.set((req) => (new URL(req.url).pathname === "/v1/pc/mailbox" ? tooMany("60") : undefined));
  const first = await sendLink(device.session, record);
  expect([...refusal(first), first.headers.get("retry-after"), service.calls]).toEqual([503, "account_unavailable", "60", ["/v1/pc/challenge", "/v1/pc/mailbox"]]);
  f.clock.advance(1_000);
  const second = await sendLink(device.session, record);
  expect([...refusal(second), second.headers.get("retry-after"), service.calls.length]).toEqual([503, "account_unavailable", "59", 2]);
  expect(await state(f, offerId)).toMatchObject({ state: "live", waiting: [{ id: device.id, link: "service_unreachable" }], service_retry_ms: 59_000 });
  f.clock.advance(PAIRING_LINK_MS - 1_000);
  expect(await ended(device.session)).toBe("auth_revoked");
  expect(await state(f, offerId)).toMatchObject({ state: "live", waiting: [], turned_away: [{ id: device.id, why: "link_timeout", link: "service_unreachable" }] });
  f.clock.advance(60_000 - PAIRING_LINK_MS);
  service.set(undefined);
  expect((await link(await vouchedDevice(f, code))).status).toBe(200);
});

test("a refused challenge makes no mailbox call and no second challenge; with a wait links are answered at once, and without one the next read starts 10 seconds after the last", async () => {
  const { service, f, code } = await setupOffer();
  const device = await signedInWith(f, code);
  service.set((req) => (new URL(req.url).pathname === "/v1/pc/challenge" ? tooMany("30") : undefined));
  const named = await link(device);
  expect([...refusal(named), named.headers.get("retry-after"), service.calls]).toEqual([503, "account_unavailable", "30", ["/v1/pc/challenge"]]);
  f.clock.advance(30_000);
  service.set((req) => (new URL(req.url).pathname === "/v1/pc/challenge" ? tooMany() : undefined));
  const plain = await signedInWith(f, code);
  expect([refusal(await link(plain)), service.calls]).toEqual([[503, "account_unavailable"], ["/v1/pc/challenge", "/v1/pc/challenge"]]);
  f.clock.advance(1_000);
  service.set(undefined);
  const waiting = (await askWaiting(f, () => link(plain))).answer;
  expect(service.count("/v1/pc/challenge")).toBe(2);
  f.clock.advance(VOUCH_READ_GAP_MS - 1_000 - 1);
  expect(service.count("/v1/pc/challenge")).toBe(2);
  f.clock.advance(1);
  expect(refusal(await bounded(waiting))).toEqual([403, "unverified_device"]);
  expect(service.calls).toEqual(["/v1/pc/challenge", "/v1/pc/challenge", "/v1/pc/challenge", "/v1/pc/mailbox"]);
});

test("reads are bounded: links that come before a read are all judged by it, one that comes during a read waits for the next, and no two reads start within 10 seconds", async () => {
  const { service, f, code } = await setupOffer();
  expect(refusal(await link(await signedInWith(f, code)))).toEqual([403, "unverified_device"]);
  expect(service.count("/v1/pc/challenge")).toBe(1);
  const rows = [await signedInWith(f, code), await signedInWith(f, code), await signedInWith(f, code)];
  const links: Promise<Answer>[] = [];
  for (let i = 0; i < 10; i++) { links.push((await askWaiting(f, () => link(rows[i % 3]!))).answer); f.clock.advance(100); }
  expect(service.count("/v1/pc/challenge")).toBe(1);
  const hold = holdMailbox(service, f);
  f.clock.advance(VOUCH_READ_GAP_MS - 1_000);
  await hold.reached;
  expect(service.count("/v1/pc/challenge")).toBe(2);
  const late = await signedInWith(f, code);
  const lateLink = (await askWaiting(f, () => link(late))).answer;
  hold.release();
  expect([(await bounded(Promise.all(links))).map((a) => a.status), service.count("/v1/pc/challenge")]).toEqual([Array(10).fill(403), 2]);
  f.clock.advance(VOUCH_READ_GAP_MS);
  expect([refusal(await bounded(lateLink)), service.count("/v1/pc/challenge")]).toEqual([[403, "unverified_device"], 3]);
});

test("a link waiting for the account's word writes nothing when, before the answer, its 30 seconds end or its code ends", async () => {
  for (const what of ["time", "code"] as const) {
    const { service, f, code } = await setupOffer();
    const device = await vouchedDevice(f, code);
    if (what === "time") f.clock.advance(PAIRING_LINK_MS - 4_000);
    const hold = holdMailbox(service, f);
    const waiting = link(device);
    await hold.reached;
    if (what === "time") f.clock.advance(4_000); else f.devices.endPairing();
    hold.release();
    expect([what, ...refusal(await bounded(waiting))]).toEqual([what, 403, "link_required"]);
    await expectUnbound(f);
  }
});

test("a device that already drives the PC, whose link waits for the account's word, gets pairing_ended when the code ends meanwhile, and keeps what it had", async () => {
  const service = serviceCalls();
  const f = await pc({ accountFetch: service.fetch });
  const older = await signedInWith(f, await f.offerCode());
  codeOf(await forAccount(f, "acct_1"));
  await vouchFor(f, "acct_1", older.key);
  const hold = holdMailbox(service, f);
  const waiting = link(older, "acct_1");
  await hold.reached;
  f.devices.endPairing();
  hold.release();
  expect(refusal(await bounded(waiting))).toEqual([409, "pairing_ended"]);
  expect(await f.status()).toMatchObject({ account: null, unlinked: [older.id] });
});

test("two devices vouched for, judged by one read: the first link joins and the other writes nothing", async () => {
  const { f, code } = await setupOffer();
  const [a, b] = [await phone(), await phone()];
  await vouchFor(f, OWNER, a);
  await vouchFor(f, OWNER, b);
  expect(refusal(await link(await signedInWith(f, code)))).toEqual([403, "unverified_device"]);
  const [first, second] = [await signedInWith(f, code, a), await signedInWith(f, code, b)];
  const links = [(await askWaiting(f, () => link(first))).answer, (await askWaiting(f, () => link(second))).answer];
  f.clock.advance(VOUCH_READ_GAP_MS);
  expect((await bounded(Promise.all(links))).map((ans) => ans.status).sort()).toEqual([200, 403]);
  expect(f.stored()).toHaveLength(1);
  expect(await f.status()).toMatchObject({ members: 1 });
});

test("a device that already drives the PC, linking while a code made for an account lives, needs that account's ordinary admission: a quiet one does not count, and it keeps what it had", async () => {
  const f = await pc();
  const older = await signedInWith(f, await f.offerCode());
  expect(older.role).toBe("drive");
  codeOf(await forAccount(f, "acct_1"));
  expect([refusal(await link(older, "acct_2")), refusal(await link(older, "acct_1"))]).toEqual([[409, "account_mismatch"], [403, "unverified_device"]]);
  await vouchFor(f, "acct_1", older.key, { quiet: true });
  expect([refusal(await linkAfter(f, older, "acct_1")), (await ask(older.session, "/api/devices")).status]).toEqual([[403, "unverified_device"], 200]);
  expect(await f.status()).toMatchObject({ account: null, unlinked: [older.id] });
  await vouchFor(f, "acct_1", older.key);
  expect((await linkAfter(f, older, "acct_1")).status).toBe(200);
  expect(f.stored().map((d) => [d.id, d.account, d.joined_by])).toEqual([[older.id, "acct_1", "service"]]);
});

test("a quiet admission lets in the PC's first member, a device that paired with the code made for its account", async () => {
  const { f, code } = await setupOffer();
  expect((await link(await vouchedDevice(f, code, OWNER, { quiet: true }))).status).toBe(200);
  expect(f.stored().map((row) => [row.account, row.joined_by])).toEqual([[OWNER, "service"]]);
});

test("joining by digits counts only the ordinary admissions of the PC's account, never the quiet ones", async () => {
  const f = await pc({ rows: [(await memberRow("acct_1")).row] });
  const mailbox = f.app.context.services.accountMailbox;
  const [quiet, ordinary] = [await phone(), await phone()];
  await vouchFor(f, "acct_1", quiet, { quiet: true });
  await vouchFor(f, "acct_1", ordinary);
  await mailbox.pull();
  expect([mailbox.error, await mailbox.admitted(quiet.spki), await mailbox.admitted(ordinary.spki)]).toEqual([null, false, true]);
});

test("a PC whose account service is turned off makes no code to put it in an account, and its plain codes stay", async () => {
  const f = await pc({ accountService: "off" });
  await setUpFor(f, OWNER);
  for (const path of ["/api/relay/offer", "/api/relay/code"]) expect([path, ...refusal(await forAccount(f, OWNER, path))]).toEqual([path, 409, "account_service_off"]);
  expect([refusal(await tabOffer(f)), f.devices.activePairing()]).toEqual([[409, "account_service_off"], null]);
  expect(decodeOffer((await offer(f)).body.url as string)?.code).toMatch(/^\d{6}$/);
});

test("an offer asked for with neither header pairs and links as before: no admission, and no call to the account service", async () => {
  const service = serviceCalls();
  const f = await pc({ accountFetch: service.fetch });
  expect((await link(await signedInWith(f, await f.offerCode()), "acct_any")).status).toBe(200);
  expect([service.calls, f.stored().map((r) => [r.account, r.joined_by])]).toEqual([[], [["acct_any", "word"]]]);
});

test.each([
  ["a code made for an account", false], ["the relay tab's code", false],
  ["a code made for an account", true], ["the relay tab's code", true],
] as const)("a device that pairs with %s just before its ten minutes end (vouched=%p) is judged by the account's word after them", async (kind, vouched) => {
  const service = serviceCalls();
  const f = await pc({ accountFetch: service.fetch });
  await setUpFor(f, OWNER);
  const made = Date.now();
  const opened = kind === "a code made for an account" ? await forAccount(f) : await tabOffer(f);
  codeAt(made, 500);
  const late = vouched ? await vouchedDevice(f, codeOf(opened)) : await signedInWith(f, codeOf(opened));
  codeAt(made, -500);
  if (vouched) {
    expect((await link(late)).status).toBe(200);
    expect(f.stored().map((d) => [d.id, d.account, d.joined_by])).toEqual([[late.id, OWNER, "service"]]);
    return;
  }
  expect([refusal(await link(late)), service.calls, await ended(late.session)]).toEqual([[403, "unverified_device"], ["/v1/pc/challenge", "/v1/pc/mailbox"], "auth_revoked"]);
  await expectUnbound(f);
  if (kind === "a code made for an account") {
    expect(await state(f, idOf(opened))).toMatchObject({ state: "ended", ended: { why: "expired" }, turned_away: [{ id: late.id, why: "unverified" }] });
  }
});

test("a device that pairs with a code made for one account on a PC set up for another, and links into that other just after the code ends, is refused and goes", async () => {
  const f = await pc();
  await setUpFor(f, "acct_y");
  const made = Date.now(), code = codeOf(await forAccount(f, "acct_x"));
  codeAt(made, 500);
  const late = await signedInWith(f, code);
  codeAt(made, -500);
  expect([refusal(await link(late, "acct_y")), await ended(late.session)]).toEqual([[409, "account_mismatch"], "auth_revoked"]);
  await expectUnbound(f);
});

test("a 429 that names a wait longer than a minute holds the account service's reads back for a minute only", async () => {
  const { service, f, code } = await setupOffer();
  service.set((req) => (new URL(req.url).pathname === "/v1/pc/mailbox" ? tooMany("999999999") : undefined));
  const held = await link(await signedInWith(f, code));
  expect([...refusal(held), held.headers.get("retry-after"), f.app.context.services.accountMailbox.serviceRetryMs()]).toEqual([503, "account_unavailable", "60", 60_000]);
  service.set(undefined);
  f.clock.advance(49_000);
  const answered = await link(await signedInWith(f, code));
  expect([...refusal(answered), answered.headers.get("retry-after"), service.count("/v1/pc/challenge")]).toEqual([503, "account_unavailable", "11", 1]);
  f.clock.advance(11_000);
  expect([(await link(await vouchedDevice(f, code))).status, service.count("/v1/pc/challenge")]).toEqual([200, 2]);
});

test("two links of one waiting device judged by one read: the first makes it a member, and the second, judged as a waiting device's, changes nothing", async () => {
  const { f, code } = await setupOffer();
  const [key, other] = [await phone(), await phone()];
  await vouchFor(f, OWNER, key, { quiet: true });
  await vouchFor(f, OWNER, other, { quiet: true });
  expect(refusal(await link(await signedInWith(f, code)))).toEqual([403, "unverified_device"]);
  const device = await signedInWith(f, code, key);
  const links = [(await askWaiting(f, () => link(device, OWNER, key))).answer, (await askWaiting(f, () => link(device, OWNER, other))).answer];
  f.clock.advance(VOUCH_READ_GAP_MS);
  expect((await bounded(Promise.all(links))).map(refusal)).toEqual([[200, undefined], [403, "link_required"]]);
  expect(f.stored().map((r) => [r.id, r.relay_public_key])).toEqual([[device.id, key.spki]]);
});

test("a link that waits for the account's word after the code's ten minutes still joins when the code is read meanwhile", async () => {
  const { service, f, code, offerId } = await setupOffer();
  const made = Date.now();
  codeAt(made, 500);
  const device = await vouchedDevice(f, code);
  codeAt(made, -500);
  const hold = holdMailbox(service, f);
  const linking = link(device);
  await hold.reached;
  expect(await state(f, offerId)).toMatchObject({ state: "live", waiting: [{ id: device.id, link: "asked" }] });
  hold.release();
  expect((await bounded(linking)).status).toBe(200);
  expect(await f.status()).toMatchObject({ account: OWNER, members: 1 });
});

test("past a code's ten minutes, while a device that paired with it in time still waits, a device that already drives the PC is still held to the code's account and its word, and the code pairs no new device", async () => {
  const service = serviceCalls();
  const f = await pc({ accountFetch: service.fetch });
  const made = Date.now();
  const older = await signedInWith(f, await f.offerCode());
  const opened = await forAccount(f, "acct_1");
  const owner = await signedInWith(f, codeOf(opened));
  codeAt(made, -500);
  expect(await state(f, idOf(opened))).toMatchObject({ state: "live", waiting: [{ id: owner.id }] });
  expect(await pair(f, codeOf(opened), await phone())).toMatchObject({ error: "auth_failed" });
  expect([refusal(await link(older, "acct_2")), refusal(await link(older, "acct_1")), service.count("/v1/pc/mailbox")]).toEqual([[409, "account_mismatch"], [403, "unverified_device"], 1]);
  expect(await f.status()).toMatchObject({ account: null, members: 0, unlinked: [older.id] });
  expect(await state(f, idOf(opened))).toMatchObject({ state: "live", waiting: [{ id: owner.id }] });
});
