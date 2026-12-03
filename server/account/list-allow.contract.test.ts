/**
 * A PC lets a new device into its account's signed list (docs/account.md, "A PC allows a device into the list"): a
 * person at the PC compares the digits in its own window, or types them at `ovis approve`, and the PC signs the entry
 * that lets the device in with its own list key. Also covers the independent review cases (two Allows at one head,
 * existing account-id rows, event socket notifications, PCs following no list, and unpinned guards).
 */
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join as pathJoin } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { entryFromText, entryHash, readBody } from "../../shared/account-list-entry.ts";
import { openSealed, openWrap, wrapFromText } from "../../shared/account-list-seal.ts";
import { readKind, readNames } from "../../shared/account-list.ts";
import { accountDeviceId } from "../../shared/account-records.ts";
import { channelBinding } from "../../shared/relay-e2ee.ts";
import { ACCOUNT_LIST_ALLOW, ACCOUNT_LIST_FEATURE, ACCOUNT_LISTING_ERRORS, FrameType, PAIR_INTENT_ACCOUNT, PAIR_INTENT_PC, PAIR_SAS_FEATURE, type MuxFrame } from "../../shared/relay-mux.ts";
import { fromBase64Url, pairCommitment, pairDigits, randomPairNonce, toBase64Url } from "../../shared/relay-pair-sas.ts";
import { handleRequest, type ServerContext } from "../dispatch.ts";
import { RelayPairingApprovals } from "../relay/pairing-approvals.ts";
import { bounded, deferred, relayConnection } from "../relay/test-helpers.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT_LIST_ALLOW_FILE, LIST_ALLOW_MS, LIST_MEMBER_WAIT_MS } from "./list-follow.ts";
import { boundListPc, claimKey, listMember, memberCard, pinBoundListPc, type BoundListPc, type ListMember } from "./list.test-helpers.ts";
import { createListedPc } from "./listed-pc.test-helpers.ts";
import { ask, memberRow, pairingPc, setUpFor, signIn, vouchFor, type Pc } from "./pairing.test-helpers.ts";

const ACCOUNT = "acct_1";
const TOKEN = "list-allow-token";
const own = { authorization: `Bearer ${TOKEN}` };
const MEMBER_WAIT_MS = 1_500;

const closes: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

const boundPc = () => boundListPc((fn) => closes.push(fn), { account: ACCOUNT, token: TOKEN, memberWaitMs: MEMBER_WAIT_MS });
type Bound = BoundListPc;
const pin = (made: Bound, first?: Parameters<typeof pinBoundListPc>[1]) => pinBoundListPc(made, first, ACCOUNT);
type Allowing = Awaited<ReturnType<typeof pin>>;
const allowingPc = async (first?: Parameters<typeof pinBoundListPc>[1]) => pin(await boundPc(), first);

async function claimed(made: Allowing, label = "Phone") {
  const phone = await listMember();
  const card = await claimKey(made.pc.account, ACCOUNT, made.account.id, phone);
  return { phone, card, cardPair: { enc: phone.enc, card }, device: { key: phone.key, enc: phone.enc, card, label } };
}

async function memberReadClock(run: (clock: { readonly now: () => number; readonly advanceTo: (ms: number) => Promise<void> }) => Promise<void>) {
  let elapsed = 0;
  const immediate = setImmediate;
  const clock = spyOn(performance, "now").mockImplementation(() => 1_000 + elapsed);
  jest.useFakeTimers();
  try {
    await run({ now: () => elapsed, advanceTo: async (ms) => {
      await new Promise<void>((resolve) => immediate(resolve));
      while (elapsed < ms) {
        const step = Math.min(100, ms - elapsed);
        elapsed += step;
        jest.advanceTimersByTime(step);
        await new Promise<void>((resolve) => immediate(resolve));
      }
    } });
  } finally {
    jest.useRealTimers();
    clock.mockRestore();
  }
}

const logLimited = (seconds: number) => Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": String(seconds) } });
const entriesPlaced = (made: Bound) => made.pc.account.requests.filter((line) => line.includes("/v2/pc/list/entries")).length;
const confirmFrame = (link: { mux: { sendSession(frame: MuxFrame): void } }) =>
  link.mux.sendSession({ type: FrameType.PAIR_CONFIRM, flags: 0, stream_id: 0, payload: { confirmed: true } });

async function join(made: { pc: Pc; serverId: string }, device: ListMember, options: { card?: { enc: string; card: string }; features?: readonly string[];
  raw?: Record<string, unknown>; session?: Parameters<typeof relayConnection>[1] } = {}) {
  await vouchFor(made.pc, ACCOUNT, { keys: device.keys, spki: device.key });
  const link = await relayConnection(made.pc, { serverId: made.serverId, ...options.session });
  const frames: MuxFrame[] = [];
  let heard: (() => void) | undefined;
  link.onFrame = (frame) => { frames.push(frame); heard?.(); };
  const next = async (type: number): Promise<MuxFrame> => {
    for (;;) {
      const index = frames.findIndex((frame) => frame.type === type || frame.type === FrameType.SESSION_ERROR);
      if (index >= 0) return frames.splice(index, 1)[0]!;
      const arrived = deferred<void>();
      heard = arrived.resolve;
      await bounded(arrived.promise, 30_000);
    }
  };
  if (options.raw !== undefined) {
    const { raw } = options;
    link.transformClientFrame = (bytes) => {
      if (bytes[1] !== FrameType.PAIR_REQUEST) return bytes;
      const payload = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(bytes.subarray(8))) as object, ...raw }));
      const frame = new Uint8Array(8 + payload.length);
      frame.set(bytes.subarray(0, 8));
      frame.set(payload, 8);
      return frame;
    };
  }
  await link.hello(options.features ?? [PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT, ACCOUNT_LIST_ALLOW]);
  const welcome = await next(FrameType.WELCOME);
  if (welcome.type !== FrameType.WELCOME) throw new Error(`The HELLO was refused: ${JSON.stringify(welcome.payload)}`);
  const binding = channelBinding(link.channel);
  if (!binding) throw new Error("No channel binding");
  const nonce = randomPairNonce();
  link.mux.sendSession({ type: FrameType.PAIR_REQUEST, flags: 0, stream_id: 0, payload: {
    label: "Android · Chrome", public_key: device.key, commitment: toBase64Url(pairCommitment(binding, device.key, nonce)),
    ...(options.card ? { list_enc: options.card.enc, list_card: options.card.card } : {}),
  } });
  const challenge = await next(FrameType.PAIR_CHALLENGE);
  if (challenge.type !== FrameType.PAIR_CHALLENGE) throw new Error(`The join was refused: ${JSON.stringify(challenge.payload)}`);
  link.mux.sendSession({ type: FrameType.PAIR_REVEAL, flags: 0, stream_id: 0, payload: { nonce: toBase64Url(nonce) } });
  const digits = pairDigits(binding, device.key, nonce, fromBase64Url(challenge.payload.nonce));
  return { link, next, digits, features: welcome.payload.features, list: challenge.payload.list };
}

async function ownJoin(made: Bound): Promise<{ id: string; digits?: string; list?: boolean; list_unknown?: boolean; list_behind?: boolean; list_not_signer?: boolean; list_needs_keys?: boolean; list_held?: boolean }> {
  const approvals = made.services.relay.approvals;
  const found = deferred<void>();
  const stop = approvals.subscribe(() => { if (approvals.ownJoins().length > 0) found.resolve(); });
  if (approvals.ownJoins().length > 0) found.resolve();
  await bounded(found.promise).finally(stop);
  const base = `http://127.0.0.1:${made.pc.app.port}`;
  const listed = await (await fetch(`${base}/api/relay/joins`, { headers: own })).json() as { joins: { id: string; digits?: string; list?: boolean }[] };
  return listed.joins[0]!;
}

async function decide(made: Bound, body: unknown): Promise<number> {
  const base = `http://127.0.0.1:${made.pc.app.port}`;
  return (await fetch(`${base}/api/relay/join`, { method: "POST", headers: { origin: base, "x-herdr-update": "1", "content-type": "application/json", ...own }, body: JSON.stringify(body) })).status;
}

async function approveAndConfirm(made: Bound, asked: Awaited<ReturnType<typeof join>>, checkList = false) {
  const waiting = await ownJoin(made);
  if (checkList) { expect(waiting.digits).toBe(asked.digits); expect(waiting.list).toBe(true); }
  expect(await decide(made, { id: waiting.id, decision: "approve" })).toBe(200);
  confirmFrame(asked.link);
  return await asked.next(FrameType.AUTH_OK);
}

async function allowed(made: Bound, device: ListMember, card: { enc: string; card: string }, checkList = true) {
  const asked = await join(made, device, { card });
  return { ...asked, answer: await approveAndConfirm(made, asked, checkList) };
}

async function pairBeforePin(bound: Bound, phone: ListMember) {
  const before = await join(bound, phone);
  expect((await approveAndConfirm(bound, before)).type).toBe(FrameType.AUTH_OK);
  const id = accountDeviceId(bound.serverId, phone.key);
  expect(bound.pc.devices.has(id)).toBe(true);
  return id;
}

async function signedInList(made: Allowing, device: ListMember, session?: Parameters<typeof relayConnection>[1]) {
  const link = await relayConnection(made.pc, { serverId: made.serverId, ...session });
  await link.auth({ keys: device.keys, publicKey: device.key, id: accountDeviceId(made.serverId, device.key) }, [ACCOUNT_LIST_FEATURE], [ACCOUNT_LIST_FEATURE]);
  return link;
}

async function confirmed(made: Bound, asked: Awaited<ReturnType<typeof join>>): Promise<void> {
  const told = deferred<void>();
  const stop = made.services.relay.approvals.subscribeList((joins) => { if (joins.some((waiting) => waiting.confirmed === true)) told.resolve(); });
  confirmFrame(asked.link);
  await bounded(told.promise).finally(stop);
}

function bodiesByPlace(texts: readonly string[]): Map<string, Set<string>> {
  const places = new Map<string, Set<string>>();
  for (const text of texts) {
    const entry = entryFromText(text);
    const body = readBody(entry.body);
    const place = `${body.seq} ${body.prev}`;
    if (!places.has(place)) places.set(place, new Set());
    places.get(place)!.add(entryHash(entry.body));
  }
  return places;
}

function hookLostFirstPlacement(made: Allowing) {
  const sent: string[] = [];
  let lost = false;
  const state = { readsDown: false };
  made.hook.on = async (request, forward) => {
    const path = new URL(request.url).pathname;
    if (path === "/v2/pc/list/entries") {
      sent.push(((await request.clone().json()) as { entries: string[] }).entries[0]!);
      const answer = await forward();
      if (!lost) { lost = true; state.readsDown = true; throw new Error("the answer was lost"); }
      return answer;
    }
    if (path === "/v2/pc/list/log" && state.readsDown) throw new Error("the read failed");
    return await forward();
  };
  return { sent, state };
}

describe("a PC that a person added lets a new device into the list from its own window", () => {
  test("it signs the device's entry with its own key, the service places it, and the device is in the list and on this PC", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const { answer, features, link } = await allowed(made, phone, cardPair);
    expect(features).toContain(ACCOUNT_LIST_ALLOW);
    if (answer.type !== FrameType.AUTH_OK) throw new Error(`The device was not let in: ${JSON.stringify(answer.payload)}`);
    const held = made.pc.account.accountList(ACCOUNT)!;
    expect(held.state.signers[phone.key]).toMatchObject({ as: "device", power: "full", ended: null, by: made.ownKey });
    expect(held.state.devices[phone.key]).toMatchObject({ role: "drive", until: null, enc: phone.enc });
    const seq = held.state.signers[phone.key]!.seq;
    const entry = entryFromText(held.entries[seq]!);
    expect(readBody(entry.body).signer).toBe(made.ownKey);
    expect(answer.payload).toMatchObject({ role: "drive", device_id: accountDeviceId(made.serverId, phone.key), list: { id: made.account.id, seq, hash: entryHash(entry.body) } });
    expect(made.pc.devices.hasKey(phone.key)).toBe(false);
    expect(made.services.accountRows!.rows().map((row) => [row.key, row.state])).toContainEqual([phone.key, "live"]);
    expect(made.list.status()).toMatchObject({ devices: 2, head: { seq } });
    expect((await ask(link, "/api/preferences")).status).toBe(403);
    const again = await signedInList(made, phone);
    expect((await ask(again, "/api/preferences")).status).toBe(200);
  });

  test("the session of the join serves nothing also where this PC already holds that key by a pairing of its own", async () => {
    const bound = await boundPc();
    const phone = await listMember();
    await pairBeforePin(bound, phone);
    const made = await pin(bound);
    const card = await claimKey(made.pc.account, ACCOUNT, made.account.id, phone);
    const { answer, link } = await allowed(made, phone, { enc: phone.enc, card });
    expect(answer.type).toBe(FrameType.AUTH_OK);
    expect((await ask(link, "/api/preferences")).status).toBe(403);
    expect((await ask(link, "/api/devices")).status).toBe(403);
  });

  test("what the PC signs goes by its clock as it is now, never by the hour it saved: a device the saved hour would put past its time does not stop the names from being sealed", async () => {
    const borrowed = await listMember();
    const until = Math.floor(Date.now() / 1000) + 600;
    const made = await allowingPc(async (account) => { await account.addDevice(borrowed, { power: "bound", until }); });
    const real = Date.now();
    const ahead = spyOn(Date, "now").mockImplementation(() => real + 900_000);
    try {
      made.list.tick();
      await made.pull();
      expect(made.list.role(borrowed.key)).toBeNull();
    } finally { ahead.mockRestore(); }
    expect(made.list.role(borrowed.key)).toBeNull();
    const { phone, device } = await claimed(made);
    expect(await made.list.allowDevice(device, true)).toMatchObject({ allowed: { id: made.account.id } });
    const held = made.pc.account.accountList(ACCOUNT)!;
    const body = readBody(entryFromText(held.entries[held.state.signers[phone.key]!.seq]!).body);
    const kind = readKind(body);
    expect(Math.abs(body.issued_at - Math.floor(Date.now() / 1000))).toBeLessThan(120);
    expect(kind?.kind === "device" && kind.sealed !== null).toBe(true);
  });

  test("a device this PC holds by a pairing under an id of its own still gets its receipt: the join's session names its place, and it then signs in by its list key over that pairing", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const paired = made.pc.devices.pairRelay(made.pc.devices.startPairing().code, "Phone", phone.key);
    expect(paired?.device.id).not.toBe(accountDeviceId(made.serverId, phone.key));
    const { answer, link } = await allowed(made, phone, cardPair);
    const held = made.pc.account.accountList(ACCOUNT)!;
    expect(answer).toMatchObject({ type: FrameType.AUTH_OK, payload: { device_id: accountDeviceId(made.serverId, phone.key), list: { id: made.account.id, seq: held.state.signers[phone.key]!.seq } } });
    expect((await ask(link, "/api/preferences")).status).toBe(403);
    const again = await relayConnection(made.pc, { serverId: made.serverId });
    expect(await again.auth({ keys: phone.keys, publicKey: phone.key, id: accountDeviceId(made.serverId, phone.key) }, [ACCOUNT_LIST_FEATURE], [ACCOUNT_LIST_FEATURE])).toMatchObject({ role: "drive" });
  });

  test("an entry is dated by the PC's clock held against the list's own time: a member's entry dated ahead of this PC's clock is never followed by an earlier one", async () => {
    const made = await allowingPc();
    const ahead = Math.floor(Date.now() / 1000) + 300;
    const { phone: tablet, card: tabletCard } = await claimed(made, "Tablet");
    const text = await made.account.sign({ kind: "device", key: tablet.key, power: "full", role: "drive", until: null, enc: tablet.enc, card: tabletCard, sealed: null, rotates: false }, made.account.first, undefined, ahead);
    await made.account.placeTexts([text]);
    await made.pull();
    const { phone, device } = await claimed(made);
    expect(await made.list.allowDevice(device, true)).toMatchObject({ allowed: { id: made.account.id } });
    const held = made.pc.account.accountList(ACCOUNT)!;
    expect(readBody(entryFromText(held.entries[held.state.signers[phone.key]!.seq]!).body).issued_at).toBeGreaterThanOrEqual(ahead);
  });

  test("the device's name is sealed under the list's key, and the device is given that key", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    await allowed(made, phone, cardPair);
    const held = made.pc.account.accountList(ACCOUNT)!;
    const seq = held.state.signers[phone.key]!.seq;
    const kind = readKind(readBody(entryFromText(held.entries[seq]!).body));
    if (kind?.kind !== "device" || kind.sealed === null) throw new Error("The entry carries no names");
    const wrap = held.wraps.find((item) => item.member === phone.enc && item.epoch === 0);
    const opened = await openWrap({ list: made.account.id, epoch: 0, commitment: held.state.epochs[0]!.opens, wrap: wrap ? wrapFromText(wrap.wrap) : null, member: phone.encKey });
    if (!opened.open) throw new Error(`The device cannot open its wrap: ${opened.why}`);
    expect(bytesToHex(opened.value.key)).toBe(bytesToHex(made.account.epochKey.key));
    const names = await openSealed({ place: { list: made.account.id, seq }, epoch: opened.value, sealed: kind.sealed.bytes });
    if (!names.open) throw new Error(`The names do not open: ${names.why}`);
    expect(readNames(names.value)).toEqual({ label: "Android · Chrome", os: null });
    expect(JSON.stringify(made.list.status())).not.toContain("Android");
  });

  test("the digits typed at `ovis approve` do the same", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const waiting = await ownJoin(made);
    expect(await decide(made, { id: waiting.id, digits: asked.digits })).toBe(200);
    confirmFrame(asked.link);
    expect(await asked.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.AUTH_OK });
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toMatchObject({ as: "device", by: made.ownKey });
  });

  test("nothing is signed before both people said the digits match", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const waiting = await ownJoin(made);
    expect(await decide(made, { id: waiting.id, decision: "decline" })).toBe(200);
    expect((await asked.next(FrameType.AUTH_OK)).type).toBe(FrameType.SESSION_ERROR);
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
  });
});

describe("a join from an app that knows no signed list, on a pinned PC", () => {
  test("is marked to this PC's own window and terminal as one it cannot let in: the app offered no part of the list", async () => {
    const made = await allowingPc();
    await join(made, await listMember(), { features: [PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT] });
    expect(await ownJoin(made)).toMatchObject({ list_unknown: true });
    expect((await ownJoin(made)).list).toBeUndefined();
  });

  test("a join that offered the list's part is not so marked, also where this PC took no card for it", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    await join(made, phone, { card: cardPair });
    expect(await ownJoin(made)).not.toHaveProperty("list_unknown");
  });

  test("is approved by nothing on this PC's own window: neither its Allow nor its digits let it in, and it still waits", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const asked = await join(made, phone, { features: [PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT] });
    const waiting = await ownJoin(made);
    const base = `http://127.0.0.1:${made.pc.app.port}`;
    const answer = async (body: unknown) => {
      const response = await fetch(`${base}/api/relay/join`, { method: "POST", headers: { origin: base, "x-herdr-update": "1", "content-type": "application/json", ...own }, body: JSON.stringify(body) });
      return [response.status, ((await response.json()) as { error?: { code?: string } }).error?.code];
    };
    expect(await answer({ id: waiting.id, decision: "approve" })).toEqual([409, "list_unknown"]);
    expect(await answer({ id: waiting.id, digits: asked.digits })).toEqual([409, "list_unknown"]);
    expect(made.pc.devices.hasKey(phone.key)).toBe(false);
    expect(made.services.relay.approvals.ownJoins().map((each) => each.id)).toEqual([waiting.id]);
    expect(await decide(made, { id: waiting.id, decision: "decline" })).toBe(200);
    expect(made.services.relay.approvals.ownJoins()).toEqual([]);
  });
});

describe("what the PC does when the entry does not go in", () => {
  async function refused(made: Allowing, phone: ListMember, card: { enc: string; card: string }) {
    const before = made.pc.account.accountList(ACCOUNT)!.head;
    const { answer } = await allowed(made, phone, card);
    expect(answer.type === FrameType.SESSION_ERROR && answer.payload.code).toBe("auth_failed");
    expect(made.pc.account.accountList(ACCOUNT)!.head).toEqual(before);
    expect(made.pc.devices.hasKey(phone.key)).toBe(false);
    expect(made.services.accountRows!.rows().some((row) => row.key === phone.key)).toBe(false);
  }

  test("a device whose key no sign-in of the account claimed is not let in: the service's lock holds, and the PC asks once", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    await refused(made, phone, { enc: phone.enc, card: await memberCard(phone, made.account.id) });
    expect(entriesPlaced(made)).toBe(1);
  });

  test("a card that is not this key's for this list is never signed over, and the service is not asked", async () => {
    const made = await allowingPc();
    const [phone, other] = [await listMember(), await listMember()];
    await refused(made, phone, { enc: phone.enc, card: await memberCard(other, made.account.id) });
    await refused(made, phone, { enc: phone.enc, card: await memberCard(phone, "ab".repeat(32)) });
    expect(entriesPlaced(made)).toBe(0);
  });

  test("one signature per place: an answer that is lost, and a read that fails after it, send the same entry again", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const sent: string[] = [];
    let lost = false;
    let reads = 0;
    made.hook.on = async (request, forward) => {
      const path = new URL(request.url).pathname;
      if (path === "/v2/pc/list/entries") {
        sent.push(((await request.clone().json()) as { entries: string[] }).entries[0]!);
        const answer = await forward();
        if (!lost) { lost = true; throw new Error("the answer was lost"); }
        return answer;
      }
      if (path === "/v2/pc/list/log" && lost && reads++ === 0) throw new Error("the read failed");
      return await forward();
    };
    const { answer } = await allowed(made, phone, cardPair);
    expect(answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent).size).toBe(1);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toMatchObject({ by: made.ownKey });
  });

  test("the PC signs by its own clock, whatever hour the account service names", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    made.hook.on = async (request, forward) => {
      const answer = await forward();
      if (new URL(request.url).pathname !== "/v2/pc/list/log" || !answer.ok) return answer;
      return Response.json({ ...await answer.json() as object, now: Math.floor(Date.now() / 1000) + 86_400 });
    };
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    const held = made.pc.account.accountList(ACCOUNT)!;
    const signed = readBody(entryFromText(held.entries[held.state.signers[phone.key]!.seq]!).body).issued_at;
    expect(Math.abs(signed - Math.floor(Date.now() / 1000))).toBeLessThan(120);
  });

  test("a lock or a hold that comes while the entry is prepared signs nobody in: this PC's own word is asked again before each submission", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    let denied = false;
    let armed = false;
    made.hook.on = async (request, forward) => {
      if (armed && new URL(request.url).pathname === "/v2/pc/list/log") denied = true;
      return await forward();
    };
    const admits = spyOn(made.services.devices, "admitsFromList").mockImplementation(() => !denied);
    try {
      const asking = await join(made, phone, { card: cardPair });
      const waiting = await ownJoin(made);
      armed = true;
      expect(await decide(made, { id: waiting.id, decision: "approve" })).toBe(200);
      confirmFrame(asking.link);
      expect(await asking.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed" } });
    } finally { admits.mockRestore(); }
    expect(denied).toBe(true);
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
  });

  test("an answer of the service's gateway that says nothing of the entry is no refusal: the log is read, and the device is let in by the entry that was placed", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    let failed = 0;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/entries" || failed++ > 0) return await forward();
      await forward();
      return new Response("bad gateway", { status: 502 });
    };
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toMatchObject({ by: made.ownKey });
  });

  test("a PC that spent its minute of list calls (a number check waited on) is let wait the time the service names: the device is let in by the entry placed", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const limited = () => Response.json({ error: { code: "rate_limited", message: "Too many requests; try again later" } }, { status: 429, headers: { "retry-after": "2" } });
    let placed = false;
    let resent = 0;
    let limitedAt: number | null = null;
    let againAt: number | null = null;
    made.hook.on = async (request, forward) => {
      const path = new URL(request.url).pathname;
      if (!path.startsWith("/v2/pc/list")) return await forward();
      if (path === "/v2/pc/list/entries" && !placed) { placed = true; return await forward(); }
      if (!placed || resent > 1) return await forward();
      if (path === "/v2/pc/list/entries") {
        resent += 1;
        if (resent === 1) { limitedAt = performance.now(); return limited(); }
        againAt = performance.now();
        return await forward();
      }
      return resent === 0 ? limited() : await forward();
    };
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toMatchObject({ by: made.ownKey });
    expect(againAt! - limitedAt!).toBeGreaterThanOrEqual(1_980);
  });

  test("a wait the service names that would outlast the device's wait for its entry is not taken: the device is refused, and nothing is placed after it", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const realNow = Date.now.bind(Date);
    let spent = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => realNow() + spent);
    let sent = 0;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/entries") return await forward();
      sent += 1;
      spent = 30_000;
      return Response.json({ error: { code: "rate_limited", message: "Too many requests; try again later" } }, { status: 429, headers: { "retry-after": "60" } });
    };
    try {
      expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed" } });
    } finally { clock.mockRestore(); }
    expect(sent).toBe(1);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
    expect(existsSync(pathJoin(made.pc.stateDir, ACCOUNT_LIST_ALLOW_FILE))).toBe(false);
  });

  test("the signed entry is kept beside the copy: a second Allow at the same head sends that very entry and signs no other", async () => {
    const made = await allowingPc();
    const { device } = await claimed(made);
    const sent: string[] = [];
    let away = true;
    made.hook.on = async (request, forward) => {
      const path = new URL(request.url).pathname;
      if (path === "/v2/pc/list/entries") {
        sent.push(((await request.clone().json()) as { entries: string[] }).entries[0]!);
        if (away) throw new Error("no answer");
      }
      if (path === "/v2/pc/list/log" && away) throw new Error("no answer");
      return await forward();
    };
    expect(await made.list.allowDevice(device, true)).toMatchObject({ refused: "service_away" });
    const first = sent[0]!;
    expect(new Set(sent).size).toBe(1);
    sent.length = 0;
    expect(await made.list.allowDevice(device, true)).toMatchObject({ refused: "service_away" });
    expect(new Set(sent)).toEqual(new Set([first]));
    const kept = pathJoin(made.pc.stateDir, ACCOUNT_LIST_ALLOW_FILE);
    expect(existsSync(kept)).toBe(true);
    if (process.platform !== "win32") expect(statSync(kept).mode & 0o777).toBe(0o600);
    sent.length = 0;
    away = false;
    expect(await made.list.allowDevice(device, true)).toMatchObject({ allowed: { id: made.account.id } });
    expect(sent).toEqual([first]);
    expect(existsSync(kept)).toBe(false);
  });

  test("this PC's own word is asked once more when its proof to the service is ready, right before the entry goes out", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    let denied = false;
    let asked = 0;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname === "/v1/pc/challenge" && asked >= 2) denied = true;
      return await forward();
    };
    const admits = spyOn(made.services.devices, "admitsFromList").mockImplementation((key) => { if (key === phone.key) asked++; return !(denied && key === phone.key); });
    try { expect(await made.list.allowDevice(device, true)).toMatchObject({ refused: "held_here" }); }
    finally { admits.mockRestore(); }
    expect(denied).toBe(true);
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
  });

  test("a service that is reading the list again is asked after the time it names, and no sooner", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const at: number[] = [];
    let refusedAt: number | null = null;
    let nextAt: number | null = null;
    made.hook.on = async (request, forward) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/pc/challenge" && refusedAt !== null) nextAt ??= performance.now();
      if (path !== "/v2/pc/list/entries") return await forward();
      at.push(Date.now());
      if (at.length === 1) {
        refusedAt = performance.now();
        return Response.json({ error: { code: "list_rebuilding", message: "reading the list again" } }, { status: 503, headers: { "retry-after": "2" } });
      }
      return await forward();
    };
    const asked = await join(made, phone, { card: cardPair });
    const waiting = await ownJoin(made);
    expect(asked.link.session.placing).toBe(false);
    expect(await decide(made, { id: waiting.id, decision: "approve" })).toBe(200);
    confirmFrame(asked.link);
    const deadline = Date.now() + 10_000;
    while (at.length === 0) { if (Date.now() > deadline) throw new Error("Nothing was placed"); await Bun.sleep(10); }
    expect(asked.link.session.placing).toBe(true);
    expect(await asked.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.AUTH_OK });
    expect(asked.link.session.placing).toBe(false);
    expect(at).toHaveLength(2);
    expect(nextAt! - refusedAt!).toBeGreaterThanOrEqual(1_980);
  });

  test("the PC signs only for an approval from its own window: one from another browser that drives it signs nobody in", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const base = `http://127.0.0.1:${made.pc.app.port}`;
    expect((await made.pc.local("/api/relay/link", { method: "POST", headers: { ...own, "x-herdr-update": "1" } })).status).toBe(200);
    const asking = await join(made, phone, { card: cardPair });
    const shown = deferred<{ id: string }>();
    const stop = made.services.relay.approvals.subscribe((listed) => { if (listed[0]) shown.resolve(listed[0]); });
    const waiting = await bounded(shown.promise).finally(stop);
    const answer = await fetch(`${base}/api/relay/pairing`, { method: "POST", headers: { origin: base, "x-herdr-update": "1", "content-type": "application/json", "x-forwarded-for": "100.64.0.9", ...own },
      body: JSON.stringify({ id: waiting.id, decision: "approve" }) });
    expect(answer.status).toBe(200);
    confirmFrame(asking.link);
    expect(await asking.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed" } });
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
  });

  test("a head that moved under it is read, and the entry signed again on the new head", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    let raced = false;
    made.hook.on = async (request, forward) => {
      if (!raced && new URL(request.url).pathname === "/v2/pc/list/entries") {
        raced = true;
        await made.account.addDevice(await listMember());
      }
      return await forward();
    };
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(entriesPlaced(made)).toBe(2);
    const held = made.pc.account.accountList(ACCOUNT)!;
    expect(held.state.signers[phone.key]).toMatchObject({ as: "device", by: made.ownKey, seq: held.head.seq });
    expect(made.list.status()).toMatchObject({ devices: 3 });
  });

  test("a head that keeps moving ends the tries: the device is not let in, and nothing is written", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    made.pc.account.tamperList(made.account.id, { headMoved: true });
    await refused(made, phone, cardPair);
    expect(entriesPlaced(made)).toBe(4);
  });

  test("a service that is reading the list again is sent the same entry again, and then takes it", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const sent: string[] = [];
    made.pc.account.tamperList(made.account.id, { rebuilding: true });
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/entries") return await forward();
      sent.push(JSON.stringify((await request.clone().json() as { entries: string[] }).entries));
      const answer = await forward();
      made.pc.account.untamperList(made.account.id);
      return answer;
    };
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]!);
  });

  test("a service that changes the list for nobody ends it at once", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    made.pc.account.tamperList(made.account.id, { stopped: true });
    await refused(made, phone, cardPair);
    expect(entriesPlaced(made)).toBe(1);
    expect(made.list.status()).toMatchObject({ pinned: true, standing: "in" });
  });

  test("an answer that is lost is no refusal: the log says the entry is in, and the device is let in", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    let lost = false;
    made.hook.on = async (request, forward) => {
      const answer = await forward();
      if (!lost && new URL(request.url).pathname === "/v2/pc/list/entries") { lost = true; throw new Error("The answer was lost"); }
      return answer;
    };
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(entriesPlaced(made)).toBe(1);
  });

  test("a key this PC itself keeps out is signed for by nobody here", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    made.pc.devices.removeAccountKey(phone.key, ACCOUNT, { id: "a".repeat(32), issuedAt: new Date().toISOString() });
    await refused(made, phone, cardPair);
    expect(entriesPlaced(made)).toBe(0);
  });
});

test("with the account's word late, a join that can hear why is refused at the bound, and one that cannot waits and is taken once the word comes", async () => {
  const made = await allowingPc();
  const [told, older] = [await claimed(made), await claimed(made)];
  const word = deferred<void>();
  made.hook.on = async (request, forward) => {
    if (new URL(request.url).pathname === "/v1/pc/mailbox") await word.promise;
    return await forward();
  };
  try {
    const waiting = join(made, older.phone, { card: older.cardPair });
    const refusal = await join(made, told.phone, { card: told.cardPair, features: [PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT, ACCOUNT_LIST_ALLOW, ACCOUNT_LISTING_ERRORS] })
      .then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect(refusal).toBe(`The join was refused: ${JSON.stringify({ code: "account_unreachable", message: "account_unreachable" })}`);
    word.resolve();
    expect((await waiting).list).toBe(made.account.id);
  } finally { word.resolve(); }
}, 60_000);

describe("a PC that cannot sign for a list lets a device in as before", () => {
  test("a PC that follows no list takes a PAIR_REQUEST whose list members are out of their form as it always did", async () => {
    for (const raw of [{ list_enc: "x" }, { list_card: "A".repeat(86) }, { list_enc: 7, list_card: "short" }]) {
      const made = await boundPc();
      const phone = await listMember();
      const asked = await join(made, phone, { raw });
      expect(asked.features).not.toContain(ACCOUNT_LIST_ALLOW);
      const waiting = await ownJoin(made);
      expect(waiting.digits).toBe(asked.digits);
      expect(await decide(made, { id: waiting.id, decision: "approve" })).toBe(200);
      confirmFrame(asked.link);
      expect((await asked.next(FrameType.AUTH_OK)).type).toBe(FrameType.AUTH_OK);
      expect(made.pc.devices.hasKey(phone.key)).toBe(true);
    }
  });

  test("a PC that takes a card refuses one that is out of its form", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    await expect(join(made, phone, { raw: { list_enc: phone.enc } })).rejects.toThrow("protocol_error");
  });

  test("a PC that follows no list does not take a card: the join makes its own pairing, and no list is named", async () => {
    const made = await boundPc();
    const phone = await listMember();
    const asked = await join(made, phone, { card: { enc: phone.enc, card: await memberCard(phone, "ab".repeat(32)) } });
    expect(asked.features).not.toContain(ACCOUNT_LIST_ALLOW);
    const answer = await approveAndConfirm(made, asked);
    if (answer.type !== FrameType.AUTH_OK) throw new Error("The device was not let in");
    expect(answer.payload).not.toHaveProperty("list");
    expect(made.pc.devices.hasKey(phone.key)).toBe(true);
    expect(entriesPlaced(made)).toBe(0);
  });

  test("on a pinned PC a join that brings no card records a pairing that opens nothing: the list holds no entry for it, and its session ends", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const asked = await join(made, phone);
    expect(await approveAndConfirm(made, asked)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed" } });
    expect(made.pc.devices.hasKey(phone.key)).toBe(true);
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
  });

  test("a PC on which an alarm stands takes no card: it lets nobody new into the list", async () => {
    const made = await allowingPc();
    expect(made.list.allowRefusal()).toBeNull();
    made.pc.account.tamperList(made.account.id, { reader: { server_id: made.serverId }, fork: (await made.account.forkFromStart()).texts });
    await made.pull();
    made.list.tick();
    await made.list.settled();
    expect(made.list.status().alarm).toBe("fork");
    expect(made.list.allowRefusal()).toBe("alarm");
    const phone = await listMember();
    const asked = await join(made, phone, { card: { enc: phone.enc, card: await memberCard(phone, made.account.id) } });
    expect(asked.features).not.toContain(ACCOUNT_LIST_ALLOW);
  });

  test("a PC whose Ovis is older than what a member wrote into the list signs nobody in, and says that it is behind", async () => {
    const made = await allowingPc();
    made.pc.account.tamperList(made.account.id, { reader: { server_id: made.serverId }, inject: [await made.account.signLater()] });
    await made.pull();
    made.list.tick();
    await made.list.settled();
    expect(made.list.status()).toMatchObject({ pinned: true, standing: "in", behind: true });
    expect(made.list.allowRefusal()).toBe("behind");
    const { phone, cardPair, device } = await claimed(made);
    expect(await made.list.allowDevice(device, true)).toEqual({ refused: "behind", detail: null });
    expect(entriesPlaced(made)).toBe(0);
    const asked = await join(made, phone, { card: cardPair });
    expect(await ownJoin(made)).toMatchObject({ list: true, list_behind: true });
    expect(await approveAndConfirm(made, asked)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed", message: "list_pc_behind" } });
    expect(entriesPlaced(made)).toBe(0);
  });

  test("a PC that joined by an invite, approved at itself, tells the device that cause: it lets nobody into the list itself", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const refusal = spyOn(made.list, "allowDevice").mockResolvedValue({ refused: "not_signer", detail: null });
    try {
      expect(await approveAndConfirm(made, asked)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed", message: "list_not_signer" } });
    } finally { refusal.mockRestore(); }
    expect(entriesPlaced(made)).toBe(0);
  });

  test("the person's Decline at this PC of a waiting join drops what this PC kept signed for that device", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    await join(made, phone, { card: cardPair });
    const declined = spyOn(made.list, "declinedHere");
    try {
      const waiting = await ownJoin(made);
      expect(await decide(made, { id: waiting.id, decision: "decline" })).toBe(200);
      expect(declined.mock.calls).toEqual([[phone.key]]);
    } finally { declined.mockRestore(); }
  });

  test("a PC that cannot sign for its list itself (it joined by an invite) says so of a join into the list before anybody approves it here", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    await join(made, phone, { card: cardPair });
    const refusal = spyOn(made.list, "allowRefusal").mockReturnValue("not_signer");
    try { expect(await ownJoin(made)).toMatchObject({ list: true, list_not_signer: true }); } finally { refusal.mockRestore(); }
    expect(await ownJoin(made)).not.toHaveProperty("list_not_signer");
  });

  test("a PC that came in as its account moved, with no key of its own in the list, says that cause, never an invite, here and to the device", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const refusal = spyOn(made.list, "allowRefusal").mockReturnValue("needs_keys");
    const allow = spyOn(made.list, "allowDevice").mockResolvedValue({ refused: "needs_keys", detail: null });
    try {
      const waiting = await ownJoin(made);
      expect(waiting).toMatchObject({ list: true, list_needs_keys: true });
      expect(waiting).not.toHaveProperty("list_not_signer");
      expect(await approveAndConfirm(made, asked)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed", message: "list_needs_keys" } });
    } finally { refusal.mockRestore(); allow.mockRestore(); }
    expect(entriesPlaced(made)).toBe(0);
  });

  test("a key this PC itself keeps out (a block here) is marked so before anybody approves it, and the device hears that cause, not that it was not added", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const gate = spyOn(made.services.devices, "admitsFromList").mockImplementation((key) => key !== phone.key);
    try {
      expect(await ownJoin(made)).toMatchObject({ list: true, list_held: true });
      expect(await approveAndConfirm(made, asked)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed", message: "list_held_here" } });
    } finally { gate.mockRestore(); }
    expect(entriesPlaced(made)).toBe(0);
    expect(made.list.holdsBack(phone.key)).toBe(false);
  });

  test("the challenge names the list this PC follows, and a refusal says which cause it was", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const asked = await join(made, phone, { card: { enc: phone.enc, card: await memberCard(phone, made.account.id) } });
    expect(asked.list).toBe(made.account.id);
    expect(await approveAndConfirm(made, asked)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed", message: "list_not_claimed" } });
  });

  test("a device a person at this PC allows waits no join hold, also when a read let it in a moment before", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    await made.account.addDevice(phone);
    await made.pull();
    expect(made.services.accountRows!.rows().find((row) => row.key === phone.key)).toMatchObject({ state: "hold" });
    expect((await allowed(made, phone, cardPair)).answer).toMatchObject({ type: FrameType.AUTH_OK });
    expect(made.services.accountRows!.rows().find((row) => row.key === phone.key)).toMatchObject({ state: "live" });
    expect(entriesPlaced(made)).toBe(0);
  });

  test("a member's approval signs nothing here: the PC waits a few seconds for the member's entry, and lets the device in by it", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    const waiting = made.list.allowDevice(device, false);
    await made.account.addDevice(phone);
    expect(await waiting).toMatchObject({ allowed: { id: made.account.id, seq: made.account.place.seq } });
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toMatchObject({ by: made.account.first.key });
    const other = await listMember();
    expect(await made.list.allowDevice({ key: other.key, enc: other.enc, card: await memberCard(other, made.account.id), label: "Other" }, false)).toMatchObject({ refused: "not_in_list" });
    expect(entriesPlaced(made)).toBe(0);
  }, 20_000);

  test("a PC the list removed is in no list, and says so before any card is sent", async () => {
    const made = await allowingPc();
    await made.account.remove(made.ownKey);
    await made.pull();
    expect(made.list.allowRefusal()).toBe("not_pinned");
    expect(made.list.canAllow()).toBe(false);
  });
});

describe("a device of the list at a pinned PC, over its own session", () => {
  type Waiting = { id: string; key: string; list?: boolean; choices: string[]; confirmed?: boolean };
  const waitingFor = async (link: Awaited<ReturnType<typeof signedInList>>) => await ask(link, "/api/relay/pairings") as { status: number; body: { pairings?: Waiting[]; error?: { code: string } } };

  test("one the list holds to drive with full power sees the join that waits and allows it: it signs the entry, and the PC lets the newcomer in by that entry", async () => {
    const made = await allowingPc();
    const member = await signedInList(made, made.account.first);
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    await ownJoin(made);
    const seen = await waitingFor(member);
    expect(seen.status).toBe(200);
    expect(seen.body.pairings).toHaveLength(1);
    expect(seen.body.pairings![0]).toMatchObject({ key: phone.key, list: true });
    expect(seen.body.pairings![0]!.choices).toContain(asked.digits);
    const body = { id: seen.body.pairings![0]!.id, decision: "approve", digits: asked.digits };
    const early = await ask(member, "/api/relay/pairing", { method: "POST", body });
    expect([early.status, early.body.error?.code]).toEqual([409, "not_confirmed"]);
    expect((await waitingFor(member)).body.pairings).toHaveLength(1);
    await confirmed(made, asked);
    const ok = await ask(member, "/api/relay/pairing", { method: "POST", body });
    expect([ok.status, ok.body]).toEqual([200, { ok: true, device_id: accountDeviceId(made.serverId, phone.key) }]);
    await made.account.addDevice(phone);
    expect(await asked.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.AUTH_OK, payload: { list: { id: made.account.id, ...made.account.place } } });
    expect(entriesPlaced(made)).toBe(0);
  });

  test("a wrong number from such a device lets nobody in, as from any approver", async () => {
    const made = await allowingPc();
    const member = await signedInList(made, made.account.first);
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    await ownJoin(made);
    const { id } = (await waitingFor(member)).body.pairings![0]!;
    const wrong = asked.digits === "000000" ? "000001" : "000000";
    await confirmed(made, asked);
    const refused = await ask(member, "/api/relay/pairing", { method: "POST", body: { id, decision: "approve", digits: wrong } });
    expect([refused.status, refused.body.error?.code]).toEqual([409, "wrong_digits"]);
    expect(await asked.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed" } });
  });

  test("a device the list holds only to watch, or with bound power, sees no join and allows none: its refusal has a name of its own", async () => {
    const [watcher, borrowed] = [await listMember(), await listMember()];
    const made = await allowingPc(async (account) => {
      await account.addDevice(watcher, { role: "watch", power: "bound" });
      await account.addDevice(borrowed, { role: "drive", power: "bound" });
    });
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const waiting = await ownJoin(made);
    for (const device of [watcher, borrowed]) {
      const link = await signedInList(made, device);
      const seen = await waitingFor(link);
      expect([seen.status, seen.body.error?.code]).toEqual([403, "list_cannot_allow"]);
      for (const body of [{ id: waiting.id, decision: "approve", digits: asked.digits }, { id: waiting.id, decision: "decline" }]) {
        const res = await ask(link, "/api/relay/pairing", { method: "POST", body });
        expect([res.status, res.body.error?.code]).toEqual([403, "list_cannot_allow"]);
      }
    }
    expect((await ownJoin(made)).id).toBe(waiting.id);
  });

  test("the right is read from the list as it stands at the call: a device removed a moment ago has none", async () => {
    const tablet = await listMember();
    const made = await allowingPc(async (account) => { await account.addDevice(tablet); });
    const link = await signedInList(made, tablet);
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    const waiting = await ownJoin(made);
    expect((await waitingFor(link)).status).toBe(200);
    await made.account.remove(tablet.key);
    await made.pull();
    const refused = await ask(link, "/api/relay/pairing", { method: "POST", body: { id: waiting.id, decision: "approve", digits: asked.digits } }).catch(() => null);
    expect(refused === null || refused.status === 403).toBe(true);
    expect((await ownJoin(made)).id).toBe(waiting.id);
  });

  test("a join that brought no card is this PC's own pairing, and no device of the list decides it", async () => {
    const made = await allowingPc();
    const member = await signedInList(made, made.account.first);
    const asked = await join(made, await listMember());
    const waiting = await ownJoin(made);
    expect(waiting.list).toBeUndefined();
    expect((await waitingFor(member)).body.pairings).toEqual([]);
    const refused = await ask(member, "/api/relay/pairing", { method: "POST", body: { id: waiting.id, decision: "approve", digits: asked.digits } });
    expect([refused.status, refused.body.error?.code]).toEqual([404, "relay_pairing_gone"]);
    expect((await ownJoin(made)).id).toBe(waiting.id);
  });
});

describe("a join into the list a member allows from afar, on a pinned PC", () => {
  const waitingFor = async (link: Awaited<ReturnType<typeof signedInList>>) => (await ask(link, "/api/relay/pairings")).body.pairings as { id: string; confirmed?: boolean }[];

  test("the approver is told once the new device confirmed its digits, and signs only then: the PC waits for that entry from the confirm on", async () => {
    const made = await allowingPc();
    const member = await signedInList(made, made.account.first);
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    await ownJoin(made);
    const [waiting] = await waitingFor(member);
    expect(waiting!.confirmed).toBeUndefined();
    await confirmed(made, asked);
    expect((await waitingFor(member))[0]).toMatchObject({ id: waiting!.id, confirmed: true });
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
    expect((await ask(member, "/api/relay/pairing", { method: "POST", body: { id: waiting!.id, decision: "approve", digits: asked.digits } })).status).toBe(200);
    await made.account.addDevice(phone);
    expect(await asked.next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.AUTH_OK, payload: { list: { id: made.account.id, ...made.account.place } } });
    expect(entriesPlaced(made)).toBe(0);
  });

  test("the PC waits half a minute for the member's entry, and no less", () => {
    expect(LIST_MEMBER_WAIT_MS).toBeGreaterThanOrEqual(30_000);
    expect(LIST_ALLOW_MS).toBeGreaterThan(LIST_MEMBER_WAIT_MS);
  });

  test("the last look is a read begun when the wait is over: an entry placed while an earlier read was out is found", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    let held: (() => void) | null = null;
    let reads = 0;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/log") return await forward();
      const answer = await forward();
      if (reads++ === 0) await new Promise<void>((resolve) => { held = resolve; });
      return answer;
    };
    const waiting = made.list.allowDevice(device, false);
    const deadline = performance.now() + 10_000;
    while (held === null) { if (performance.now() > deadline) throw new Error("The PC read no log"); await Bun.sleep(5); }
    await made.account.addDevice(phone);
    expect(await bounded(waiting, MEMBER_WAIT_MS + 300).catch(() => "still waiting")).toBe("still waiting");
    (held as () => void)();
    expect(await waiting).toMatchObject({ allowed: { id: made.account.id } });
  });

  test("a member-approved join reads its entry after the PC's exhausted list budget resets", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    await made.account.addDevice(phone);
    let retryAt: number | null = null;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname !== "/v2/pc/list/log") return await forward();
      retryAt ??= performance.now() + 2_000;
      return performance.now() >= retryAt ? await forward() : logLimited(2);
    };
    expect(await made.list.allowDevice(device, false)).toMatchObject({ allowed: { id: made.account.id } });
  });

  test("member log retry keeps the normal interval when Retry-After is shorter", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    await made.account.addDevice(phone);
    await memberReadClock(async ({ now, advanceTo }) => {
      const reads: number[] = [];
      made.hook.on = async (request, forward) => {
        if (new URL(request.url).pathname !== "/v2/pc/list/log") return await forward();
        reads.push(now());
        return reads.length === 1 ? logLimited(1) : await forward();
      };
      const waiting = made.list.allowDevice(device, false);
      await advanceTo(3_500);
      expect(reads).toEqual([0, 3_000]);
      expect(await waiting).toMatchObject({ allowed: { id: made.account.id } });
    });
  });

  test("member log retry after a throttled final read can still find the entry", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    await memberReadClock(async ({ now, advanceTo }) => {
      const release = deferred<void>();
      const reads: number[] = [];
      made.hook.on = async (request, forward) => {
        if (new URL(request.url).pathname !== "/v2/pc/list/log") return await forward();
        reads.push(now());
        if (reads.length === 2) return logLimited(5);
        if (reads.length === 3) await release.promise;
        return await forward();
      };
      const waiting = made.list.allowDevice(device, false);
      try {
        await advanceTo(1_000);
        await made.account.addDevice(phone);
        await advanceTo(12_000);
      } finally { release.resolve(); await made.list.settled(); }
      await advanceTo(12_100);
      expect(await waiting).toMatchObject({ allowed: { id: made.account.id } });
      expect(reads).toEqual([0, 3_000, 8_000]);
    });
  });

  test("member log retry stops waiting for an unanswered final read by the session deadline", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const device = { key: phone.key, enc: phone.enc, card: await memberCard(phone, made.account.id), label: "Phone" };
    await memberReadClock(async ({ advanceTo }) => {
      const release = deferred<void>();
      let reads = 0;
      made.hook.on = async (request, forward) => {
        if (new URL(request.url).pathname === "/v2/pc/list/log" && ++reads === 2) await release.promise;
        return await forward();
      };
      const answer: { refusal: string | null } = { refusal: null };
      const waiting = made.list.allowDevice(device, false).then((outcome) => { if ("refused" in outcome) answer.refusal = outcome.refused; });
      try {
        await advanceTo(LIST_ALLOW_MS);
        expect(reads).toBe(2);
        expect(answer.refusal).toBe("service_away");
      } finally { release.resolve(); await made.list.settled(); }
      await waiting;
    });
  });

  test("member log retry sends nothing after an in-flight read returns Retry-After past the session deadline", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const device = { key: phone.key, enc: phone.enc, card: await memberCard(phone, made.account.id), label: "Phone" };
    await memberReadClock(async ({ now, advanceTo }) => {
      const release = deferred<void>();
      const reads: number[] = [];
      made.hook.on = async (request, forward) => {
        if (new URL(request.url).pathname !== "/v2/pc/list/log") return await forward();
        reads.push(now());
        if (reads.length === 1) { await release.promise; return logLimited(10); }
        return await forward();
      };
      const waiting = made.list.allowDevice(device, false);
      try { await advanceTo(LIST_ALLOW_MS + 100); }
      finally { release.resolve(); await made.list.settled(); }
      await advanceTo(LIST_ALLOW_MS + 200);
      expect(reads).toEqual([0]);
      expect(await waiting).toMatchObject({ refused: "service_away" });
    });
  });

  test("a join nobody signs for ends as not in the list once that wait is over, and not before", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const began = performance.now();
    expect(await made.list.allowDevice({ key: phone.key, enc: phone.enc, card: await memberCard(phone, made.account.id), label: "Phone" }, false)).toEqual({ refused: "not_in_list", detail: null });
    expect(performance.now() - began).toBeGreaterThanOrEqual(MEMBER_WAIT_MS - 50);
  });

  test("is let in only when an entry of the list lets the device in: this PC signs nothing for it", async () => {
    const made = await allowingPc();
    const phone = await listMember();
    const device = { key: phone.key, enc: phone.enc, card: await memberCard(phone, made.account.id), label: "Phone" };
    expect(await made.list.allowDevice(device, false)).toEqual({ refused: "not_in_list", detail: null });
    expect(entriesPlaced(made)).toBe(0);
    await made.account.addDevice(phone);
    expect(await made.list.allowDevice(device, false)).toEqual({ allowed: { id: made.account.id, ...made.account.place } });
    expect(entriesPlaced(made)).toBe(0);
    expect(made.services.accountRows!.rows().map((row) => [row.key, row.state])).toContainEqual([phone.key, "live"]);
  });
});

describe("review: one place gets at most one signature, existing rows, events, and unpinned guards", () => {
  test("a second Allow while the PC's copy still shows the head the first was signed on signs no new entry for that place", async () => {
    const made = await allowingPc();
    const { device } = await claimed(made);
    const { sent } = hookLostFirstPlacement(made);
    expect("refused" in await made.list.allowDevice(device, true)).toBe(true);
    await made.list.allowDevice(device, true);
    for (const [place, bodies] of bodiesByPlace(sent)) expect({ place, bodies: bodies.size }).toEqual({ place, bodies: 1 });
  }, 30_000);

  test("the same holds for two different devices: the second device's entry is never signed on the place the first already took", async () => {
    const made = await allowingPc();
    const [a, b] = [await claimed(made, "A"), await claimed(made, "B")];
    const { sent } = hookLostFirstPlacement(made);
    await made.list.allowDevice(a.device, true);
    await made.list.allowDevice(b.device, true);
    for (const [place, bodies] of bodiesByPlace(sent)) expect({ place, bodies: bodies.size }).toEqual({ place, bodies: 1 });
  }, 30_000);

  test("a lying account service gets no second signature to show this PC a history the account's list does not hold", async () => {
    const made = await allowingPc();
    const [a, b] = [await claimed(made, "A"), await claimed(made, "B")];
    const { sent, state } = hookLostFirstPlacement(made);
    await made.list.allowDevice(a.device, true);
    await made.list.allowDevice(b.device, true);
    const placeOfA = made.pc.account.accountList(ACCOUNT)!.state.signers[a.phone.key]!.seq;
    const textOfB = sent.find((text) => { const body = readBody(entryFromText(text).body); return body.adds?.key === b.phone.key && body.seq === placeOfA; });
    state.readsDown = false;
    if (textOfB !== undefined) made.pc.account.tamperList(made.account.id, { reader: { server_id: made.serverId }, fork: [textOfB] });
    await made.pull();
    made.list.tick();
    await made.list.settled();
    expect({ a: made.list.role(a.phone.key) ?? null, b: made.list.role(b.phone.key) ?? null, signedOnPlaceOfA: textOfB !== undefined })
      .toEqual({ a: "drive", b: null, signedOnPlaceOfA: false });
  }, 30_000);

  test("a device this PC holds under its account id as watch-only is signed into the list from the own window, and is told its place", async () => {
    const bound = await boundPc();
    const phone = await listMember();
    const id = await pairBeforePin(bound, phone);
    expect(bound.pc.devices.update(id, { role: "watch" })).not.toBeNull();
    const made = await pin(bound);
    const card = await claimKey(made.pc.account, ACCOUNT, made.account.id, phone);
    const { answer } = await allowed(made, phone, { enc: phone.enc, card }, false);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toMatchObject({ as: "device", by: made.ownKey, ended: null });
    expect({ type: answer.type, payload: answer.payload }).toMatchObject({ type: FrameType.AUTH_OK, payload: { list: { id: made.account.id } } });
  }, 30_000);

  test("a device the list holds to drive with full power, signed in with its list key, is told the waiting join on its event socket, and told again once the new device confirmed", async () => {
    const made = await allowingPc();
    const link = await signedInList(made, made.account.first, { websocket: made.pc.app.context.services.core.socketHandlers });
    const socket = link.openSocket();
    await socket.opened;
    socket.send({ type: "machine-events", enabled: true } as never);
    const { phone, cardPair } = await claimed(made);
    const asked = await join(made, phone, { card: cardPair });
    await ownJoin(made);
    expect(((await ask(link, "/api/relay/pairings")).body.pairings as unknown[]).length).toBe(1);
    type Told = { type: string; event?: { type: string; pairings?: { confirmed?: boolean }[] } };
    const joins = (isConfirmed: boolean) => (message: Told) => message.type === "machine-event" && message.event?.type === "remote-pairings"
      && message.event.pairings?.length === 1 && (message.event.pairings[0]!.confirmed === true) === isConfirmed;
    const heard = async (check: (message: Told) => boolean) => {
      const until = performance.now() + 3_000;
      while (performance.now() < until && !socket.messages.some((message) => check(message as unknown as Told))) await Bun.sleep(25);
      return socket.messages.some((message) => check(message as unknown as Told));
    };
    const shown = await heard(joins(false));
    confirmFrame(asked.link);
    const seenConfirmed = await heard(joins(true));
    expect(socket.messages.some((message) => (message as unknown as Told).type === "machine-event")).toBe(true);
    expect({ shown, confirmed: seenConfirmed }).toEqual({ shown: true, confirmed: true });
  }, 40_000);

  test("on a PC that follows no list, a waiting join a member reads gains nothing after the new device's confirm, and no event is sent again", async () => {
    const member = await memberRow(ACCOUNT);
    const made = await pairingPc({ rows: [member.row], server: { accountOpensAll: true } });
    made.account.opensAll = true;
    closes.push(() => made.close());
    await setUpFor(made, ACCOUNT);
    const serverId = made.app.context.services.relay.currentIdentity()!.server_id;
    expect(made.app.context.services.accountList?.pinned() ?? false).toBe(false);
    const asked = await join({ pc: made, serverId }, await listMember(), { features: [PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT] });
    const approver = await signIn(made, member.row.id, member.key);
    if ("error" in approver) throw new Error(`The member was not let in: ${approver.error}`);
    const read = async () => (await ask(approver.link, "/api/relay/pairings")).body.pairings as Record<string, unknown>[];
    const deadline = performance.now() + 5_000;
    while ((await read()).length === 0) { if (performance.now() > deadline) throw new Error("The join was never listed"); await Bun.sleep(20); }
    const before = (await read())[0]!;
    const events: number[] = [];
    const stop = made.app.context.services.relay.approvals.subscribeRemote(() => events.push(1));
    events.length = 0;
    confirmFrame(asked.link);
    const until = performance.now() + 1_000;
    let after = before;
    while (performance.now() < until) { after = (await read())[0] ?? after; await Bun.sleep(25); }
    stop();
    expect(after).toEqual(before);
    expect(events).toHaveLength(0);
  }, 30_000);

  test("GET /api/relay/pairings from an account-joined row of a PC that follows no list answers account_route_denied, as before", async () => {
    const { fixture, device, serverId } = await createListedPc((close) => closes.push(close));
    const ctx: ServerContext = {
      ...fixture.app.context,
      peer: { kind: "relay", device: { id: device.id, label: "Laptop", role: "drive" }, key: device.publicKey, sessionId: "test", serverId },
      timeout() {}, requestIP: () => null, upgrade: () => false,
    };
    expect(fixture.app.context.services.accountList?.pinned() ?? false).toBe(false);
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + JOIN_HOLD_MS);
    try {
      expect(ctx.services.accountRows?.store()?.access(device.id)).toEqual({ ok: true });
      const response = await handleRequest(new Request("https://relay.ovis.invalid/api/relay/pairings", { headers: { "x-herdr-machine": "1" } }), ctx);
      expect(response?.status).toBe(403);
      expect(await response?.json()).toMatchObject({ error: { code: "account_route_denied" } });
    } finally { clock.mockRestore(); }
  }, 30_000);

  test("the session of a join into the list opens no socket either, also where this PC holds a row of its own under that id", async () => {
    const bound = await boundPc();
    const phone = await listMember();
    await pairBeforePin(bound, phone);
    const made = await pin(bound);
    const card = await claimKey(made.pc.account, ACCOUNT, made.account.id, phone);
    const asked = await join(made, phone, { card: { enc: phone.enc, card }, session: { websocket: made.pc.app.context.services.core.socketHandlers } });
    expect((await approveAndConfirm(made, asked)).type).toBe(FrameType.AUTH_OK);
    expect(await asked.link.openSocket("/ws").opened.then(() => "open", () => "refused")).toBe("refused");
  }, 30_000);

  test("a join a member allowed is not let in while this PC itself holds the key back, though the member's entry is in the list", async () => {
    const made = await allowingPc();
    const { phone, device } = await claimed(made);
    await made.account.addDevice(phone);
    await made.pull();
    const admits = spyOn(made.services.devices, "admitsFromList").mockImplementation(() => false);
    try { expect(await made.list.allowDevice(device, false)).toEqual({ refused: "held_here", detail: null }); }
    finally { admits.mockRestore(); }
  }, 30_000);

  test("a join with the pc intent is never taken as a join into the list, whatever it offers", async () => {
    const made = await allowingPc();
    const link = await relayConnection(made.pc, { serverId: made.serverId });
    const welcome = deferred<MuxFrame>();
    link.onFrame = (frame) => { if (frame.type === FrameType.WELCOME && frame.payload.provisional !== true) welcome.resolve(frame); };
    await link.hello([PAIR_SAS_FEATURE, PAIR_INTENT_PC, ACCOUNT_LIST_ALLOW]);
    const answer = await bounded(welcome.promise);
    if (answer.type !== FrameType.WELCOME) throw new Error("no WELCOME");
    expect(answer.payload.features).not.toContain(ACCOUNT_LIST_ALLOW);
  }, 30_000);

  test("a device let in by the list whose entry carries another encryption key is no receipt for this join", async () => {
    const made = await allowingPc();
    const [{ phone, card }, other] = [await claimed(made), await listMember()];
    await made.account.addDevice(phone);
    await made.pull();
    expect(await made.list.allowDevice({ key: phone.key, enc: other.enc, card, label: "Phone" }, false)).toMatchObject({ refused: "not_in_list" });
  }, 30_000);

  test("while the relay refuses new devices, the PC signs nobody into the list", async () => {
    const made = await allowingPc();
    const { phone, cardPair } = await claimed(made);
    let refusing = false;
    const asked = await join(made, phone, { card: cardPair, session: { refuseNewDevice: () => refusing } });
    const waiting = await ownJoin(made);
    expect(await decide(made, { id: waiting.id, decision: "approve" })).toBe(200);
    refusing = true;
    confirmFrame(asked.link);
    const until = performance.now() + 3_000;
    while (performance.now() < until && entriesPlaced(made) === 0) await Bun.sleep(50);
    expect(entriesPlaced(made)).toBe(0);
    expect(made.pc.account.accountList(ACCOUNT)!.state.signers[phone.key]).toBeUndefined();
  }, 30_000);

  test.each([
    ["Revoke all while the entry is being written: the PC left its account, and nothing is placed", (made: Allowing) => made.pc.devices.revokeAll(), null],
    ["the server stops while the entry is being written: nothing is placed after the stop", (made: Allowing) => made.list.stop(), "unavailable"],
  ] as const)("PIN (X3): %s", async (_name, interrupt, expectedRefusal) => {
    const made = await allowingPc();
    const { device } = await claimed(made);
    let triggered = false;
    made.hook.on = async (request, forward) => {
      if (!triggered && new URL(request.url).pathname === "/v2/pc/list/wraps") { triggered = true; interrupt(made); }
      return await forward();
    };
    const outcome = await made.list.allowDevice(device, true);
    expect(triggered).toBe(true);
    if (expectedRefusal) expect(outcome).toMatchObject({ refused: expectedRefusal });
    else expect("refused" in outcome).toBe(true);
    expect(entriesPlaced(made)).toBe(0);
  }, 30_000);

  test("an entry the service takes at the last of the four tries lets the device in", async () => {
    const made = await allowingPc();
    const { device } = await claimed(made);
    let refusals = 0;
    made.hook.on = async (request, forward) => {
      if (new URL(request.url).pathname === "/v2/pc/list/entries" && refusals < 3) { refusals++; return Response.json({ error: { code: "try_again", message: "again" } }, { status: 409 }); }
      return await forward();
    };
    expect(await made.list.allowDevice(device, true)).toMatchObject({ allowed: { id: made.account.id } });
    expect(refusals).toBe(3);
  }, 30_000);

  test("a join asked under this PC's add-me screen is no join a device of the list sees, though it brought a card", () => {
    const approvals = new RelayPairingApprovals();
    expect(approvals.ask("Own screen", "444444", Date.now() + 90_000, { intent: "account", key: "k4", deviceId: "d4", localOnly: true, list: true })).not.toBeNull();
    expect(approvals.listJoins()).toEqual([]);
    approvals.ask("Later", "222222", Date.now() + 90_000, { intent: "account", key: "k2", deviceId: "d2", membersOnly: true, list: true });
    expect(approvals.listJoins().map((j) => j.label)).toEqual(["Later"]);
  });
});
