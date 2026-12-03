import { describe, expect, it } from "bun:test";
import { exportPublicKey, generateKeyPair } from "./relay-e2ee.ts";
import { decodeOffer, encodeOffer, validateOffer, type RelayOffer } from "./relay-offer.ts";

const SERVER_ID = "0123456789abcdef0123456789abcdef";
const OTHER_ID = "fedcba9876543210fedcba9876543210";
const APP = "https://ovis.example.ts.net";
const offer = (extra: Partial<RelayOffer> = {}): RelayOffer => ({
  v: 1, server_id: SERVER_ID, server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.example.com", ...extra,
});
const b64url = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const urlWith = (payload: string, id = SERVER_ID): string => `${APP}/s/${id}/#offer=${payload}`;

describe("relay offer", () => {
  it("round-trips through a per-PC URL, handles admission mark, and ignores unknown fields", () => {
    const full = offer({ code: "012345", name: "Home PC é" }), bare = offer(), marked = offer({ code: "012345", admission: 1 }), plain = offer({ code: "012345" });
    const url = encodeOffer(full, `${APP}/`);
    expect([
      url.startsWith(`${APP}/s/${SERVER_ID}/#offer=`), decodeOffer(url), decodeOffer(encodeOffer(bare, APP)),
      validateOffer(marked), decodeOffer(encodeOffer(marked, APP)), "admission" in validateOffer(plain),
      decodeOffer(urlWith(b64url({ ...plain, later: "x" }))),
      decodeOffer(`${APP}/s/${SERVER_ID}/`), decodeOffer(`${APP}/s/${SERVER_ID}/#other=1`),
    ]).toEqual([true, full, bare, marked, marked, false, plain, null, null]);
    for (const admission of [0, 2, "1", true, null]) {
      expect(() => validateOffer({ ...offer(), admission })).toThrow("Invalid offer admission");
      if (admission !== null) expect(() => decodeOffer(urlWith(b64url({ ...offer(), admission })))).toThrow("Invalid offer admission");
    }
  });

  it("throws on malformed payloads, bad field values, over-long values, and mismatched server_id", () => {
    const good = offer(), payload = b64url(good);
    for (const bad of ["", "!!!", "a", b64url("not json"), b64url("[]"), b64url("null"), "A".repeat(5000)]) expect(() => decodeOffer(urlWith(bad))).toThrow();
    for (const value of [
      { ...good, v: 2 }, { ...good, server_id: "ABC" }, { ...good, server_id: 5 }, { ...good, server_public_key: "AAAA" }, { ...good, server_public_key: 7 },
      { ...good, relay: "ws://relay.example.com" }, { ...good, relay: "wss://relay.example.com/path" }, { ...good, relay: "nope" },
      { ...good, code: "12345" }, { ...good, code: 123456 }, { ...good, name: 1 }, { ...good, name: "x".repeat(65) },
    ]) expect(() => decodeOffer(urlWith(b64url(value)))).toThrow();
    expect(() => encodeOffer(offer({ name: "x".repeat(65) }), APP)).toThrow();
    expect(() => decodeOffer(urlWith(payload, OTHER_ID))).toThrow();
    expect(() => decodeOffer(`${APP}/#offer=${payload}`)).toThrow();
    expect(decodeOffer(urlWith(payload))?.server_id).toBe(SERVER_ID);
  });
});
