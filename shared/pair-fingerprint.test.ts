import { expect, test } from "bun:test";
import { exportAccountKey } from "./account-records.ts";
import { pairChallenge, pairFingerprint, pairProofBytes, PAIR_FINGERPRINT_PATTERN, signPairProof, verifyPairProof } from "./pair-fingerprint.ts";

const SERVER = "0123456789abcdef0123456789abcdef";
const OTHER_SERVER = "fedcba9876543210fedcba9876543210";
async function device() {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  return { keys, spki: await exportAccountKey(keys.publicKey) };
}

test("T71: fingerprint format, determinism, sensitivity, length-framing, and challenge randomness", async () => {
  const [phone, other] = await Promise.all([device(), device()]);
  const challenge = pairChallenge(), shown = await pairFingerprint(SERVER, challenge, phone.spki);
  expect(shown).toMatch(PAIR_FINGERPRINT_PATTERN);
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect([await pairFingerprint(SERVER, challenge, phone.spki), pairChallenge() === challenge]).toEqual([shown, false]);
  for (const variant of [
    await pairFingerprint(SERVER, pairChallenge(), phone.spki),
    await pairFingerprint(OTHER_SERVER, challenge, phone.spki),
    await pairFingerprint(SERVER, challenge, other.spki),
  ]) expect(variant).not.toBe(shown);
  expect(await pairFingerprint(SERVER, challenge, "key")).not.toBe(await pairFingerprint(SERVER.slice(0, -1), SERVER.slice(-1) + challenge, "key"));
  expect(pairProofBytes(SERVER, challenge, "key")).not.toEqual(pairProofBytes(SERVER.slice(0, -1), SERVER.slice(-1) + challenge, "key"));
});

test("T72: the proof holds only for the key that signed this PC's challenge", async () => {
  const [phone, stranger] = await Promise.all([device(), device()]);
  const challenge = pairChallenge();
  const proof = await signPairProof(SERVER, challenge, phone.spki, phone.keys.privateKey);
  expect(await Promise.all([
    verifyPairProof(SERVER, challenge, phone.spki, proof),
    verifyPairProof(SERVER, pairChallenge(), phone.spki, proof),
    verifyPairProof(OTHER_SERVER, challenge, phone.spki, proof),
    verifyPairProof(SERVER, challenge, stranger.spki, proof),
    verifyPairProof(SERVER, challenge, phone.spki, "not-a-signature"),
  ])).toEqual([true, false, false, false, false]);
});
