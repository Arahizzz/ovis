import { expect, test } from "bun:test";
import {
  RELAY_PASS_EXPIRED, RELAY_PASS_INVALID, RELAY_PASS_LIFETIME_S, RELAY_PASS_REQUIRED, RELAY_PASS_SKEW_S,
  checkRelayPass, importRelayPassKey, parseRelayPass, relayPassAdmitsNewSessions, signRelayPass,
} from "./relay-pass.ts";

const SID = "0123456789abcdef0123456789abcdef";
const NOW = 1_800_000_000;
const INVALID = { ok: false, reason: RELAY_PASS_INVALID } as const;
const encode = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const split = (pass: string) => {
  const [, body, sig] = pass.split(".") as [string, string, string];
  return { body, sig, payload: JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown> };
};

async function issuer(kid = "a1b2c3d4") {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const keys = new Map([[kid, await importRelayPassKey(Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join(""))]]);
  return {
    kid, keys,
    sign: (sid = SID, now = NOW, ttl?: number) => signRelayPass(pair.privateKey, kid, sid, now, ttl),
    signAdmitting: (newSessions: boolean) => signRelayPass(pair.privateKey, kid, SID, NOW, undefined, { newSessions }),
  };
}

test("a v2 pass says whether new client sessions to the PC are allowed; a v1 pass always allows them", async () => {
  const { keys, sign, signAdmitting } = await issuer();
  const base = { kid: "a1b2c3d4", aud: "ovis-relay", sid: SID, iat: NOW, exp: NOW + RELAY_PASS_LIFETIME_S } as const;
  const checks = await Promise.all([signAdmitting(false), signAdmitting(true), sign()].map(async (p) => checkRelayPass(await p, keys, SID, NOW)));
  expect([...checks, checks.map((c) => c.ok && relayPassAdmitsNewSessions(c.payload))])
    .toEqual([{ ok: true, payload: { v: 2, ...base, new: 0 } }, { ok: true, payload: { v: 2, ...base, new: 1 } }, { ok: true, payload: { v: 1, ...base } }, [false, true, true]]);
});

test("a v2 pass whose new-session field was edited does not hold, and only the exact v2 shape parses", async () => {
  const { keys, signAdmitting } = await issuer();
  const { sig, payload } = split(await signAdmitting(false));
  const { new: _new, ...v1 } = payload;
  expect([
    await checkRelayPass(`ovp1.${encode({ ...payload, new: 1 })}.${sig}`, keys, SID, NOW),
    await checkRelayPass(`ovp1.${encode({ ...v1, v: 1 })}.${sig}`, keys, SID, NOW),
  ]).toEqual([INVALID, INVALID]);
  for (const bad of [{ ...payload, new: 2 }, { ...payload, new: true }, { ...payload, new: "0" }, v1, { ...payload, v: 1 }, { ...v1, v: 1, new: 1 }, { ...payload, v: 3 }, { ...payload, extra: 0 }]) {
    expect(parseRelayPass(`ovp1.${encode(bad)}.${sig}`)).toBeNull();
  }
});

test("a pass holds until expiry with skew, enforces max lifetime, and rejects missing/wrong/tampered passes", async () => {
  const { keys, sign } = await issuer(), other = await issuer(), stranger = await issuer("ffffffff");
  const pass = await sign();
  expect(pass.length).toBeLessThan(300);
  expect([
    await checkRelayPass(pass, keys, SID, NOW + 60),
    (await checkRelayPass(pass, keys, SID, NOW - RELAY_PASS_SKEW_S)).ok,
    (await checkRelayPass(pass, keys, SID, NOW + RELAY_PASS_LIFETIME_S + RELAY_PASS_SKEW_S - 1)).ok,
    await checkRelayPass(pass, keys, SID, NOW + RELAY_PASS_LIFETIME_S + RELAY_PASS_SKEW_S),
    await checkRelayPass(await sign(SID, NOW, RELAY_PASS_LIFETIME_S + 1), keys, SID, NOW),
    (await checkRelayPass(await sign(SID, NOW, RELAY_PASS_LIFETIME_S), keys, SID, NOW)).ok,
  ]).toEqual([
    { ok: true, payload: { v: 1, kid: "a1b2c3d4", aud: "ovis-relay", sid: SID, iat: NOW, exp: NOW + RELAY_PASS_LIFETIME_S } },
    true, true, { ok: false, reason: RELAY_PASS_EXPIRED }, INVALID, true,
  ]);
  for (const missing of [null, undefined, ""]) expect(await checkRelayPass(missing, keys, SID, NOW)).toEqual({ ok: false, reason: RELAY_PASS_REQUIRED });
  for (const [p, sid] of [[pass, "f".repeat(32)], [await sign(SID, NOW + RELAY_PASS_SKEW_S + 1), SID], [await stranger.sign(), SID], [await other.sign(), SID]] as const) {
    expect(await checkRelayPass(p, keys, sid, NOW)).toEqual(INVALID);
  }
  const { body, sig, payload } = split(pass);
  const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
  expect([
    (await checkRelayPass(`ovp1.${encode({ ...payload, exp: (payload.exp as number) + 3600 })}.${sig}`, keys, SID, NOW)).ok,
    (await checkRelayPass(`ovp1.${body}.${flipped}`, keys, SID, NOW)).ok,
  ]).toEqual([false, false]);
});

test("only the exact shape parses", async () => {
  const { sign } = await issuer();
  const pass = await sign();
  const { body, sig } = split(pass);
  const base = { v: 1, kid: "a1b2c3d4", aud: "ovis-relay", sid: SID, iat: NOW, exp: NOW + 10 };
  expect(parseRelayPass(pass)).not.toBeNull();
  for (const bad of [
    `ovp2.${body}.${sig}`, `ovp1.${body}`, `ovp1.${body}.${sig}.x`, `ovp1.${body}.${sig.slice(4)}`, `ovp1.${body}+.${sig}`,
    `ovp1.${encode({ ...base, extra: 1 })}.${sig}`, `ovp1.${encode({ ...base, aud: "other" })}.${sig}`,
    `ovp1.${encode({ ...base, exp: NOW })}.${sig}`, `ovp1.${encode({ ...base, sid: "ABC" })}.${sig}`,
    `ovp1.${encode({ ...base, iat: 1.5 })}.${sig}`, `ovp1.${encode([base])}.${sig}`, "x".repeat(600), 42,
  ]) expect(parseRelayPass(bad)).toBeNull();
});
