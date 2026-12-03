/** The number a PC shows while it is added to an account's signed list (list-add.ts): how long it lasts, what replaces it, what ends the add. */
import { afterEach, expect, test } from "bun:test";
import { cardBinding } from "../../shared/account-list.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { fromBase64Url, pairCommitment, pairDigits, randomPairNonce, toBase64Url } from "../../shared/relay-pair-sas.ts";
import { ADD_ATTEMPT_MS, ADD_COMMITMENTS_MAX, ADD_POLL_MS, ADD_WINDOW_MS, ListAdd, type ListAddDeps } from "./list-add.ts";
import type { JoinOutcome } from "./list-follow.ts";
import { ListKeyStore } from "./list-keys.ts";
import { listMember } from "./list.test-helpers.ts";

const ACCOUNT = "acct_1";
const LIST = "0f484e9226ad290aaac6dea9244aced4e2b7b97297ecd8d52d437a57c33e5383";
const SERVER = "0123456789abcdef0123456789abcdef";
const ENDPOINT = "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f";

const temps = tempTracker("ovis-list-add-");
afterEach(() => temps.cleanup());

interface Open { adder: string; commitment: string; nonce: string | null; reveal: string | null }

async function adding(options: { list?: string | null; start?: boolean; separateMono?: boolean } = {}) {
  const keys = await new ListKeyStore(temps.make()).keysFor(SERVER);
  const phone = await listMember();
  const binding = cardBinding({ key: keys.key, enc: keys.enc, list: LIST, endpoint: ENDPOINT, invite: null });
  const world = {
    now: 1_800_000_000_000, mono: 0, serverId: SERVER, open: null as Open | null, calls: [] as string[],
    joins: 0, by: undefined as string | null | undefined, joined: { waiting: "waiting" } as JoinOutcome, told: 0, phone: phone.key,
    during: null as ((given: Parameters<ListAddDeps["join"]>[0]) => void) | null,
    calling: null as ((path: string, body: Record<string, unknown>) => void) | null,
    pinnedTo: null as { account: string; list: string } | null,
    ticks: [] as (() => void)[],
  };
  const add = new ListAdd({
    own: async () => ({ serverId: world.serverId, endpoint: ENDPOINT, keys }),
    listNamed: async () => options.list === undefined ? LIST : options.list,
    call: async (path, body) => {
      world.calling?.(path, body);
      world.calls.push(body.nonce === undefined ? path : `${path} nonce`);
      if (path === "/v2/pc/list/keys") return {};
      const open = world.open;
      if (body.nonce === undefined) return { attempt: open };
      if (open === null || open.commitment !== body.commitment || (open.nonce !== null && open.nonce !== body.nonce)) throw new Error("attempt_changed");
      world.open = { ...open, nonce: body.nonce as string };
      return { attempt: world.open };
    },
    join: async (given) => { world.joins++; world.by = given.by; world.during?.(given); return world.joined; },
    joined: async () => { world.told++; },
    joinedTo: (account, list) => world.pinnedTo !== null && world.pinnedTo.account === account && world.pinnedTo.list === list,
    now: () => world.now,
    mono: () => options.separateMono ? world.mono : world.now,
    schedule: (work) => { world.ticks.push(work); return () => { world.ticks = world.ticks.filter((each) => each !== work); }; },
  });
  const commits = (adder = phone.key) => {
    const nonce = randomPairNonce();
    const commitment = toBase64Url(pairCommitment(binding, adder, nonce));
    world.open = { adder, commitment, nonce: null, reveal: null };
    return {
      commitment,
      reveal: (given: Uint8Array = nonce): string => {
        if (world.open === null || world.open.commitment !== commitment || world.open.nonce === null) throw new Error("The PC has not answered this commitment");
        world.open = { ...world.open, reveal: toBase64Url(given) };
        return pairDigits(binding, adder, nonce, fromBase64Url(world.open.nonce!));
      },
    };
  };
  const next = async () => { if (options.separateMono) world.mono += ADD_POLL_MS; else world.now += ADD_POLL_MS; return await add.state(); };
  const number = async (): Promise<string> => {
    const attempt = commits();
    await next();
    const digits = attempt.reveal();
    expect(await next()).toMatchObject({ state: "number", digits });
    return digits;
  };
  const alone = async () => {
    world.now += ADD_POLL_MS;
    for (const work of world.ticks.splice(0)) work();
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
  };
  const started = options.start === false ? undefined : await add.start(ACCOUNT);
  return { add, world, phone, commits, next, number, alone, started };
}

test("the PC posts its card, answers the phone's commitment once, and shows the phone's number only after the reveal holds", async () => {
  const { world, commits, next, started } = await adding();
  expect(started).toMatchObject({ state: "waiting", account: ACCOUNT, list: LIST });
  expect(world.calls).toEqual(["/v2/pc/list/keys", "/v2/pc/list/attempt"]);
  const attempt = commits();
  expect(await next()).toMatchObject({ state: "waiting" });
  expect(world.open?.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const digits = attempt.reveal();
  expect(await next()).toMatchObject({ state: "number", digits });
  expect(world.calls.filter((call) => call.endsWith("nonce"))).toHaveLength(1);
});

test("an answer that did not arrive is sent again with the same nonce, never with another", async () => {
  const { world, commits, next } = await adding();
  const attempt = commits();
  await next();
  const first = world.open!.nonce;
  world.open = { ...world.open!, nonce: null };
  await next();
  expect(world.open.nonce).toBe(first);
  const digits = attempt.reveal();
  expect(await next()).toMatchObject({ state: "number", digits });
});

test("a reveal that does not open the commitment shows no number", async () => {
  const { commits, next } = await adding();
  const attempt = commits();
  await next();
  attempt.reveal(randomPairNonce());
  expect(await next()).toMatchObject({ state: "waiting" });
  expect(await next()).toMatchObject({ state: "waiting" });
});

test("it asks the account service at most once in a poll's time", async () => {
  const { add, world } = await adding();
  const asked = world.calls.length;
  await add.state();
  world.now += ADD_POLL_MS - 1;
  await add.state();
  expect(world.calls).toHaveLength(asked);
  world.now += 1;
  await add.state();
  expect(world.calls).toHaveLength(asked + 1);
});

test("a number lasts two minutes: after them a yes to it confirms nothing", async () => {
  const { add, world, number } = await adding();
  const digits = await number();
  world.now += ADD_ATTEMPT_MS;
  expect(await add.confirm(digits)).toEqual({ mismatch: true });
  expect(await add.state()).toMatchObject({ state: "waiting" });
  expect(world.joins).toBe(0);
});

test("a new commitment takes the place of the number on the screen: never two, and the old one cannot be confirmed", async () => {
  const { add, world, commits, number, next } = await adding();
  const first = await number();
  const second = commits();
  expect(await next()).toMatchObject({ state: "waiting" });
  expect(await add.confirm(first)).toEqual({ mismatch: true });
  const digits = second.reveal();
  expect(await next()).toMatchObject({ state: "number", digits });
  expect(world.joins).toBe(0);
});

test("a commitment the PC has answered before gets no second nonce and no number", async () => {
  const { world, commits, next } = await adding();
  const first = commits();
  await next();
  const replayed = { ...world.open! };
  commits();
  await next();
  world.open = { ...replayed, nonce: null, reveal: null };
  expect(await next()).toMatchObject({ state: "waiting" });
  expect(world.open.nonce).toBeNull();
  expect(world.open.commitment).toBe(first.commitment);
  expect(world.calls.filter((call) => call.endsWith("nonce"))).toHaveLength(2);
});

test("one add answers three commitments; the fourth ends it", async () => {
  const { commits, next } = await adding();
  for (let index = 0; index < ADD_COMMITMENTS_MAX; index++) { commits(); expect(await next()).toMatchObject({ state: "waiting" }); }
  commits();
  expect(await next()).toMatchObject({ state: "ended", account: ACCOUNT, why: "attempts" });
  expect(await next()).toMatchObject({ state: "ended", account: ACCOUNT, why: "attempts" });
});

test("after the yes the PC asks for no further number and joins once its entry is there", async () => {
  const { add, world, commits, number, next } = await adding();
  expect(await add.confirm(await number())).toMatchObject({ confirmed: { state: "confirmed" } });
  expect([world.joins, world.by]).toEqual([1, world.phone]);
  const asked = world.calls.length;
  commits();
  expect(await next()).toMatchObject({ state: "confirmed" });
  expect(world.calls).toHaveLength(asked);
  world.joined = { joined: {} as never };
  expect(await next()).toMatchObject({ state: "added", account: ACCOUNT, list: LIST });
  expect(world.told).toBe(1);
  expect(await next()).toMatchObject({ state: "added", account: ACCOUNT, list: LIST });
  expect(world.told).toBe(1);
});

test("after the yes the PC reads its list by itself, a poll's time apart, and joins once its entry is there with nothing asking it", async () => {
  const { add, world, number, alone } = await adding();
  expect(await add.confirm(await number())).toMatchObject({ confirmed: { state: "confirmed" } });
  const read = world.joins;
  world.joined = { joined: {} as never };
  await alone();
  expect([world.joins, world.told]).toEqual([read + 1, 1]);
  expect(await add.state()).toMatchObject({ state: "added", account: ACCOUNT, list: LIST });
  expect(world.ticks).toEqual([]);
});

test("while it waits, the PC takes the device's next message by itself, a poll's time apart, with nothing asking it", async () => {
  const { add, world, commits, alone } = await adding();
  const attempt = commits();
  await alone();
  expect(world.open?.nonce).not.toBeNull();
  const digits = attempt.reveal();
  await alone();
  expect(await add.state()).toMatchObject({ state: "number", digits });
});

test("an add started anew in the place of one whose step was due takes its own steps by itself", async () => {
  const { add, world, commits, alone } = await adding();
  await add.cancel();
  await add.start(ACCOUNT);
  commits();
  await alone();
  expect(world.open?.nonce).not.toBeNull();
});

test.each([
  ["a cancel calls off at once the step the PC was to take by itself", (add: ListAdd) => add.cancel()],
  ["a server that stops leaves nothing of an add to run by itself", (add: ListAdd) => add.stop()],
] as const)("%s", async (_name, end) => {
  const { add, world } = await adding();
  expect(world.ticks).toHaveLength(1);
  await end(add);
  expect(world.ticks).toEqual([]);
});

test("a step under way when the server stops binds nothing: the join is told the add no longer stands", async () => {
  const { add, world, number } = await adding();
  const digits = await number();
  let standing = null as boolean | null;
  world.during = (given) => { add.stop(); standing = given.live(); };
  expect(await add.confirm(digits)).toMatchObject({ confirmed: { state: "confirmed" } });
  expect(standing).toBe(false);
});

test("the add ends ten minutes after it began, confirmed or not, and with a refusal of the list", async () => {
  const waiting = await adding();
  waiting.world.now += ADD_WINDOW_MS;
  expect(await waiting.add.state()).toMatchObject({ state: "ended", account: ACCOUNT, why: "timeout" });

  const confirmed = await adding();
  await confirmed.add.confirm(await confirmed.number());
  confirmed.world.joined = { joined: {} as never };
  confirmed.world.now += ADD_WINDOW_MS;
  const joins = confirmed.world.joins;
  expect(await confirmed.add.state()).toMatchObject({ state: "ended", account: ACCOUNT, why: "timeout" });
  expect([confirmed.world.joins, confirmed.world.told]).toEqual([joins, 0]);

  const refused = await adding();
  refused.world.joined = { refused: "removed" };
  expect(await refused.add.confirm(await refused.number())).toMatchObject({ confirmed: { state: "ended", account: ACCOUNT, why: "removed" } });
});

test("the ten minutes and a No are asked at the binding itself: a read of the list that ends after either binds nothing", async () => {
  const late = await adding();
  const seen: boolean[] = [];
  late.world.during = (given) => { seen.push(given.live()); late.world.now += ADD_WINDOW_MS; seen.push(given.live()); };
  expect(await late.add.confirm(await late.number())).toMatchObject({ confirmed: { state: "ended", why: "timeout" } });
  expect(seen).toEqual([true, false]);

  const no = await adding();
  const told: boolean[] = [];
  let cancelled: Promise<unknown> | null = null;
  no.world.during = (given) => { cancelled = no.add.cancel(); told.push(given.live()); };
  expect(await no.add.confirm(await no.number())).toMatchObject({ confirmed: { state: "ended", why: "cancelled" } });
  expect(await cancelled).toMatchObject({ state: "ended", why: "cancelled" });
  expect([told, no.world.told]).toEqual([[false], 0]);
});

test("an add whose PC is in the account by that list when its ten minutes end says so, not that it timed out", async () => {
  const { add, world, number } = await adding();
  world.joined = { waiting: "in" };
  expect(await add.confirm(await number())).toMatchObject({ confirmed: { state: "confirmed" } });
  world.pinnedTo = { account: ACCOUNT, list: LIST };
  world.now += ADD_WINDOW_MS;
  expect(await add.state()).toMatchObject({ state: "added", account: ACCOUNT, list: LIST });
  expect(world.told).toBe(1);

  const late = await adding();
  late.world.joined = { waiting: "in" };
  await late.add.confirm(await late.number());
  late.world.now += ADD_WINDOW_MS;
  expect(await late.add.state()).toMatchObject({ state: "ended", why: "timeout" });
});

test("a poll that was out at the account service when the person said No answers no commitment", async () => {
  const { add, world, commits, next } = await adding();
  commits();
  let cancelled: Promise<unknown> | null = null;
  world.calling = (path, body) => { if (path === "/v2/pc/list/attempt" && body.nonce === undefined && cancelled === null) cancelled = add.cancel(); };
  expect(await next()).toMatchObject({ state: "ended", why: "cancelled" });
  expect(await cancelled).toMatchObject({ state: "ended", why: "cancelled" });
  expect(world.calls.filter((call) => call.endsWith("nonce"))).toEqual([]);
  expect(world.open?.nonce).toBeNull();
});

test("a relay identity reset meanwhile ends the add: it was the old PC's", async () => {
  const { add, world, number } = await adding();
  const digits = await number();
  world.serverId = "f".repeat(32);
  expect(await add.confirm(digits)).toMatchObject({ confirmed: { state: "ended", account: ACCOUNT, why: "unavailable" } });
  expect(world.joins).toBe(0);
});

test("an account the service names no list for posts no card", async () => {
  const { add, world, started } = await adding({ list: null });
  expect(started).toEqual({ state: "no_list", account: ACCOUNT });
  expect(await add.state()).toEqual({ state: "no_list", account: ACCOUNT });
  expect(world.calls).toEqual([]);
});

test("starting again while an add runs goes on with it; after its end it starts anew", async () => {
  const { add, world, number } = await adding();
  const digits = await number();
  world.now += ADD_POLL_MS;
  expect(await add.start(ACCOUNT)).toMatchObject({ state: "number", digits });
  await add.cancel();
  expect(await add.state()).toMatchObject({ state: "ended", why: "cancelled" });
  world.now += ADD_POLL_MS;
  expect(await add.start(ACCOUNT)).toMatchObject({ state: "waiting" });
});

test("a yes to another number than the one on the screen ends that number, and the answer names none", async () => {
  const { add, world, number, next } = await adding();
  const digits = await number();
  const wrong = digits === "000000" ? "000001" : "000000";
  const answer = await add.confirm(wrong);
  expect(answer).toEqual({ mismatch: true });
  expect(JSON.stringify(answer)).not.toContain(digits);
  expect(await add.confirm(digits)).toEqual({ mismatch: true });
  expect(await next()).toMatchObject({ state: "waiting" });
  expect(world.joins).toBe(0);
});

test("once confirmed, only the number it was confirmed with is answered as confirmed", async () => {
  const { add, number } = await adding();
  const digits = await number();
  expect(await add.confirm(digits)).toMatchObject({ confirmed: { state: "confirmed" } });
  expect(await add.confirm(digits)).toMatchObject({ confirmed: { state: "confirmed" } });
  expect(await add.confirm(digits === "111111" ? "222222" : "111111")).toEqual({ mismatch: true });
});

test("a poll, a yes and a cancel that name another run than the one this PC holds learn nothing of it and change nothing", async () => {
  const { add, world, number, started } = await adding();
  const run = (started as { run: string }).run;
  const digits = await number();
  expect(await add.state("0".repeat(16))).toEqual({ state: "replaced" });
  expect(await add.confirm(digits, "0".repeat(16))).toEqual({ state: "replaced" });
  expect(await add.cancel("0".repeat(16))).toEqual({ state: "replaced" });
  world.now += ADD_POLL_MS;
  expect(await add.state(run)).toMatchObject({ state: "number", digits, run });
  expect(await add.cancel(run)).toMatchObject({ state: "ended", why: "cancelled" });
});

test("the PC's clock set back gives a number no more time", async () => {
  const { add, world, number } = await adding({ separateMono: true });
  const digits = await number();
  expect(digits).toMatch(/^[0-9]{6}$/);
  world.mono += ADD_ATTEMPT_MS;
  world.now -= 3_600_000;
  expect(await add.confirm(digits)).toEqual({ mismatch: true });
});
