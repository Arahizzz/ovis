import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stubGlobals } from "./fs-test-helpers.ts";
import { JOIN_LINE_MAX_CHARS, JOIN_LINE_PREFIX, JoinLineError, inviteRedeemBytes, isServiceOrigin, newInvite, readJoinLine, verifyInviteRedeem, writeJoinLine, type JoinLine, type JoinLineReader, type JoinLineReason } from "./pc-invite.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const SERVICE = "https://accounts.ovis.test";
const ACCOUNT = "TEST-ONLY-account";
const LIST = "0f484e9226ad290aaac6dea9244aced4e2b7b97297ecd8d52d437a57c33e5383";
const DIR = join(import.meta.dir, "pc-invite-vectors", "join");
const READER: JoinLineReader = { service: SERVICE };
const MACHINE = { server_id: "5f1d0c2e9ab34c7781e6f0a2b3c4d5e6", public_key: "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f", challenge_id: "00112233445566778899aabbccddeeff" };
const signsForItsKey = async (read: JoinLine) => await verifyInviteRedeem({ account: read.account, ...MACHINE }, await read.signRedeem(MACHINE), read.key);

interface KeyPair { readonly pkcs8: string; readonly spki: string }
interface JoinVector {
  readonly name: string;
  readonly keys: Readonly<Record<string, KeyPair>>;
  readonly line: string;
  readonly reader?: { readonly service: string; readonly follows_lists: boolean };
  readonly expect: { readonly service: string; readonly account: string; readonly list: string | null; readonly key: string } | { readonly stops: { readonly code: "line_malformed"; readonly reason: JoinLineReason } };
}
const vectors = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(DIR, f), "utf8")) as JoinVector);
const vectorOf = (name: string) => { const v = vectors.find((c) => c.name === name); if (!v) throw new Error(`missing vector ${name}`); return v; };
const good = vectorOf("join-line-no-list"), listed = vectorOf("join-line");
const inviteKeys = good.keys["TEST-ONLY-invite"]!;
const parseJson = JSON.parse.bind(JSON) as (text: string) => unknown;

const importInvite = (extractable: boolean) => crypto.subtle.importKey("pkcs8", fromBase64Url(inviteKeys.pkcs8) as Uint8Array<ArrayBuffer>, P256, extractable, ["sign"]);
const encode = (json: string) => `${JOIN_LINE_PREFIX}${toBase64Url(new TextEncoder().encode(json))}`;
const lineWith = (secret: string, service = SERVICE, account = ACCOUNT, list = "") => encode(`{"v":1,"service":"${service}","account":"${account}","list":"${list}","secret":"${secret}"}`);
const secretOf = (line: string) => (JSON.parse(new TextDecoder().decode(fromBase64Url(line.slice(JOIN_LINE_PREFIX.length)))) as { secret: string }).secret;
const withoutPoint = (d: Uint8Array) => Uint8Array.from([0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20, ...d]);

function shownBy(error: Error): string {
  const fields = Object.getOwnPropertyNames(error).map((name) => String((error as unknown as Record<string, unknown>)[name]));
  return [error.name, error.message, String(error.stack ?? ""), String(error.cause ?? ""), JSON.stringify({ ...error }), ...fields].join("\n");
}
function unescaped(token: string): string {
  try { const v = parseJson(token); if (typeof v === "string") return v; } catch { /* malformed fixture */ }
  return token.length > 1 && token.endsWith('"') ? token.slice(1, -1) : token.slice(1);
}
function privateTexts(line: string, keys: Readonly<Record<string, KeyPair>> = {}): [string, string][] {
  const at = line.indexOf(JOIN_LINE_PREFIX);
  const payload = at >= 0 ? line.slice(at + JOIN_LINE_PREFIX.length) : line;
  const decoded = Buffer.from(payload.slice(payload.lastIndexOf(":") + 1), "base64url").toString("utf8");
  const members = [...decoded.matchAll(/"(secret|service|account|list)"\s*:\s*("(?:[^"\\]|\\.)*"?)/g)].map((m, i): [string, string] => [`${m[1]} ${i}`, unescaped(m[2] ?? "")]);
  return [["payload", payload], ...members, ...Object.entries(keys).map(([n, p]): [string, string] => [n, p.pkcs8])];
}
function leaksOf(error: Error, texts: readonly [string, string][]): string[] {
  const shown = shownBy(error), leaks: string[] = [];
  for (const [name, text] of texts) {
    const tried = new Set<string>();
    for (let i = 0; i + 12 <= text.length; i++) {
      const w = text.slice(i, i + 12);
      if (tried.has(w)) continue;
      tried.add(w);
      if (shown.includes(w)) leaks.push(`${name} at ${i}`);
    }
  }
  return leaks;
}
function expectNothingShown(error: JoinLineError, texts: readonly [string, string][]): void {
  expect([leaksOf(error, texts), Object.keys(error).sort(), error.cause]).toEqual([[], ["code", "name", "reason"], undefined]);
}
async function refusal(line: string, keys: Readonly<Record<string, KeyPair>> = good.keys, reader: JoinLineReader = READER): Promise<JoinLineError | null> {
  try { await readJoinLine(line, reader); } catch (e) {
    if (!(e instanceof JoinLineError)) throw e;
    expectNothingShown(e, privateTexts(line, keys));
    return e;
  }
  return null;
}
async function writerReason(service: string, list: string | null, key: CryptoKey, settled?: () => void, account = ACCOUNT): Promise<JoinLineReason | "none"> {
  try { await writeJoinLine(service, account, list, key).finally(settled); } catch (e) {
    if (!(e instanceof JoinLineError)) throw e;
    const d = key.extractable ? ((await crypto.subtle.exportKey("jwk", key)).d ?? "") : "";
    expectNothingShown(e, [...privateTexts(good.line, good.keys), ["d", d], ["service", service], ["account", account], ["list", list ?? ""]]);
    return e.reason;
  }
  return "none";
}
async function withOtherPkcs8<T>(fn: () => Promise<T>): Promise<T> {
  const original = crypto.subtle.exportKey.bind(crypto.subtle) as (format: KeyFormat, key: CryptoKey) => Promise<ArrayBuffer | JsonWebKey>;
  const spy = spyOn(crypto.subtle, "exportKey").mockImplementation((async (format: KeyFormat, key: CryptoKey) => {
    if (format !== "pkcs8") return original(format, key);
    return withoutPoint(fromBase64Url(((await original("jwk", key)) as JsonWebKey).d ?? "")).buffer;
  }) as typeof crypto.subtle.exportKey);
  try { return await fn(); } finally { spy.mockRestore(); }
}

describe("the vectors of join/", () => {
  test("names: the good lines and every refusal reason the line format defines, none missing", () => {
    expect(vectors.map((v) => v.name)).toEqual(["account-64", "account-65", "account-empty", "account-missing", "account-number",
      "account-outside-alphabet", "join-line-no-list", "join-line", "json-escape", "json-not-an-object", "json-not-utf8", "json-white-space",
      "line-1026", "line-no-prefix", "line-outside-alphabet", "line-padded", "line-prefix-version-2", "line-second-spelling", "list-63", "list-not-a-hash", "list-null",
      "member-extra", "member-missing", "member-twice", "members-other-order", "reader-no-lists-no-list", "reader-no-lists", "reader-other-port", "reader-other-service",
      "reader-service-with-path", "secret-139-bytes", "secret-no-public-key", "secret-not-base64url", "secret-other-curve", "secret-other-point", "secret-scalar-0",
      "secret-scalar-n", "service-default-port", "service-http", "service-path", "service-trailing-slash", "service-uppercase-host", "v-1-0", "v-2", "v-string"]);
    expect(vectors.filter((v) => !("stops" in v.expect) && v.expect.list === null).map((v) => v.name)).toEqual(["join-line-no-list", "reader-no-lists-no-list"]);
    expect(vectors.filter((v) => !("stops" in v.expect) && v.expect.list !== null).map((v) => v.name)).toEqual(["account-64", "join-line", "reader-service-with-path"]);
    expect([...new Set(vectors.flatMap((v) => ("stops" in v.expect ? [v.expect.stops.reason] : [])))].sort())
      .toEqual(["account", "base64url", "json", "length", "list", "members", "needs_lists", "not_one_form", "other_service", "prefix", "scalar", "secret", "service", "version"]);
    for (const v of vectors) expect(Object.keys(v.keys).every((n) => n.startsWith("TEST-ONLY-"))).toBe(true);
  });

  test.each(vectors.map((v) => [v.name, v] as const))("%s", async (_name, vector) => {
    const { expect: want } = vector;
    const reader = vector.reader === undefined ? READER : { service: vector.reader.service };
    const line = vector.name === "secret-other-point" ? lineWith(secretOf(vector.line)) : vector.line;
    if ("stops" in want || want.list !== null) {
      const error = await refusal(line, vector.keys, reader);
      expect([error?.code, error?.reason]).toEqual(["line_malformed", "stops" in want ? want.stops.reason : "needs_lists"]);
      return;
    }
    const read = await readJoinLine(vector.line, reader);
    expect(want).toEqual({ service: read.service, account: read.account, list: null, key: read.key });
    expect(await signsForItsKey(read)).toBe(true);
  });

  test("the good lines are written again byte for byte, whatever form PKCS8 exports in", async () => {
    const key = await importInvite(true);
    expect([await writeJoinLine(SERVICE, ACCOUNT, null, key), await writeJoinLine(SERVICE, ACCOUNT, LIST, key)]).toEqual([good.line, listed.line]);
    await withOtherPkcs8(async () => {
      expect(new Uint8Array(await crypto.subtle.exportKey("pkcs8", key)).length).toBe(67);
      expect(await writeJoinLine(SERVICE, ACCOUNT, null, key)).toBe(good.line);
    });
  });
});

describe("writing a line and making invites", () => {
  test("round-trips fresh keys, canonical 138-byte PKCS8, no-list lines, and newInvite()", async () => {
    const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
    const line = await writeJoinLine(SERVICE, ACCOUNT, null, pair.privateKey);
    const read = await readJoinLine(line, READER);
    expect([read.service, read.account, read.key]).toEqual([SERVICE, ACCOUNT, toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)))]);
    const sig = fromBase64Url(await read.signRedeem(MACHINE));
    expect(await crypto.subtle.verify(SIGN, pair.publicKey, sig as Uint8Array<ArrayBuffer>, inviteRedeemBytes({ account: ACCOUNT, ...MACHINE }))).toBe(true);

    const fixed = fromBase64Url(inviteKeys.pkcs8);
    await withOtherPkcs8(async () => {
      for (let i = 0; i < 20; i++) {
        const p = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
        const l = await writeJoinLine(SERVICE, ACCOUNT, LIST, p.privateKey);
        const jwk = await crypto.subtle.exportKey("jwk", p.privateKey);
        const part = (v: string | undefined) => [...fromBase64Url(v ?? "")];
        expect(secretOf(l)).toBe(toBase64Url(Uint8Array.from([...fixed.subarray(0, 36), ...part(jwk.d), ...fixed.subarray(68, 74), ...part(jwk.x), ...part(jwk.y)])));
      }
    });

    const noList = await writeJoinLine(SERVICE, ACCOUNT, null, await importInvite(true));
    expect(noList).toBe(good.line);
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(noList.slice(JOIN_LINE_PREFIX.length))))).toEqual({ v: 1, service: SERVICE, account: ACCOUNT, list: "", secret: inviteKeys.pkcs8 });
    const readNoList = await readJoinLine(noList, READER);
    expect({ service: readNoList.service, account: readNoList.account, key: readNoList.key }).toEqual({ service: SERVICE, account: ACCOUNT, key: inviteKeys.spki });

    const invite = await newInvite(SERVICE, ACCOUNT, null);
    expect(Object.keys(invite).sort()).toEqual(["key", "line"]);
    const readInv = await readJoinLine(invite.line, READER);
    expect({ service: readInv.service, account: readInv.account, key: readInv.key }).toEqual({ service: SERVICE, account: ACCOUNT, key: invite.key });
    expect(await signsForItsKey(readInv)).toBe(true);
    expect((await refusal((await newInvite(SERVICE, ACCOUNT, LIST)).line, {}))?.reason).toBe("needs_lists");

    const keys = new Set<string>();
    for (let i = 0; i < 20; i++) keys.add((await newInvite(SERVICE, ACCOUNT, null)).key);
    expect(keys.size).toBe(20);
    const invReason = async (s: string, a: string, l: string | null) => newInvite(s, a, l).then(() => "none", (e) => { if (e instanceof JoinLineError) return e.reason; throw e; });
    expect([await invReason("http://accounts.ovis.test", ACCOUNT, null), await invReason(SERVICE, "", null), await invReason(SERVICE, ACCOUNT, "")]).toEqual(["service", "account", "list"]);
  });

  test("refuses invalid accounts, lists, services, non-extractable/wrong-curve/malformed-JWK keys", async () => {
    const key = await importInvite(true);
    for (const account of ["", "a".repeat(65), "TEST-ONLY.account", "TEST ONLY", "계정", `${ACCOUNT}\n`]) expect(await writerReason(SERVICE, LIST, key, undefined, account)).toBe("account");
    for (const account of ["a", "a".repeat(64), "A-Z_a-z_0-9"]) expect(await writerReason(SERVICE, LIST, key, undefined, account)).toBe("none");
    for (const list of ["", LIST.toUpperCase(), `${LIST}0`, LIST.slice(1)]) expect(await writerReason(SERVICE, list, key)).toBe("list");
    expect(await writerReason("http://accounts.ovis.test", "", key, undefined, "")).toBe("account");
    expect([await writerReason("http://accounts.ovis.test", LIST, key), await writerReason(`${SERVICE}/`, LIST, key)]).toEqual(["service", "service"]);
    expect(await writerReason(SERVICE, LIST, await importInvite(false))).toBe("not_extractable");
    const p384 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign"]);
    expect(await writerReason(SERVICE, LIST, p384.privateKey)).toBe("secret");
    const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
    expect(await writerReason(SERVICE, LIST, pair.publicKey)).toBe("secret");

    const jwk = await crypto.subtle.exportKey("jwk", key), d = fromBase64Url(jwk.d ?? "");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", x = jwk.x ?? "";
    const nonCanonical = `${x.slice(0, -1)}${alphabet[alphabet.indexOf(x.slice(-1)) ^ 1]}`;
    for (const other of [{ d: toBase64Url(d.subarray(1)) }, { d: toBase64Url(Uint8Array.from([1, ...d])) }, { x: nonCanonical }, { y: undefined }, { crv: "P-384" }, { crv: "secp256k1" }, { kty: "OKP" }]) {
      const spy = spyOn(crypto.subtle, "exportKey").mockImplementation((async (): Promise<JsonWebKey | ArrayBuffer> => ({ ...jwk, ...other })) as typeof crypto.subtle.exportKey);
      try { expect(await writerReason(SERVICE, LIST, key)).toBe("secret"); } finally { spy.mockRestore(); }
    }
  });
});

describe("reading a line, caller bounds, secret form, length, scalar, and WebCrypto faults", () => {
  test("rejects minimal malformed inputs and validates isServiceOrigin", async () => {
    for (const [line, reason] of [
      ["", "prefix"], [JOIN_LINE_PREFIX, "base64url"], [`${JOIN_LINE_PREFIX}A`, "base64url"], [`${good.line}\n`, "base64url"],
      [` ${good.line}`, "prefix"], [encode("{}"), "members"],
      [encode(`{"v":1,"service":"${SERVICE}","list":"${LIST}","secret":"${inviteKeys.pkcs8}"}`), "members"],
      [encode(`{"v":1,"account":"${ACCOUNT}","service":"${SERVICE}","list":"${LIST}","secret":"${inviteKeys.pkcs8}"}`), "not_one_form"],
      [encode("null"), "json"], [encode("v=1"), "json"], [encode('"x"'), "json"],
    ] as [string, JoinLineReason][]) expect((await refusal(line))?.reason).toBe(reason);

    expect([isServiceOrigin(SERVICE), isServiceOrigin("https://accounts.ovis.test:8443")]).toEqual([true, true]);
    for (const bad of ["", "accounts.ovis.test", "http://accounts.ovis.test", `${SERVICE}/`, `${SERVICE}:443`, "https://Accounts.ovis.test", `${SERVICE}/v2`, `${SERVICE}?a`, `${SERVICE}#a`, "https://user@accounts.ovis.test", " https://accounts.ovis.test"]) {
      expect(isServiceOrigin(bad)).toBe(false);
    }
  });

  test("enforces caller origin, refusal precedence, frozen reader result, and redeem scoping", async () => {
    for (const service of ["https://other.ovis.test", "https://accounts.ovis.test:8443", "https://accounts.ovis.test.evil.example", "https://account.ovis.test", "http://accounts.ovis.test", "accounts.ovis.test", "", "off", undefined, null, 1, {}]) {
      expect((await refusal(good.line, good.keys, { service: service as unknown as string }))?.reason).toBe("other_service");
    }
    for (const service of [SERVICE, `${SERVICE}/`, `${SERVICE}/v1?x#y`, `${SERVICE}:443`, "https://Accounts.Ovis.Test"]) {
      expect((await readJoinLine(good.line, { service })).service).toBe(SERVICE);
    }
    expect([(await refusal(listed.line, listed.keys))?.reason, (await readJoinLine(good.line, READER)).key, (await refusal(listed.line, listed.keys, { service: "https://other.ovis.test" }))?.reason, (await refusal(`${listed.line}=`, listed.keys, { service: "https://other.ovis.test" }))?.reason])
      .toEqual(["needs_lists", inviteKeys.spki, "other_service", "base64url"]);

    const importKey = spyOn(crypto.subtle, "importKey");
    try {
      expect([(await refusal(good.line, good.keys, { service: "https://other.ovis.test" }))?.reason, (await refusal(listed.line, listed.keys))?.reason]).toEqual(["other_service", "needs_lists"]);
      expect(importKey).not.toHaveBeenCalled();
    } finally { importKey.mockRestore(); }

    const read = await readJoinLine(good.line, READER);
    expect([Object.keys(read).sort(), Object.isFrozen(read)]).toEqual([["account", "key", "service", "signRedeem"], true]);
    const sig = await read.signRedeem({ ...MACHINE, account: "TEST-ONLY-other-account" } as typeof MACHINE);
    expect([await verifyInviteRedeem({ account: ACCOUNT, ...MACHINE }, sig, read.key), await verifyInviteRedeem({ account: "TEST-ONLY-other-account", ...MACHINE }, sig, read.key)]).toEqual([true, false]);
    await expect(read.signRedeem({ ...MACHINE, challenge_id: "x" })).rejects.toMatchObject({ code: "redeem_malformed" });
  });

  test("checks the 138-byte secret form before importKey and rejects mismatched points even if importKey ignores them", async () => {
    const fixedChanged = fromBase64Url(inviteKeys.pkcs8); fixedChanged[69] = 0x45;
    const tagChanged = fromBase64Url(inviteKeys.pkcs8); tagChanged[0] = 0x31;
    const importSpy = spyOn(crypto.subtle, "importKey");
    try {
      for (const line of [
        ...["secret-139-bytes", "secret-other-curve", "secret-no-public-key"].map((n) => vectorOf(n).line),
        encode(`{"v":1,"service":"${SERVICE}","account":"${ACCOUNT}","list":"${LIST}","secret":"${toBase64Url(fixedChanged)}"}`),
        encode(`{"v":1,"service":"${SERVICE}","account":"${ACCOUNT}","list":"${LIST}","secret":"${toBase64Url(tagChanged)}"}`),
      ]) {
        importSpy.mockClear();
        expect((await refusal(line))?.reason).toBe("secret");
        expect(importSpy).not.toHaveBeenCalled();
      }
    } finally { importSpy.mockRestore(); }

    const original = crypto.subtle.importKey.bind(crypto.subtle);
    const stripped = spyOn(crypto.subtle, "importKey").mockImplementation(((format: KeyFormat, data: BufferSource | JsonWebKey, algorithm: EcKeyImportParams, extractable: boolean, usages: KeyUsage[]) =>
      format !== "pkcs8" || !(data instanceof Uint8Array) ? original(format as "spki", data as BufferSource, algorithm, extractable, usages) : original("pkcs8", withoutPoint(data.subarray(36, 68)), algorithm, extractable, usages)) as typeof crypto.subtle.importKey);
    try {
      expect(await refusal(good.line)).toBeNull();
      expect((await refusal(lineWith(secretOf(vectorOf("secret-other-point").line))))?.reason).toBe("secret");
      expect(stripped).toHaveBeenCalled();
    } finally { stripped.mockRestore(); }
  });

  test("enforces exact line/secret length bounds before decoding, parsing, or exporting", async () => {
    const huge = `${JOIN_LINE_PREFIX}${Buffer.from(`{"v":1,"service":"${SERVICE}","account":"${ACCOUNT}","list":"${LIST}","secret":"${"A".repeat(4 * 1024 * 1024)}"}`).toString("base64url")}`;
    const atobSpy = spyOn(globalThis, "atob"), parseSpy = spyOn(JSON, "parse");
    try {
      expect((await refusal(huge))?.reason).toBe("length");
      expect(atobSpy).not.toHaveBeenCalled(); expect(parseSpy).not.toHaveBeenCalled();
      expect((await refusal(lineWith(`${inviteKeys.pkcs8}AAAA`)))?.reason).toBe("secret");
      expect(atobSpy).toHaveBeenCalledTimes(1);
    } finally { atobSpy.mockRestore(); parseSpy.mockRestore(); }

    const key = await importInvite(true), longest = `https://${"a".repeat(426)}.test`, longer = `https://${"a".repeat(427)}.test`;
    const maxLine = await writeJoinLine(longest, ACCOUNT, LIST, key);
    expect([maxLine.length, (await refusal(maxLine, good.keys, { service: longest }))?.reason, await writerReason(longer, LIST, key)]).toEqual([JOIN_LINE_MAX_CHARS, "needs_lists", "length"]);
    expect((await refusal(lineWith(secretOf(good.line), longer, ACCOUNT, LIST)))?.reason).toBe("length");

    const svc = (len: number) => `https://${"a".repeat(len - 13)}.test`;
    for (const [account, list, room] of [["a".repeat(64), LIST, 392], ["a", null, 519], [ACCOUNT, null, 503]] as const) {
      const line = await writeJoinLine(svc(room), account, list, key);
      expect(line.length).toBeLessThanOrEqual(JOIN_LINE_MAX_CHARS);
      expect(line.length).toBeGreaterThan(JOIN_LINE_MAX_CHARS - 4);
      if (list === null) { const r = await readJoinLine(line, { service: svc(room) }); expect({ service: r.service, account: r.account }).toEqual({ service: svc(room), account }); }
      else expect((await refusal(line, good.keys, { service: svc(room) }))?.reason).toBe("needs_lists");
      expect([await writerReason(svc(room + 1), list, key, undefined, account), (await refusal(lineWith(secretOf(good.line), svc(room + 1), account, list ?? "")))?.reason]).toEqual(["length", "length"]);
    }

    const quoted = `https://${"a".repeat(425)}".test`;
    expect([isServiceOrigin(quoted), quoted.length]).toEqual([true, 439]);
    const escaped = encode(`{"v":1,"service":${JSON.stringify(quoted)},"account":"${ACCOUNT}","list":"${LIST}","secret":"${secretOf(good.line)}"}`);
    expect(escaped.length).toBeGreaterThan(JOIN_LINE_MAX_CHARS);
    expect([(await refusal(escaped))?.reason, await writerReason(quoted, LIST, key)]).toEqual(["length", "length"]);

    const exportKey = spyOn(crypto.subtle, "exportKey"), btoaSpy = spyOn(globalThis, "btoa"), RealURL = globalThis.URL;
    let parsedCount = 0;
    try {
      await stubGlobals({ URL: class extends RealURL { constructor(...a: ConstructorParameters<typeof URL>) { parsedCount++; super(...a); } } }, async () => {
        const run = async (service: string) => {
          exportKey.mockClear(); btoaSpy.mockClear(); parsedCount = 0;
          let calls = { exportKey: -1, btoa: -1, parsed: -1 };
          const reason = await writerReason(service, LIST, key, () => { calls = { exportKey: exportKey.mock.calls.length, btoa: btoaSpy.mock.calls.length, parsed: parsedCount }; });
          return { reason, calls };
        };
        const control = await run(SERVICE);
        expect(control.reason).toBe("none"); expect(control.calls.parsed).toBeGreaterThan(0);
        for (const s of [`https://${"a".repeat(2048)}.test`, `http://${"a".repeat(2048)}.test`]) {
          expect(await run(s)).toEqual({ reason: "length", calls: { exportKey: 0, btoa: 0, parsed: 0 } });
        }
      });
    } finally { exportKey.mockRestore(); btoaSpy.mockRestore(); }
  });

  test("validates P-256 scalar range [1, n-1] and propagates WebCrypto faults without leaking secrets", async () => {
    const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const withScalar = (d: bigint) => { const s = fromBase64Url(inviteKeys.pkcs8); s.set(Buffer.from(d.toString(16).padStart(64, "0"), "hex"), 36); return toBase64Url(s); };
    const importSpy = spyOn(crypto.subtle, "importKey");
    try {
      for (const d of [0n, N, N + 1n]) { importSpy.mockClear(); expect((await refusal(lineWith(withScalar(d))))?.reason).toBe("scalar"); expect(importSpy).not.toHaveBeenCalled(); }
      expect((await refusal(lineWith(withScalar(N - 1n))))?.reason).toBe("secret");
      expect(importSpy).toHaveBeenCalled();
    } finally { importSpy.mockRestore(); }

    for (const d of [1n, N - 1n]) {
      const value = Uint8Array.from(Buffer.from(d.toString(16).padStart(64, "0"), "hex"));
      const key = await crypto.subtle.importKey("pkcs8", withoutPoint(value), P256, true, ["sign"]);
      const line = await writeJoinLine(SERVICE, ACCOUNT, null, key);
      expect(fromBase64Url(secretOf(line)).subarray(36, 68)).toEqual(value);
      const read = await readJoinLine(line, READER);
      const { x, y } = await crypto.subtle.exportKey("jwk", key);
      const pub = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y }, P256, true, ["verify"]);
      expect({ service: read.service, account: read.account, key: read.key }).toEqual({ service: SERVICE, account: ACCOUNT, key: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", pub))) });
      expect(await signsForItsKey(read)).toBe(true);
    }

    const key = await importInvite(true), jwk = await crypto.subtle.exportKey("jwk", key);
    const zeroD = spyOn(crypto.subtle, "exportKey").mockImplementation((async (): Promise<JsonWebKey | ArrayBuffer> => ({ ...jwk, d: toBase64Url(new Uint8Array(32)) })) as typeof crypto.subtle.exportKey);
    try { expect(await writerReason(SERVICE, LIST, key)).toBe("scalar"); } finally { zeroD.mockRestore(); }

    let readError: unknown = null, writeError: unknown = null;
    await stubGlobals({ crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) } }, async () => {
      await readJoinLine(good.line, READER).catch((e: unknown) => { readError = e; });
      await writeJoinLine(SERVICE, ACCOUNT, LIST, key).catch((e: unknown) => { writeError = e; });
    });
    for (const err of [readError, writeError]) { expect(err).toBeInstanceOf(Error); expect(err).not.toBeInstanceOf(JoinLineError); }
    expect((await readJoinLine(good.line, READER)).key).toBe(inviteKeys.spki);

    const caught = (run: () => Promise<unknown>) => run().then(() => null, (e: unknown) => e);
    for (const [method, domName, run] of [
      ["sign", "OperationError", () => readJoinLine(good.line, READER)],
      ["importKey", "NotSupportedError", () => readJoinLine(good.line, READER)],
      ["exportKey", "OperationError", () => writeJoinLine(SERVICE, ACCOUNT, LIST, key)],
    ] as const) {
      const thrown = new DOMException("injected by the test", domName);
      const spy = spyOn(crypto.subtle, method).mockImplementation((() => Promise.reject(thrown)) as never);
      try { expect(await caught(run)).toBe(thrown); } finally { spy.mockRestore(); }
      expect(leaksOf(thrown, privateTexts(good.line, good.keys))).toEqual([]);
    }
  });
});
