import { describe, expect, test } from "bun:test";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { answerServerChallenge, deriveServerId, serverChallenge, verifyServerProof, type ProofRoute } from "./relay-server-proof.ts";

// RFC 7748 section 6.1's key pairs; answer matches tweetnacl byte for byte.
const PC_SECRET = hexToBytes("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
const PC_PUBLIC = hexToBytes("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
const RELAY_PUBLIC = "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f";
const SERVER_ID = "13b4d3cd80478aee7464bbce23620d33";
const ROUTE: ProofRoute = { server_id: SERVER_ID, role: "data", connection_id: "c1" };
const CHALLENGE = JSON.stringify({ type: "server_challenge", public_key: RELAY_PUBLIC, nonce: "00".repeat(16) + "ff".repeat(16) });
const EXPECTED_PROOF = JSON.stringify({ type: "server_proof", answer: "7815327bf8e7519097b740be0a1a3e8af10736d77bd9fc7c53e0381d2882e787" });

describe("server proof bytes", () => {
  test("derives server_id, matches fixed/high-bit vectors, and verifies only the matching key and route", () => {
    const { expected, frame } = serverChallenge(PC_PUBLIC, ROUTE);
    const other = PC_SECRET.slice(); other[0]! ^= 0x40;
    expect([
      deriveServerId(PC_PUBLIC),
      answerServerChallenge(CHALLENGE, PC_SECRET, ROUTE),
      answerServerChallenge(CHALLENGE.replace(RELAY_PUBLIC, RELAY_PUBLIC.slice(0, 62) + "cf"), PC_SECRET, ROUTE),
      verifyServerProof(answerServerChallenge(frame, PC_SECRET, ROUTE), expected),
      verifyServerProof(answerServerChallenge(frame, PC_SECRET, { ...ROUTE, connection_id: "c2" }), expected),
      verifyServerProof(answerServerChallenge(frame, other, ROUTE), expected),
    ]).toEqual([SERVER_ID, EXPECTED_PROOF, EXPECTED_PROOF, true, false, false]);
  });

  test.each(["00".repeat(32), "01" + "00".repeat(31)])("a low-order key %s is refused on both sides", (key) => {
    expect(() => serverChallenge(hexToBytes(key), ROUTE)).toThrow("invalid proof public key");
    expect(answerServerChallenge(JSON.stringify({ type: "server_challenge", public_key: key, nonce: bytesToHex(new Uint8Array(32)) }), PC_SECRET, ROUTE)).toBeNull();
  });
});
