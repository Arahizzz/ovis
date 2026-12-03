/**
 * A pairing that proves its key and waits for this PC's screen (device-row-states rows S31, T71, T72).
 */
import { expect, test } from "bun:test";
import { pairFingerprint, signPairProof } from "../../shared/pair-fingerprint.ts";
import { bounded } from "../relay/test-helpers.ts";
import { askScreenForKey, KeyProofPairings, type RedeemSeams } from "./key-proof.ts";
import { LocalConfirms } from "./local-confirm.ts";
import { phone, type Phone } from "./pairing.test-helpers.ts";
import { PENDING_PER_CODE, PendingRedemptions } from "./pending.ts";

const SERVER = "0123456789abcdef0123456789abcdef";
const pairReq = (publicKey: string, opts: { label?: string; keyProof?: boolean } = {}) =>
  ({ code: "123456", label: opts.label ?? "Phone", publicKey, how: "code", via: "relay", keyProof: opts.keyProof ?? true }) as const;

function setup(options: { codeOk?: boolean; admitted?: boolean | "throws"; shared?: boolean; live?: () => boolean } = {}) {
  const calls: string[] = [];
  const held = new Set<string>();
  const seams: RedeemSeams = {
    redeemCode: (code, how, key) => {
      calls.push(`redeem ${code} ${how}`);
      if (options.codeOk === false) return { ok: false, reason: "invalid_code" };
      const codeId = options.shared ? code : `use-${calls.length}`;
      held.add(JSON.stringify([codeId, key]));
      return { ok: true, codeId, origin: "pc" };
    },
    releaseRedemption: (codeId, key) => { calls.push(`release ${codeId}`); held.delete(JSON.stringify([codeId, key])); },
    codeLive: () => options.live?.() ?? true,
    admitConfirmed: ({ codeId, key, source }) => {
      calls.push(`admit ${codeId} ${source}`);
      if (options.admitted === "throws") throw new Error("Admission storage failed");
      return options.admitted === false || !held.delete(JSON.stringify([codeId, key])) ? null : { id: "0123456789abcdef", label: "Phone", role: "drive" };
    },
  };
  const pending = new PendingRedemptions({ serverId: SERVER, journalDrop: () => {}, release: (c, k) => seams.releaseRedemption(c, k) });
  const pairings = new KeyProofPairings({ pending, seams });
  return { pairings, pending, calls };
}

function startPair(pairings: KeyProofPairings, dev: Phone, label?: string) {
  const started = pairings.pair(pairReq(dev.spki, { label }));
  if (!("challenge" in started)) throw new Error("Expected a challenge");
  return started;
}

const signProof = (challenge: string, dev: Phone) => signPairProof(SERVER, challenge, dev.spki, dev.keys.privateKey);

async function pairAndProve(pairings: KeyProofPairings, dev: Phone, label?: string) {
  const started = startPair(pairings, dev, label);
  const proved = await pairings.prove(started.session, await signProof(started.challenge, dev));
  if (!("pending" in proved)) throw new Error("Expected a pending proof");
  return { ...started, pending: proved.pending };
}

test("T71: a device that does not offer key-proof-1 is refused unsupported_version, never left waiting", async () => {
  const { pairings, calls } = setup();
  expect(pairings.pair(pairReq((await phone()).spki, { keyProof: false }))).toEqual({ refuse: "unsupported_version" });
  expect(calls).toEqual([]);
});

test("T71: a wrong code is refused before any challenge, and spends the guess", async () => {
  const { pairings, calls } = setup({ codeOk: false });
  expect(pairings.pair(pairReq((await phone()).spki))).toEqual({ refuse: "auth_failed" });
  expect(calls).toEqual(["redeem 123456 code"]);
});

test("T71/T72: the challenge comes after the key is named, the proof makes it wait, and only the screen's approval of that key admits it", async () => {
  const { pairings, calls } = setup();
  const dev = await phone();
  const { session, challenge, pending } = await pairAndProve(pairings, dev);
  const fingerprint = await pairFingerprint(SERVER, challenge, dev.spki);
  expect(pending.fingerprint).toBe(fingerprint);
  const decided = pairings.decision(session);
  expect(pairings.approve(pending.id, "AAAA-BBBB", "screen")).toBeNull();
  expect(pairings.approve(pending.id, fingerprint, "screen")?.id).toBe("0123456789abcdef");
  expect(await bounded(decided)).toEqual({ admitted: { id: "0123456789abcdef", label: "Phone", role: "drive" } });
  expect(calls).toEqual(["redeem 123456 code", "admit use-1 screen"]);
});

test("T71: a proof for a challenge this session was not given, or a second proof, is refused and frees the use", async () => {
  const { pairings, calls } = setup();
  const [dev, stranger] = [await phone(), await phone()];
  const started = startPair(pairings, dev);
  expect(await pairings.prove(started.session, await signProof(started.challenge, stranger))).toEqual({ refuse: "auth_failed" });
  expect(await pairings.prove(started.session, await signProof(started.challenge, dev))).toEqual({ refuse: "auth_failed" });
  expect(await pairings.prove("no-such-session", "x")).toEqual({ refuse: "auth_failed" });
  expect(calls).toEqual(["redeem 123456 code", "release use-1"]);
});

test("T72: a decline or the session leaving ends the wait and gives the use back", async () => {
  const { pairings, calls } = setup();
  const one = await pairAndProve(pairings, await phone(), "Stranger");
  const two = await pairAndProve(pairings, await phone());
  const decided = pairings.decision(one.session);
  pairings.decline(one.pending.id);
  expect(await bounded(decided)).toEqual({ admitted: null });
  pairings.leave(two.session);
  expect(calls.filter(c => c.startsWith("release")).sort()).toEqual(["release use-1", "release use-2"]);
});

test.each([
  ["refusal", false, false],
  ["error", "throws", true],
] as const)("T72: an admission %s resolves the wait without a device", async (_case, admitted, releases) => {
  const { pairings, calls } = setup({ admitted });
  const { session, pending } = await pairAndProve(pairings, await phone());
  const decided = pairings.decision(session);
  expect(pairings.approve(pending.id, pending.fingerprint, "screen")).toBeNull();
  expect(await bounded(decided)).toEqual({ admitted: null });
  if (releases) expect(calls.filter(c => c.startsWith("release "))).toEqual(["release use-1"]);
});

test.each(["named", "waiting"] as const)("T72/S31: another session can still be approved after a %s session leaves their shared reservation", async stage => {
  const { pairings } = setup({ shared: true });
  const dev = await phone();
  const first = startPair(pairings, dev);
  const second = startPair(pairings, dev);
  if (stage === "waiting") expect(await pairings.prove(first.session, await signProof(first.challenge, dev))).toHaveProperty("pending");
  const proved = await pairings.prove(second.session, await signProof(second.challenge, dev));
  if (!("pending" in proved)) throw new Error("Expected the second session to wait");
  const decision = pairings.decision(second.session);
  pairings.leave(first.session);
  pairings.approve(proved.pending.id, proved.pending.fingerprint, "screen");
  expect(await bounded(decision)).toEqual({ admitted: { id: "0123456789abcdef", label: "Phone", role: "drive" } });
});

test("S13-1: a code that runs out while the proof is checked, before its expiry timer ends it, puts nothing on the screen and gives its use back once", async () => {
  let live = true;
  const { pairings, pending, calls } = setup({ live: () => live });
  const dev = await phone();
  const started = startPair(pairings, dev);
  const proving = pairings.prove(started.session, await signProof(started.challenge, dev));
  live = false;
  expect(await proving).toEqual({ refuse: "auth_failed" });
  expect(pending.list()).toEqual([]);
  expect(calls.filter(c => c.startsWith("release"))).toEqual(["release use-1"]);
});

test("S13-1: a key that stopped waiting before the screen is asked (its code ended right after the proof) puts no prompt on the screen", async () => {
  const { pairings, pending } = setup();
  const { pending: entry } = await pairAndProve(pairings, await phone());
  pending.dropCode("use-1");
  const confirms = new LocalConfirms();
  askScreenForKey(confirms, pairings, entry);
  expect(confirms.pending()).toEqual([]);
  expect(pairings.isWaiting(entry.id)).toBe(false);
});

test("S13-1: a session that leaves while its proof is checked ends with nothing waiting", async () => {
  const { pairings, pending } = setup();
  const dev = await phone();
  const started = startPair(pairings, dev);
  const proving = pairings.prove(started.session, await signProof(started.challenge, dev));
  pairings.leave(started.session);
  expect(await proving).toEqual({ refuse: "auth_failed" });
  expect(pending.list()).toEqual([]);
});

test("S13-1: a session that closes right as its proof is published leaves nothing waiting, and the code's five slots stay usable", async () => {
  const { pairings, pending } = setup({ shared: true });
  const dev = await phone();
  const started = startPair(pairings, dev);
  const stop = pending.onChange(() => { stop(); pairings.leave(started.session); });
  expect(await pairings.prove(started.session, await signProof(started.challenge, dev))).toEqual({ refuse: "auth_failed" });
  expect(pending.list()).toEqual([]);
  for (let i = 0; i < PENDING_PER_CODE; i++) {
    expect("session" in pairings.pair(pairReq((await phone()).spki, { label: `Phone ${i}` }))).toBe(true);
  }
});
