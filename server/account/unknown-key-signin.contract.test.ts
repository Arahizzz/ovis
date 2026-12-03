import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType, type MuxFrame } from "../../shared/relay-mux.ts";
import { bounded, relayAccountFixture, relayConnection, relayFixture } from "../relay/test-helpers.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone, SERVER_ID } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

const CATCHING_UP = { code: "held", message: "This PC waits for the account's list before letting this device in", hold: { reason: "catching_up" } } as const;
const REFUSED = { code: "auth_failed" } as const;

async function pcInAccount(service: { url: string; fetch?: (request: Request) => Promise<Response> } | null = null) {
  const fake = new FakeAccountService();
  const reach: { down: boolean; snapshot?: Response | undefined } = { down: false };
  const fetchService = async (request: Request) => reach.down ? Response.json({ error: { code: "unavailable" } }, { status: 503 })
    : reach.snapshot !== undefined && new URL(request.url).pathname === "/v1/pc/snapshot" ? reach.snapshot.clone() : await fake.fetch(request);
  const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, {
    accountOpensAll: true, accountService: service ?? { url: "https://account.test", fetch: fetchService },
    prepare: (stateDir) => { const pc = PcAccountState.open(stateDir); pc.migrate(ACCOUNT, true); pc.admit("remote", "code", null, Date.now()); },
    origin: (at) => ({ from: "remote", how: "code", by: null, admit_no: 1, at }),
  });
  closes.push(() => fixture.close());
  const serverId = await registerSnapshotPc(fake, fixture);
  await fixture.app.context.services.accountMailbox.pull();
  const { devices, accountMailbox: mailbox } = fixture.app.context.services;
  return { fixture, member, serverId, reach, devices, mailbox, ready: () => { fake.opensAll = true; } };
}
async function readyPc(down = false) {
  const pc = await pcInAccount();
  pc.ready();
  pc.reach.down = down;
  return { pc, device: await stranger() };
}
async function stranger(id = randomBytes(8).toString("hex")) {
  const { keys, spki: publicKey } = await phone();
  return { keys, publicKey, id };
}
async function signIn(pc: { fixture: ReturnType<typeof relayFixture>; serverId: string }, device: Awaited<ReturnType<typeof stranger>>, features: readonly string[] = [ACCOUNT_OPENS_ALL_FEATURE]) {
  const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
  let failed: Extract<MuxFrame, { type: typeof FrameType.SESSION_ERROR }>["payload"] | undefined, ok = false;
  link.onFrame = frame => {
    if (frame.type === FrameType.SESSION_ERROR) failed = frame.payload;
    if (frame.type === FrameType.AUTH_OK) ok = true;
  };
  await bounded(link.auth(device, features).then(() => undefined, () => undefined), 20_000);
  return ok ? "ok" : failed;
}
function testTime() {
  let now = Date.now();
  const spy = spyOn(Date, "now").mockImplementation(() => now);
  closes.push(() => spy.mockRestore());
  return { advance(ms: number) { now += ms; } };
}

test("a key with no row, while no read of the account has finished since it first asked, waits: catching_up", async () => {
  const { pc, device } = await readyPc(true);
  expect([await signIn(pc, device), await signIn(pc, device)]).toEqual([CATCHING_UP, CATCHING_UP]);
});

test.each([
  ["a key with no row is refused once a read that began after it first asked finished without it", undefined],
  ["a service that reads no rows by its own word (step2_off) is a whole read: the key is refused as before", () => Response.json({ error: { code: "step2_off" } }, { status: 404 })],
] as const)("%s", async (_title, makeSnapshot) => {
  const { pc, device } = await readyPc();
  if (makeSnapshot) pc.reach.snapshot = makeSnapshot();
  expect(await signIn(pc, device)).toMatchObject(REFUSED);
});

test("a pull whose read of the account's rows failed is no read: the key still waits, though the mailbox was read", async () => {
  const { pc, device } = await readyPc();
  pc.reach.snapshot = Response.json({ error: { code: "unavailable" } }, { status: 503 });
  expect(await signIn(pc, device)).toEqual(CATCHING_UP);
  pc.reach.snapshot = undefined;
  await pc.mailbox.pull();
  expect(await signIn(pc, device)).toMatchObject(REFUSED);
});

test("the read a sign-in starts itself refuses it, also in the millisecond it first asked", async () => {
  const time = testTime();
  const { pc, device } = await readyPc();
  time.advance(1_000);
  expect(await signIn(pc, device)).toMatchObject(REFUSED);
});

test("a read that began before the key first asked does not refuse it: only one after it does", async () => {
  const { pc, device } = await readyPc();
  await pc.mailbox.pull();
  await pc.mailbox.pullForRefusedSignIn(0);
  const started = spyOn(pc.mailbox, "pull");
  try { expect(await signIn(pc, device)).toEqual(CATCHING_UP); expect(started).not.toHaveBeenCalled(); }
  finally { started.mockRestore(); }
});

test("an id with a row and a proof that does not hold is answered as an id with none: the answer tells nobody which ids have a row", async () => {
  const { pc } = await readyPc();
  await pc.mailbox.pullForRefusedSignIn(0);
  const [known, unknown] = [await signIn(pc, await stranger(pc.member.id)), await signIn(pc, await stranger())];
  expect([known, unknown]).toEqual([CATCHING_UP, CATCHING_UP]);
});

test("no wait is told while no read can come: an account service turned off answers every unknown key as before", async () => {
  const pc = await pcInAccount({ url: "off" }), device = await stranger();
  for (let tries = 0; tries < 2; tries++) { expect(await signIn(pc, device)).toMatchObject(REFUSED); await pc.mailbox.pull(); }
});

test("a key's wait ends three minutes after its first ask with no read since: refused, and the wait does not start again", async () => {
  const time = testTime();
  const { pc, device } = await readyPc(true);
  for (const [advanceMs, expected] of [[1_000, CATCHING_UP], [120_000, CATCHING_UP], [61_000, REFUSED], [60_000, REFUSED]] as const) {
    time.advance(advanceMs);
    expect(await signIn(pc, device)).toMatchObject(expected);
  }
});

test("a flood of new ids pushes no key's first ask out: once the memory is full, a new id is answered as before", async () => {
  const { pc, device } = await readyPc(true);
  expect(await signIn(pc, device)).toEqual(CATCHING_UP);
  const first = pc.mailbox.askedFirst(device.id);
  for (let flood = 0; flood < 600; flood++) pc.mailbox.askedFirst(randomBytes(8).toString("hex"));
  expect(pc.mailbox.askedFirst(device.id)).toBe(first);
  expect(await signIn(pc, await stranger())).toMatchObject(REFUSED);
});

test("refused as before: a client that does not know the account codes, a PC in no account, a pinned PC, a PC that fails closed", async () => {
  const { pc } = await readyPc(true);
  expect(await signIn(pc, await stranger(), [])).toMatchObject(REFUSED);
  const pinned = spyOn(pc.devices, "listFollowed").mockReturnValue(true);
  try { expect(await signIn(pc, await stranger())).toMatchObject(REFUSED); } finally { pinned.mockRestore(); }
  Object.defineProperty(pc.devices, "failsClosed", { configurable: true, get: () => true });
  try { expect(await signIn(pc, await stranger())).toMatchObject(REFUSED); } finally { Reflect.deleteProperty(pc.devices, "failsClosed"); }
  const alone = relayFixture(false, { accountOpensAll: true });
  closes.push(() => alone.close());
  expect(await signIn({ fixture: alone, serverId: SERVER_ID }, await stranger())).toMatchObject(REFUSED);
});
