/**
 * `ovis add` and `ovis approve` against a real local server (server/index.ts) with devices coming through
 * server/account/pairing.test-helpers.ts.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { accountDeviceId, exportAccountKey } from "../shared/account-records.ts";
import { decodeOffer } from "../shared/relay-offer.ts";
import { channelBinding, importPublicKey } from "../shared/relay-e2ee.ts";
import { FrameType, PAIR_INTENT_ACCOUNT, PAIR_SAS_FEATURE, type MuxFrame } from "../shared/relay-mux.ts";
import { fromBase64Url, pairCommitment, pairDigits, randomPairNonce, toBase64Url } from "../shared/relay-pair-sas.ts";
import { PAIRING_LINK_MS } from "../server/devices.ts";
import { JOIN_HOLD_MS } from "../server/account/join-hold.ts";
import { ask, ended, linkRecord, pairingPc, phone, sendLink, signedInWith, vouchFor, type Pc, type Phone } from "../server/account/pairing.test-helpers.ts";
import { bounded, deferred, relayConnection, TestClock } from "../server/relay/test-helpers.ts";
import { approveJoins, link, type OwnJoin } from "./plugin-link.ts";
import { approveDeviceFromText, createKeyboard, silentLines, TEST_SERVICE } from "./plugin.test-helpers.ts";

const OWNER = "acct_owner";
const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });

const immediateWait = (_ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => { if (signal.aborted) reject(signal.reason); else setTimeout(resolve, 0); });

const pressAdmit = (pc: Pc, serverId: string) => pc.account.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${serverId}/admit`, {
  method: "POST", headers: { authorization: `Bearer ${pc.account.issueToken(OWNER)}`, "content-type": "application/json" }, body: "{}",
}));

async function adding(typed?: (pc: Pc) => void) {
  const made = await pairingPc();
  pcs.push(made);
  const clock = new TestClock();
  made.devices.useClock(clock);
  const stop = new AbortController();
  const out: string[] = [];
  const named: (string | null)[] = [];
  let code: string | null = null, drawn = false, signedIn = false, dead = false;
  let parked: (() => void) | null = null, onPark: (() => void) | null = null;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    if (dead) throw new TypeError("connection refused");
    if (path === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
    if (path === "/api/relay/offer" || path === "/api/relay/code") named.push(req.headers.get("x-ovis-expect-account"));
    const res = await globalThis.fetch(req);
    if (path === "/api/relay/code") typed?.(made);
    if (path === "/api/relay/offer" && res.ok) code = decodeOffer((await res.clone().json() as { url: string }).url)?.code ?? null;
    return res;
  };
  const wait = (_ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    if (!drawn || stop.signal.aborted || dead) { setTimeout(resolve, 0); return; }
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    parked = () => { signal.removeEventListener("abort", abort); resolve(); };
    const told = onPark; onPark = null; told?.();
  });
  const waiting = () => new Promise<void>((resolve) => { if (parked !== null) resolve(); else onPark = resolve; });
  const run = link(["--qr"], {
    origin: `http://127.0.0.1:${made.app.port}`, headers: {}, fetch, accountService: TEST_SERVICE, serviceFetch: made.account.fetch,
    signal: stop.signal, lines: silentLines(), terminal: true, isTty: true, wait,
    out: (text) => {
      out.push(text);
      if (!signedIn && approveDeviceFromText(made.account, text, OWNER)) signedIn = true;
      if (text.includes("Scan this QR code")) drawn = true;
    },
  });
  await bounded(waiting());
  if (code === null) throw new Error(`No QR code was shown: ${out.join("")}`);
  return {
    pc: made, clock, out, named, run, stop, code: code as string,
    text: () => out.join(""),
    async look() {
      const next = parked!; parked = null;
      const again = waiting();
      next();
      await bounded(Promise.race([again, run.then(() => undefined)]));
    },
    die() { dead = true; },
  };
}

async function expectOnlyOwnerJoins(add: Awaited<ReturnType<typeof adding>>, lookBetween: boolean) {
  const signedOut = await signedInWith(add.pc, add.code);
  expect((await ask(signedOut.session, "/api/devices")).body.error?.code).toBe("link_required");
  if (lookBetween) { expect(await add.pc.listed()).toEqual([]); await add.look(); }
  add.clock.advance(PAIRING_LINK_MS);
  if (lookBetween) {
    expect([await ended(signedOut.session), await ended(signedOut.pairing)]).toEqual(["auth_revoked", "auth_revoked"]);
    await add.look();
    expect(add.pc.devices.activePairing()?.code).toBe(add.code);
  } else {
    expect(await ended(signedOut.session)).toBe("auth_revoked");
  }
  const stranger = await signedInWith(add.pc, add.code);
  const refused = await sendLink(stranger.session, await linkRecord(stranger.id, "acct_other", stranger.key));
  expect(refused.body.error?.code).toBe("account_mismatch");
  if (lookBetween) { expect(refused.status).toBe(409); expect(await ended(stranger.session)).toBe("auth_revoked"); await add.look(); }
  expect(await add.pc.listed()).toEqual([]);
  expect(await add.pc.status()).toMatchObject({ account: null, members: 0 });
  if (lookBetween) expect(add.pc.devices.activePairing()?.code).toBe(add.code);
  const key = await phone();
  await vouchFor(add.pc, OWNER, key);
  const owner = await signedInWith(add.pc, add.code, key);
  expect((await sendLink(owner.session, await linkRecord(owner.id, OWNER, owner.key))).status).toBe(200);
  if (lookBetween) await add.look();
  expect(await add.pc.status()).toMatchObject({ account: OWNER, members: 1 });
  return owner;
}

test("the code ovis add shows is made for the account that signed in: only that account joins", async () => {
  const add = await adding();
  expect(add.named).toEqual([OWNER, OWNER]);
  expect(add.text()).not.toContain("older than this command");
  const owner = await expectOnlyOwnerJoins(add, true);
  expect((await add.pc.listed()).map((d) => d.id)).toEqual([owner.id]);
  expect(add.pc.devices.activePairing()).toBeNull();
  if (!add.text().includes(`This PC is in your account (${OWNER})`)) add.stop.abort();
  await bounded(add.run);
  expect((await add.pc.listed()).map((d) => d.id)).toEqual([owner.id]);
});

test("a code ovis add left behind after kill still admits only the account that signed in", async () => {
  const add = await adding();
  add.die();
  add.stop.abort();
  expect(await bounded(add.run)).toBe(1);
  expect(add.text()).toContain("Taking the code back was not confirmed");
  expect(add.pc.devices.activePairing()?.code).toBe(add.code);
  await expectOnlyOwnerJoins(add, false);
});

test("ovis add replaces an interleaving run's code and takes back only its own", async () => {
  let other: { code: string; pairing: { id: string } } | null = null;
  const add = await adding((pc) => { other ??= pc.devices.startAccountPairing(OWNER); });
  expect(add.code).not.toBe(other!.code);
  expect(add.pc.devices.accountPairingState(other!.pairing.id)).toMatchObject({ state: "ended", ended: { why: "replaced" } });
  expect(add.pc.devices.activePairing()?.code).toBe(add.code);
  const theirs = await add.pc.local("/api/devices/pair/cancel", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { id: other!.pairing.id } });
  expect([theirs.status, theirs.body.cancelled]).toEqual([200, false]);
  expect(add.pc.devices.activePairing()?.code).toBe(add.code);
  add.stop.abort();
  expect(await bounded(add.run)).toBe(1);
  expect(add.text()).toContain("The code and the QR code no longer work.");
  expect(add.pc.devices.activePairing()).toBeNull();
});

test("ovis add --account without a terminal takes a device's one-press admission on its own proof", async () => {
  const made = await pairingPc();
  pcs.push(made);
  made.account.opensAll = true;
  const serverId = made.app.context.services.relay.currentIdentity()!.server_id;
  const out: string[] = [], asked: number[] = [];
  let signedIn = false, pressed: Promise<Response> | null = null;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    if (path === "/api/relay" && req.method === "GET") return Response.json({ phase: made.devices.account() === null ? "connecting" : "online", blocked: null });
    const res = await globalThis.fetch(req);
    if (path === "/api/account/one-press") asked.push(res.status);
    return res;
  };
  const code = await bounded(link(["--account", OWNER], {
    origin: `http://127.0.0.1:${made.app.port}`, headers: {}, fetch, accountService: TEST_SERVICE, serviceFetch: made.account.fetch,
    signal: new AbortController().signal, lines: silentLines(), terminal: false, isTty: false, wait: immediateWait,
    out: (text) => {
      out.push(text);
      if (!signedIn && approveDeviceFromText(made.account, text, OWNER)) signedIn = true;
      if (text.includes("press Add for")) pressed = pressAdmit(made, serverId);
    },
  }));
  expect([(await pressed!)?.status, code]).toEqual([200, 0]);
  expect(out.join("")).toContain(`Ovis account ${OWNER.slice(0, 12)} (signed in with GitHub) is the one --account names.`);
  expect(out.join("")).not.toContain("\x1b");
  expect(out.join("")).toContain("Added. Open ");
  expect(asked[0]).toBe(400);
  expect(asked.slice(1, -1).every((s) => s === 404)).toBe(true);
  expect(asked.at(-1)).toBe(200);
  expect(made.devices.account()).toBe(OWNER);
  expect(made.account.pcs(OWNER).map((e) => [e.server_id, e.listed_by_device])).toEqual([[serverId, false]]);
});

async function firstJoin(pc: Pc, device: Phone) {
  const session = await relayConnection(pc);
  const frames: MuxFrame[] = [];
  let heard: (() => void) | undefined;
  session.onFrame = (frame) => { frames.push(frame); heard?.(); };
  const next = async (type: number): Promise<MuxFrame> => {
    for (;;) {
      const idx = frames.findIndex((f) => f.type === type || f.type === FrameType.SESSION_ERROR);
      if (idx >= 0) return frames.splice(idx, 1)[0]!;
      const arrived = deferred<void>();
      heard = arrived.resolve;
      await bounded(arrived.promise);
    }
  };
  await session.hello([PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT]);
  const binding = channelBinding(session.channel);
  if (!binding) throw new Error("No channel binding");
  const nonce = randomPairNonce();
  session.mux.sendSession({
    type: FrameType.PAIR_REQUEST, flags: 0, stream_id: 0,
    payload: { label: "Android · Chrome", public_key: device.spki, commitment: toBase64Url(pairCommitment(binding, device.spki, nonce)) },
  });
  const challenge = await next(FrameType.PAIR_CHALLENGE);
  if (challenge.type !== FrameType.PAIR_CHALLENGE) throw new Error(`The join was refused: ${JSON.stringify(challenge.payload)}`);
  session.mux.sendSession({ type: FrameType.PAIR_REVEAL, flags: 0, stream_id: 0, payload: { nonce: toBase64Url(nonce) } });
  return {
    next,
    approveOn: challenge.payload.approve_on as string | undefined,
    digits: pairDigits(binding, device.spki, nonce, fromBase64Url(challenge.payload.nonce)),
    confirm: () => session.mux.sendSession({ type: FrameType.PAIR_CONFIRM, flags: 0, stream_id: 0, payload: { confirmed: true } }),
  };
}

function joinWaiting(pc: Pc): Promise<void> {
  const approvals = pc.app.context.services.relay.approvals;
  const found = deferred<void>();
  const stop = approvals.subscribe(() => { if (approvals.ownJoins().length > 0) found.resolve(); });
  if (approvals.ownJoins().length > 0) found.resolve();
  return bounded(found.promise).finally(stop);
}

async function addedAtTerminal(made: Pc) {
  made.account.opensAll = true;
  const serverId = made.app.context.services.relay.currentIdentity()!.server_id;
  const keys = createKeyboard();
  const out: string[] = [];
  let signedIn = false, skew = 0;
  const watching = deferred<void>(), asked = deferred<string>();
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === "/api/relay" && req.method === "GET") return Response.json({ phase: made.devices.account() === null ? "connecting" : "online", blocked: null });
    return await globalThis.fetch(req);
  };
  const run = link(["--account", OWNER], {
    origin: `http://127.0.0.1:${made.app.port}`, headers: {}, fetch, accountService: TEST_SERVICE, serviceFetch: made.account.fetch,
    signal: new AbortController().signal, lines: keys.lines, discard: keys.discard, terminal: true, isTty: true,
    now: () => Date.now() + skew, wait: immediateWait,
    out: (text) => {
      out.push(text);
      if (!signedIn && approveDeviceFromText(made.account, text, OWNER)) signedIn = true;
      if (text.includes("press Add for")) void pressAdmit(made, serverId);
      if (text.includes("If the phone shows six digits, type them here")) watching.resolve();
      if (text.includes("asks to open this PC")) asked.resolve(text);
    },
  });
  await bounded(watching.promise);
  expect(made.devices.account()).toBe(OWNER);
  return { run, serverId, asked: asked.promise, text: () => out.join(""), type: (line: string) => { skew += 2_000; keys.type(line); } };
}

test("ovis add at a terminal watches for a first join and lets it in with six digits", async () => {
  const made = await pairingPc({ server: { accountOpensAll: true, platform: "linux" } });
  pcs.push(made);
  const add = await addedAtTerminal(made);
  expect(made.devices.hasAccountApprover()).toBe(false);
  const device = await phone();
  await vouchFor(made, OWNER, device);
  const waiting = joinWaiting(made);
  const join = await firstJoin(made, device);
  expect(join.approveOn).toBe("linux");
  await waiting;
  const question = await bounded(add.asked);
  expect(question).toContain("Android · Chrome asks to open this PC (from Ovis account acct_owner,");
  expect(question).not.toContain(join.digits.slice(3));
  join.confirm();
  add.type(join.digits);
  expect(await bounded(add.run)).toBe(0);
  expect(add.text()).toContain("Android · Chrome is let in; it opens this PC in a moment.\n");
  expect((await join.next(FrameType.AUTH_OK)).type).toBe(FrameType.AUTH_OK);
  expect(made.devices.hasKey(device.spki)).toBe(true);
});

test("ovis add at a terminal ends its watch when a known account-list device signs in", async () => {
  const made = await pairingPc({ server: { accountOpensAll: true, platform: "linux" } });
  pcs.push(made);
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = await exportAccountKey(keys.publicKey);
  made.account.registerDevice(OWNER, publicKey, "Pixel");
  const add = await addedAtTerminal(made);
  const id = accountDeviceId(add.serverId, publicKey);
  expect((await made.listed()).find((row) => row.id === id)).toMatchObject({ through_account: true, last_seen_at: null });
  const realNow = Date.now.bind(Date);
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + JOIN_HOLD_MS);
  try {
    const session = await relayConnection(made, { serverId: add.serverId });
    await session.auth({ keys, publicKey, id });
    expect(await bounded(add.run)).toBe(0);
  } finally { clock.mockRestore(); }
  expect(add.text()).toContain("Pixel can open this PC now: it got in through your account. If your phone asks for six digits when you open ");
  expect(add.text()).not.toContain("asks to open this PC");
});

async function addedPc(): Promise<Pc> {
  const made = await pairingPc({ server: { accountOpensAll: true, platform: "linux" } });
  pcs.push(made);
  made.account.opensAll = true;
  const identity = made.app.context.services.relay.currentIdentity()!;
  const named = await made.local("/api/account/relay-account", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { account: OWNER } });
  if (named.status !== 204) throw new Error(`The account was not named: ${named.status} ${JSON.stringify(named.body)}`);
  const token = made.account.issueToken(OWNER, { twoStep: true });
  const call = (path: string, method: string) => made.account.fetch(new Request(`${TEST_SERVICE}${path}`, {
    method, headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(method === "PUT" ? { label: "PC", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.ovis.sh" } : {}),
  }));
  await call(`/v1/pcs/${identity.server_id}`, "PUT");
  await call(`/v1/pcs/${identity.server_id}/admit`, "POST");
  const pressed = await made.local("/api/account/one-press", { method: "POST", headers: { "x-herdr-machine": "1", "x-herdr-update": "1" }, body: { account: OWNER } });
  if (pressed.status !== 200) throw new Error(`The PC was not added: ${pressed.status} ${JSON.stringify(pressed.body)}`);
  expect(made.devices.hasAccountApprover()).toBe(false);
  return made;
}

async function approving(pc: Pc, answer: (said: string, type: (line: string) => void) => void) {
  const base = `http://127.0.0.1:${pc.app.port}`;
  const headers = { "content-type": "application/json", "x-herdr-machine": "1", "x-herdr-update": "1", origin: base };
  const { joins } = await (await fetch(`${base}/api/relay/joins`, { headers })).json() as { joins: OwnJoin[] };
  const keys = createKeyboard();
  let at = Date.now();
  const out: string[] = [];
  const code = await approveJoins(joins, {
    account: OWNER, lines: keys.lines, discard: keys.discard, terminal: true, signal: new AbortController().signal, now: () => at,
    out: (text) => { out.push(text); answer(text, (line) => { setTimeout(() => { at += 2_000; keys.type(line); }, 0); }); },
    approve: async (id, digits) => {
      const typed = await fetch(`${base}/api/relay/join`, { method: "POST", headers, body: JSON.stringify({ id, digits }) });
      if (typed.ok) return "approved";
      const code = ((await typed.json()) as { error?: { code?: string } }).error?.code;
      return code === "wrong_digits" ? "wrong_digits" : code === "relay_pairing_gone" ? "gone" : "away";
    },
  });
  return { code, joins, text: out.join("") };
}

test("ovis approve lets in a first join with six digits, ends on wrong digits, and leaves waiting on Enter", async () => {
  const pc = await addedPc();
  const device = await phone();
  await vouchFor(pc, OWNER, device);
  let waiting = joinWaiting(pc);
  const left = await firstJoin(pc, device);
  await waiting;
  const skip = await approving(pc, (said, type) => { if (said.includes("press Enter to skip")) type(""); });
  expect([skip.joins.length, skip.joins[0]!.digits]).toEqual([1, left.digits]);
  expect(skip.text).toContain("Android · Chrome asks to open this PC (from Ovis account acct_owner,");
  expect(skip.text).not.toContain(left.digits.slice(3));
  expect(skip.text).toContain("Android · Chrome is left waiting until its time runs out.\n");
  expect(pc.app.context.services.relay.approvals.ownJoins()).toHaveLength(1);

  const wrong = left.digits === "000000" ? "111111" : "000000";
  const refused = await approving(pc, (said, type) => { if (said.includes("press Enter to skip")) type(wrong); });
  expect(refused.text).toContain("That is not the number Android · Chrome shows, so it was not let in.");
  const endFrame = await left.next(FrameType.AUTH_OK);
  expect(endFrame.type === FrameType.SESSION_ERROR ? endFrame.payload.code : endFrame.type).toBe("auth_failed");
  expect(pc.devices.hasKey(device.spki)).toBe(false);
  expect(pc.app.context.services.relay.approvals.ownJoins()).toEqual([]);

  waiting = joinWaiting(pc);
  const join = await firstJoin(pc, device);
  await waiting;
  join.confirm();
  const approved = await approving(pc, (said, type) => { if (said.includes("press Enter to skip")) type(join.digits); });
  expect(approved.code).toBe(0);
  expect(approved.text).toContain("Android · Chrome is let in; it opens this PC in a moment.\n");
  expect((await join.next(FrameType.AUTH_OK)).type).toBe(FrameType.AUTH_OK);
  expect(pc.devices.hasKey(device.spki)).toBe(true);
});
