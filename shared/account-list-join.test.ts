import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inviteRedeemBytes, verifyInviteRedeem } from "./account-list-invite.ts";
import { JOIN_LINE_MAX_CHARS, JOIN_LINE_PREFIX, JoinLineError, isServiceOrigin, newInvite, readJoinLine, writeJoinLine, type JoinLine, type JoinLineReader, type JoinLineReason } from "./account-list-join.ts";
import { stubGlobals } from "./fs-test-helpers.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const SERVICE = "https://accounts.ovis.test";
const ACCOUNT = "TEST-ONLY-account";
const LIST = "0f484e9226ad290aaac6dea9244aced4e2b7b97297ecd8d52d437a57c33e5383";
const DIR = join(import.meta.dir, "account-list-vectors", "join");
const READER: JoinLineReader = { service: SERVICE, followsLists: true };
const MACHINE = { server_id: "5f1d0c2e9ab34c7781e6f0a2b3c4d5e6", public_key: "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f", challenge_id: "00112233445566778899aabbccddeeff" };
const signsForItsKey = async (read: JoinLine) => await verifyInviteRedeem({ account: read.account, ...MACHINE }, await read.signRedeem(MACHINE), read.key);

interface KeyPair { readonly pkcs8: string; readonly spki: string }
interface JoinVector {
  readonly name: string; readonly keys: Readonly<Record<string, KeyPair>>; readonly line: string;
  readonly reader?: { readonly service: string; readonly follows_lists: boolean };
  readonly expect: { readonly service: string; readonly account: string; readonly list: string | null; readonly key: string } | { readonly stops: { readonly code: "line_malformed"; readonly reason: JoinLineReason } };
}

const vectors = readdirSync(DIR).filter((file) => file.endsWith(".json")).sort().map((file) => JSON.parse(readFileSync(join(DIR, file), "utf8")) as JoinVector);
const vectorByName = (name: string) => {
  const found = vectors.find((v) => v.name === name);
  if (!found) throw new Error(`join/${name}.json is missing`);
  return found;
};
const good = vectorByName("join-line");
const inviteKeys = good.keys["TEST-ONLY-invite"]!;

const parseJson = JSON.parse.bind(JSON) as (text: string) => unknown;
const shownBy = (error: Error) => [error.name, error.message, String(error.stack ?? ""), String(error.cause ?? ""), JSON.stringify({ ...error }),
  ...Object.getOwnPropertyNames(error).map((name) => String((error as unknown as Record<string, unknown>)[name]))].join("\n");
function unescaped(token: string): string {
  try {
    const value = parseJson(token);
    if (typeof value === "string") return value;
  } catch { /* malformed fixture: scan as-is */ }
  return token.length > 1 && token.endsWith('"') ? token.slice(1, -1) : token.slice(1);
}
function privateTexts(line: string, keys: Readonly<Record<string, KeyPair>> = {}): [string, string][] {
  const prefixAt = line.indexOf(JOIN_LINE_PREFIX);
  const payload = prefixAt >= 0 ? line.slice(prefixAt + JOIN_LINE_PREFIX.length) : line;
  const decoded = Buffer.from(payload.slice(payload.lastIndexOf(":") + 1), "base64url").toString("utf8");
  const members = [...decoded.matchAll(/"(secret|service|account|list)"\s*:\s*("(?:[^"\\]|\\.)*"?)/g)]
    .map((match, index): [string, string] => [`${match[1]} ${index}`, unescaped(match[2] ?? "")]);
  return [["payload", payload], ...members, ...Object.entries(keys).map(([name, pair]): [string, string] => [name, pair.pkcs8])];
}
function leaksOf(error: Error, texts: readonly [string, string][]): string[] {
  const shown = shownBy(error);
  const leaks: string[] = [];
  for (const [name, text] of texts) {
    const tried = new Set<string>();
    for (let i = 0; i + 12 <= text.length; i++) {
      const window = text.slice(i, i + 12);
      if (!tried.has(window)) { tried.add(window); if (shown.includes(window)) leaks.push(`${name} at ${i}`); }
    }
  }
  return leaks;
}
function expectNothingShown(error: JoinLineError, texts: readonly [string, string][]): void {
  expect(leaksOf(error, texts)).toEqual([]);
  expect(Object.keys(error).sort()).toEqual(["code", "name", "reason"]);
  expect(error.cause).toBeUndefined();
}
async function refusal(line: string, keys: Readonly<Record<string, KeyPair>> = good.keys, reader: JoinLineReader = READER): Promise<JoinLineError | null> {
  try { await readJoinLine(line, reader); return null; } catch (error) {
    if (!(error instanceof JoinLineError)) throw error;
    expectNothingShown(error, privateTexts(line, keys));
    return error;
  }
}
async function writerReason(service: string, list: string | null, key: CryptoKey, settled?: () => void, account = ACCOUNT): Promise<JoinLineReason | "none"> {
  try { await writeJoinLine(service, account, list, key).finally(settled); return "none"; } catch (error) {
    if (!(error instanceof JoinLineError)) throw error;
    const d = key.extractable ? ((await crypto.subtle.exportKey("jwk", key)).d ?? "") : "";
    expectNothingShown(error, [...privateTexts(good.line, good.keys), ["d", d], ["service", service], ["account", account], ["list", list ?? ""]]);
    return error.reason;
  }
}
const importInvite = (extractable: boolean) => crypto.subtle.importKey("pkcs8", fromBase64Url(inviteKeys.pkcs8) as Uint8Array<ArrayBuffer>, P256, extractable, ["sign"]);
const encode = (json: string) => `${JOIN_LINE_PREFIX}${toBase64Url(new TextEncoder().encode(json))}`;
const lineWith = (secret: string, service = SERVICE, account = ACCOUNT, list = LIST) => encode(`{"v":1,"service":"${service}","account":"${account}","list":"${list}","secret":"${secret}"}`);
const secretOf = (line: string) => (JSON.parse(new TextDecoder().decode(fromBase64Url(line.slice(JOIN_LINE_PREFIX.length)))) as { secret: string }).secret;
const withoutPoint = (d: Uint8Array) => Uint8Array.from([0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20, ...d]);

async function withSpy<T extends object, K extends keyof T, R>(target: T, method: K, fn: (spy: ReturnType<typeof spyOn<T, K>>) => Promise<R> | R): Promise<R> {
  const spy = spyOn(target, method as never) as ReturnType<typeof spyOn<T, K>>;
  try { return await fn(spy); } finally { spy.mockRestore(); }
}
async function withOtherPkcs8<R>(fn: () => Promise<R>): Promise<R> {
  const original = crypto.subtle.exportKey.bind(crypto.subtle) as (format: KeyFormat, key: CryptoKey) => Promise<ArrayBuffer | JsonWebKey>;
  return withSpy(crypto.subtle, "exportKey", (spy) => {
    spy.mockImplementation((async (format: KeyFormat, key: CryptoKey) => format !== "pkcs8" ? original(format, key) : withoutPoint(fromBase64Url(((await original("jwk", key)) as JsonWebKey).d ?? "")).buffer) as typeof crypto.subtle.exportKey);
    return fn();
  });
}

describe("the vectors of join/", () => {
  test("names: the good lines (with a list, with none, with the longest account) and the refusals the line format defines, none missing", () => {
    expect(vectors.map((v) => v.name)).toEqual(["account-64", "account-65", "account-empty", "account-missing", "account-number",
      "account-outside-alphabet", "join-line-no-list", "join-line", "json-escape", "json-not-an-object", "json-not-utf8", "json-white-space",
      "line-1026", "line-no-prefix", "line-outside-alphabet", "line-padded", "line-prefix-version-2", "line-second-spelling", "list-63", "list-not-a-hash", "list-null",
      "member-extra", "member-missing", "member-twice", "members-other-order", "reader-no-lists-no-list", "reader-no-lists", "reader-other-port", "reader-other-service",
      "reader-service-with-path", "secret-139-bytes", "secret-no-public-key", "secret-not-base64url", "secret-other-curve", "secret-other-point", "secret-scalar-0",
      "secret-scalar-n", "service-default-port", "service-http", "service-path", "service-trailing-slash", "service-uppercase-host", "v-1-0", "v-2", "v-string"]);
    expect(vectors.filter((v) => !("stops" in v.expect)).map((v) => v.name))
      .toEqual(["account-64", "join-line-no-list", "join-line", "reader-no-lists-no-list", "reader-service-with-path"]);
    const reasons = new Set(vectors.flatMap((v) => ("stops" in v.expect ? [v.expect.stops.reason] : [])));
    expect([...reasons].sort()).toEqual(["account", "base64url", "json", "length", "list", "members", "needs_lists", "not_one_form", "other_service", "prefix", "scalar", "secret", "service", "version"]);
    for (const v of vectors) expect(Object.keys(v.keys).every((name) => name.startsWith("TEST-ONLY-"))).toBe(true);
  });

  test.each(vectors)("$name", async (vector) => {
    const reader = vector.reader === undefined ? READER : { service: vector.reader.service, followsLists: vector.reader.follows_lists };
    if ("stops" in vector.expect) {
      const error = await refusal(vector.line, vector.keys, reader);
      expect([error?.code, error?.reason]).toEqual([vector.expect.stops.code, vector.expect.stops.reason]);
      return;
    }
    const read = await readJoinLine(vector.line, reader);
    expect({ service: read.service, account: read.account, list: read.list, key: read.key }).toEqual(vector.expect);
    expect(await signsForItsKey(read)).toBe(true);
  });

  test("the good line is written again, byte for byte, from its key, whatever form the runtime exports PKCS8 in", async () => {
    const key = await importInvite(true);
    expect(await writeJoinLine(SERVICE, ACCOUNT, LIST, key)).toBe(good.line);
    await withOtherPkcs8(async () => {
      expect(new Uint8Array(await crypto.subtle.exportKey("pkcs8", key)).length).toBe(67);
      expect(await writeJoinLine(SERVICE, ACCOUNT, LIST, key)).toBe(good.line);
    });
  });
});

describe("writing a line", () => {
  test("a fresh key: the line reads back to its service, its list and its public key, and its secret signs for that key", async () => {
    const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
    const read = await readJoinLine(await writeJoinLine(SERVICE, ACCOUNT, LIST, pair.privateKey), READER);
    expect([read.service, read.account, read.list, read.key]).toEqual([SERVICE, ACCOUNT, LIST, toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)))]);
    expect(await crypto.subtle.verify(SIGN, pair.publicKey, fromBase64Url(await read.signRedeem(MACHINE)) as Uint8Array<ArrayBuffer>, inviteRedeemBytes({ account: ACCOUNT, ...MACHINE }))).toBe(true);
  });

  test("the secret is the good line's fixed bytes around d, x and y, for many keys, whatever form the runtime exports PKCS8 in", async () => {
    const fixed = fromBase64Url(inviteKeys.pkcs8);
    await withOtherPkcs8(async () => {
      for (let i = 0; i < 20; i++) {
        const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
        const line = await writeJoinLine(SERVICE, ACCOUNT, LIST, pair.privateKey);
        const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
        const part = (v: string | undefined) => [...fromBase64Url(v ?? "")];
        expect(secretOf(line)).toBe(toBase64Url(Uint8Array.from([...fixed.subarray(0, 36), ...part(jwk.d), ...fixed.subarray(68, 74), ...part(jwk.x), ...part(jwk.y)])));
      }
    });
  });

  test("an account with no list yet: the line is the vector's, holds an empty list, and reads back with no list", async () => {
    const line = await writeJoinLine(SERVICE, ACCOUNT, null, await importInvite(true));
    expect(line).toBe(vectorByName("join-line-no-list").line);
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(line.slice(JOIN_LINE_PREFIX.length))))).toEqual({ v: 1, service: SERVICE, account: ACCOUNT, list: "", secret: inviteKeys.pkcs8 });
    const read = await readJoinLine(line, READER);
    expect({ service: read.service, account: read.account, list: read.list, key: read.key }).toEqual({ service: SERVICE, account: ACCOUNT, list: null, key: inviteKeys.spki });
  });

  test("the writer refuses an account that is no account's id, and a list that is neither a list id nor none", async () => {
    const key = await importInvite(true);
    for (const account of ["", "a".repeat(65), "TEST-ONLY.account", "TEST ONLY", "계정", `${ACCOUNT}\n`]) {
      expect({ account, reason: await writerReason(SERVICE, LIST, key, undefined, account) }).toEqual({ account, reason: "account" });
    }
    for (const account of ["a", "a".repeat(64), "A-Z_a-z_0-9"]) expect(await writerReason(SERVICE, LIST, key, undefined, account)).toBe("none");
    for (const list of ["", LIST.toUpperCase(), `${LIST}0`]) expect({ list, reason: await writerReason(SERVICE, list, key) }).toEqual({ list, reason: "list" });
    expect(await writerReason("http://accounts.ovis.test", "", key, undefined, "")).toBe("account");
  });

  test("the writer refuses what no line may hold", async () => {
    const key = await importInvite(true);
    const p384 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign"]);
    expect([
      await writerReason("http://accounts.ovis.test", LIST, key),
      await writerReason(`${SERVICE}/`, LIST, key),
      await writerReason(SERVICE, LIST.slice(1), key),
      await writerReason(SERVICE, LIST, await importInvite(false)),
      await writerReason(SERVICE, LIST, p384.privateKey),
    ]).toEqual(["service", "service", "list", "not_extractable", "secret"]);
  });

  test("the writer refuses a key whose JWK parts, type, or curve are invalid", async () => {
    const key = await importInvite(true);
    const jwk = await crypto.subtle.exportKey("jwk", key);
    const d = fromBase64Url(jwk.d ?? "");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const x = jwk.x ?? "";
    const nonCanonical = `${x.slice(0, -1)}${alphabet[alphabet.indexOf(x.slice(-1)) ^ 1]}`;
    for (const other of [
      { d: toBase64Url(d.subarray(1)) }, { d: toBase64Url(Uint8Array.from([1, ...d])) }, { x: nonCanonical }, { y: undefined },
      { crv: "P-384" }, { crv: "secp256k1" }, { kty: "OKP" },
    ]) {
      await withSpy(crypto.subtle, "exportKey", async (spy) => {
        spy.mockImplementation((async (): Promise<JsonWebKey | ArrayBuffer> => ({ ...jwk, ...other })) as typeof crypto.subtle.exportKey);
        expect({ other, reason: await writerReason(SERVICE, LIST, key) }).toEqual({ other, reason: "secret" });
      });
    }
    const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
    expect(await writerReason(SERVICE, LIST, pair.publicKey)).toBe("secret");
  });
});

describe("reading a line: each way it can be wrong, with the smallest input", () => {
  test.each([
    ["empty", "", "prefix"],
    ["the prefix alone", JOIN_LINE_PREFIX, "base64url"],
    ["one character, which no base64url spelling has", `${JOIN_LINE_PREFIX}A`, "base64url"],
    ["a trailing newline", `${good.line}\n`, "base64url"],
    ["white space before", ` ${good.line}`, "prefix"],
    ["an empty object", encode("{}"), "members"],
    ["the form before the account was in it: four members", encode(`{"v":1,"service":"${SERVICE}","list":"${LIST}","secret":"${inviteKeys.pkcs8}"}`), "members"],
    ["an account in another member's place", encode(`{"v":1,"account":"${ACCOUNT}","service":"${SERVICE}","list":"${LIST}","secret":"${inviteKeys.pkcs8}"}`), "not_one_form"],
    ["null", encode("null"), "json"],
    ["not JSON", encode("v=1"), "json"],
    ["a string", encode('"x"'), "json"],
  ] as [string, string, JoinLineReason][])("%s", async (_name, line, reason) => {
    expect((await refusal(line))?.reason).toBe(reason);
  });

  test("an https origin in its one serialization", () => {
    expect([isServiceOrigin(SERVICE), isServiceOrigin("https://accounts.ovis.test:8443")]).toEqual([true, true]);
    for (const text of ["", "accounts.ovis.test", "http://accounts.ovis.test", `${SERVICE}/`, `${SERVICE}:443`, "https://Accounts.ovis.test",
      `${SERVICE}/v2`, `${SERVICE}?a`, `${SERVICE}#a`, "https://user@accounts.ovis.test", " https://accounts.ovis.test"]) expect(isServiceOrigin(text)).toBe(false);
  });
});

describe("what the reader's caller may act on", () => {
  test("a line for another account service is refused, whatever else it holds: the origin is compared as text", async () => {
    for (const service of ["https://other.ovis.test", "https://accounts.ovis.test:8443", "https://accounts.ovis.test.evil.example", "https://account.ovis.test", "http://accounts.ovis.test", "accounts.ovis.test", "", "off"]) {
      expect({ service, reason: (await refusal(good.line, good.keys, { service, followsLists: true }))?.reason }).toEqual({ service, reason: "other_service" });
    }
    for (const service of [SERVICE, `${SERVICE}/`, `${SERVICE}/v1?x#y`, `${SERVICE}:443`, "https://Accounts.Ovis.Test"]) {
      expect({ service, read: (await readJoinLine(good.line, { service, followsLists: true })).service }).toEqual({ service, read: SERVICE });
    }
    for (const service of [undefined, null, 1, {}]) expect((await refusal(good.line, good.keys, { service: service as unknown as string, followsLists: true }))?.reason).toBe("other_service");
  });

  test("a line that names a list is refused for a caller that does not follow lists; a line with no list is read by both", async () => {
    for (const followsLists of [false, undefined, null, 1, "true"]) {
      expect((await refusal(good.line, good.keys, { service: SERVICE, followsLists: followsLists as unknown as boolean }))?.reason).toBe("needs_lists");
    }
    for (const followsLists of [true, false]) expect((await readJoinLine(vectorByName("join-line-no-list").line, { service: SERVICE, followsLists })).list).toBeNull();
    expect((await refusal(good.line, good.keys, { service: "https://other.ovis.test", followsLists: false }))?.reason).toBe("other_service");
  });

  test("the line's form is judged first, and both refusals come before the secret is given to the runtime", async () => {
    expect((await refusal(`${good.line}=`, good.keys, { service: "https://other.ovis.test", followsLists: false }))?.reason).toBe("base64url");
    await withSpy(crypto.subtle, "importKey", async (importKey) => {
      expect((await refusal(good.line, good.keys, { service: "https://other.ovis.test", followsLists: true }))?.reason).toBe("other_service");
      expect((await refusal(good.line, good.keys, { service: SERVICE, followsLists: false }))?.reason).toBe("needs_lists");
      expect(importKey).not.toHaveBeenCalled();
    });
  });

  test("what a line gives back holds no key that signs what a caller hands it", async () => {
    const read = await readJoinLine(good.line, READER);
    expect(Object.keys(read).sort()).toEqual(["account", "encryptionKey", "key", "list", "service", "signJoin", "signLineProof", "signRead", "signRedeem"]);
    expect(Object.isFrozen(read)).toBe(true);
    expect([read.encryptionKey.type, read.encryptionKey.algorithm.name, read.encryptionKey.extractable, read.encryptionKey.usages]).toEqual(["private", "ECDH", false, ["deriveBits"]]);
    await expect(crypto.subtle.sign(SIGN, read.encryptionKey, new Uint8Array([1]))).rejects.toThrow();
    await expect(crypto.subtle.exportKey("pkcs8", read.encryptionKey)).rejects.toThrow();
    const signature = await read.signRedeem({ ...MACHINE, account: "TEST-ONLY-other-account" } as typeof MACHINE);
    expect(await verifyInviteRedeem({ account: ACCOUNT, ...MACHINE }, signature, read.key)).toBe(true);
    expect(await verifyInviteRedeem({ account: "TEST-ONLY-other-account", ...MACHINE }, signature, read.key)).toBe(false);
    await expect(read.signRedeem({ ...MACHINE, challenge_id: "x" })).rejects.toMatchObject({ code: "redeem_malformed" });
  });

  test("the encryption key is the line's own secret: it agrees with another key on what that key agrees on with the line's public key", async () => {
    const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
    const read = await readJoinLine(good.line, READER);
    const other = await crypto.subtle.generateKey(ECDH, false, ["deriveBits"]);
    const linePublic = await crypto.subtle.importKey("spki", fromBase64Url(read.key) as Uint8Array<ArrayBuffer>, ECDH, false, []);
    const mine = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: other.publicKey }, read.encryptionKey, 256));
    const theirs = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: linePublic }, other.privateKey, 256));
    expect(toBase64Url(mine)).toBe(toBase64Url(theirs));
  });
});

describe("making an invite", () => {
  test("a new invite is a line and its public key: the line reads to that key, names what it was made for, and signs for it", async () => {
    for (const given of [null, LIST]) {
      const invite = await newInvite(SERVICE, ACCOUNT, given);
      expect(Object.keys(invite).sort()).toEqual(["key", "line"]);
      const read = await readJoinLine(invite.line, READER);
      expect({ service: read.service, account: read.account, list: read.list, key: read.key }).toEqual({ service: SERVICE, account: ACCOUNT, list: given, key: invite.key });
      expect(await signsForItsKey(read)).toBe(true);
    }
  });

  test("every invite is another key, and what no line may hold is refused as the line's writer refuses it", async () => {
    const keys = new Set<string>();
    for (let i = 0; i < 20; i++) keys.add((await newInvite(SERVICE, ACCOUNT, null)).key);
    expect(keys.size).toBe(20);
    const reason = (service: string, account: string, list: string | null) =>
      newInvite(service, account, list).then(() => "none", (e: unknown) => { if (e instanceof JoinLineError) return e.reason; throw e; });
    expect([await reason("http://accounts.ovis.test", ACCOUNT, null), await reason(SERVICE, "", null), await reason(SERVICE, ACCOUNT, "")]).toEqual(["service", "account", "list"]);
  });
});

describe("the secret's one form", () => {
  test("a secret out of the 138-byte form is refused by its form alone, before any runtime is asked to import it", async () => {
    await withSpy(crypto.subtle, "importKey", async (importKey) => {
      const fixedChanged = fromBase64Url(inviteKeys.pkcs8); fixedChanged[69] = 0x45;
      const tagChanged = fromBase64Url(inviteKeys.pkcs8); tagChanged[0] = 0x31;
      for (const line of [
        ...["secret-139-bytes", "secret-other-curve", "secret-no-public-key"].map((name) => vectorByName(name).line),
        lineWith(toBase64Url(fixedChanged)),
        lineWith(toBase64Url(tagChanged)),
      ]) {
        importKey.mockClear();
        expect((await refusal(line))?.reason).toBe("secret");
        expect(importKey).not.toHaveBeenCalled();
      }
    });
  });

  test("a point that is not the secret's own is refused also by a runtime that imports it without a look at the point", async () => {
    const vector = vectorByName("secret-other-point");
    const original = crypto.subtle.importKey.bind(crypto.subtle);
    await withSpy(crypto.subtle, "importKey", async (importKey) => {
      importKey.mockImplementation(((format: KeyFormat, data: BufferSource | JsonWebKey, algorithm: EcKeyImportParams, extractable: boolean, usages: KeyUsage[]) =>
        format !== "pkcs8" || !(data instanceof Uint8Array) ? original(format as "spki", data as BufferSource, algorithm, extractable, usages) : original("pkcs8", withoutPoint(data.subarray(36, 68)), algorithm, extractable, usages)) as typeof crypto.subtle.importKey);
      expect(await refusal(good.line)).toBeNull();
      expect((await refusal(vector.line))?.reason).toBe("secret");
      expect(importKey).toHaveBeenCalled();
    });
  });
});

describe("a line's bounded length", () => {
  const longest = `https://${"a".repeat(426)}.test`;

  test("a multi-megabyte line is refused by its length, before any of it is decoded or parsed", async () => {
    const huge = `${JOIN_LINE_PREFIX}${Buffer.from(`{"v":1,"service":"${SERVICE}","account":"${ACCOUNT}","list":"${LIST}","secret":"${"A".repeat(4 * 1024 * 1024)}"}`).toString("base64url")}`;
    await withSpy(globalThis, "atob", (atob) => withSpy(JSON, "parse", async (parse) => {
      expect((await refusal(huge))?.reason).toBe("length");
      expect(atob).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
    }));
  });

  test("the longest line is written and read; one character more is refused by the writer and by the reader", async () => {
    const key = await importInvite(true);
    const line = await writeJoinLine(longest, ACCOUNT, LIST, key);
    expect(line.length).toBe(JOIN_LINE_MAX_CHARS);
    expect((await readJoinLine(line, { service: longest, followsLists: true })).service).toBe(longest);
    const longer = `https://${"a".repeat(427)}.test`;
    expect(await writerReason(longer, LIST, key)).toBe("length");
    expect(lineWith(secretOf(good.line), longer).length).toBeGreaterThan(JOIN_LINE_MAX_CHARS);
    expect((await refusal(lineWith(secretOf(good.line), longer)))?.reason).toBe("length");
  });

  test("the room for a service is what the account and the list leave: the longest account, and no list", async () => {
    const key = await importInvite(true);
    const service = (length: number) => `https://${"a".repeat(length - 13)}.test`;
    for (const [account, list, room] of [["a".repeat(64), LIST, 392], ["a", null, 519], [ACCOUNT, null, 503]] as const) {
      const line = await writeJoinLine(service(room), account, list, key);
      expect(line.length).toBeLessThanOrEqual(JOIN_LINE_MAX_CHARS);
      expect(line.length).toBeGreaterThan(JOIN_LINE_MAX_CHARS - 4);
      const read = await readJoinLine(line, { service: service(room), followsLists: true });
      expect({ service: read.service, account: read.account, list: read.list }).toEqual({ service: service(room), account, list });
      expect(await writerReason(service(room + 1), list, key, undefined, account)).toBe("length");
      expect((await refusal(lineWith(secretOf(good.line), service(room + 1), account, list ?? "")))?.reason).toBe("length");
    }
  });

  test("an origin that fits the early bound but not once JSON escapes it is refused by the writer, as the reader would", async () => {
    const key = await importInvite(true);
    const quoted = `https://${"a".repeat(425)}".test`;
    expect([isServiceOrigin(quoted), quoted.length]).toEqual([true, 439]);
    const escaped = encode(`{"v":1,"service":${JSON.stringify(quoted)},"account":"${ACCOUNT}","list":"${LIST}","secret":"${secretOf(good.line)}"}`);
    expect(escaped.length).toBeGreaterThan(JOIN_LINE_MAX_CHARS);
    expect((await refusal(escaped))?.reason).toBe("length");
    expect(await writerReason(quoted, LIST, key)).toBe("length");
  });

  test("a service too long for any line is refused by the writer before it is parsed, the key exported or anything encoded", async () => {
    const key = await importInvite(true);
    const RealURL = globalThis.URL;
    let parsed = 0;
    const CountingURL = class extends RealURL { constructor(...args: ConstructorParameters<typeof URL>) { parsed++; super(...args); } };
    await stubGlobals({ URL: CountingURL }, () => withSpy(crypto.subtle, "exportKey", (exportKey) => withSpy(globalThis, "btoa", async (btoa) => {
      const run = async (service: string) => {
        exportKey.mockClear(); btoa.mockClear(); parsed = 0;
        let calls = { exportKey: -1, btoa: -1, parsed: -1 };
        const reason = await writerReason(service, LIST, key, () => { calls = { exportKey: exportKey.mock.calls.length, btoa: btoa.mock.calls.length, parsed }; });
        return { service: service.slice(0, 12), reason, calls };
      };
      const control = await run(SERVICE);
      expect(control.reason).toBe("none");
      expect(control.calls.parsed).toBeGreaterThan(0);
      for (const service of [`https://${"a".repeat(2048)}.test`, `http://${"a".repeat(2048)}.test`]) {
        expect(await run(service)).toEqual({ service: service.slice(0, 12), reason: "length", calls: { exportKey: 0, btoa: 0, parsed: 0 } });
      }
    })));
  });

  test("a secret that is not 184 characters is refused before it is decoded", async () => {
    await withSpy(globalThis, "atob", async (atob) => {
      expect((await refusal(lineWith(`${inviteKeys.pkcs8}AAAA`)))?.reason).toBe("secret");
      expect(atob).toHaveBeenCalledTimes(1);
    });
  });
});

describe("the secret's private value", () => {
  const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const withScalar = (d: bigint) => {
    const secret = fromBase64Url(inviteKeys.pkcs8);
    secret.set(Buffer.from(d.toString(16).padStart(64, "0"), "hex"), 36);
    return toBase64Url(secret);
  };

  test.each([["0", 0n], ["n", N], ["n+1", N + 1n]] as const)("%s is refused as out of range, before any runtime is asked to import it", async (_name, d) => {
    await withSpy(crypto.subtle, "importKey", async (importKey) => {
      expect((await refusal(lineWith(withScalar(d))))?.reason).toBe("scalar");
      expect(importKey).not.toHaveBeenCalled();
    });
  });

  test.each([["1", 1n], ["n-1", N - 1n]] as const)("%s is in range: a key with it is written, read back to its own public key, and signs", async (_name, d) => {
    const value = Uint8Array.from(Buffer.from(d.toString(16).padStart(64, "0"), "hex"));
    const key = await crypto.subtle.importKey("pkcs8", withoutPoint(value), P256, true, ["sign"]);
    const line = await writeJoinLine(SERVICE, ACCOUNT, LIST, key);
    expect(fromBase64Url(secretOf(line)).subarray(36, 68)).toEqual(value);
    const read = await readJoinLine(line, READER);
    const { x, y } = await crypto.subtle.exportKey("jwk", key);
    const publicKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y }, P256, true, ["verify"]);
    expect({ service: read.service, account: read.account, list: read.list, key: read.key })
      .toEqual({ service: SERVICE, account: ACCOUNT, list: LIST, key: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", publicKey))) });
    expect(await signsForItsKey(read)).toBe(true);
  });

  test("n-1 is in range: it reaches the runtime, and is refused only because the point is not its own", async () => {
    await withSpy(crypto.subtle, "importKey", async (importKey) => {
      expect((await refusal(lineWith(withScalar(N - 1n))))?.reason).toBe("secret");
      expect(importKey).toHaveBeenCalled();
    });
  });

  test("the writer refuses a key whose private value is out of range", async () => {
    const key = await importInvite(true);
    const jwk = await crypto.subtle.exportKey("jwk", key);
    await withSpy(crypto.subtle, "exportKey", async (spy) => {
      spy.mockImplementation((async (): Promise<JsonWebKey | ArrayBuffer> => ({ ...jwk, d: toBase64Url(new Uint8Array(32)) })) as typeof crypto.subtle.exportKey);
      expect(await writerReason(SERVICE, LIST, key)).toBe("scalar");
    });
  });
});

describe("a runtime without WebCrypto", () => {
  test("is a fault: the reader and the writer throw, and neither blames the line", async () => {
    const key = await importInvite(true);
    const [readError, writeError] = await stubGlobals({ crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) } }, async () => [
      await readJoinLine(good.line, READER).then(() => null, (e: unknown) => e),
      await writeJoinLine(SERVICE, ACCOUNT, LIST, key).then(() => null, (e: unknown) => e),
    ]);
    for (const error of [readError, writeError]) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(JoinLineError);
    }
    expect(globalThis.crypto.subtle).toBeDefined();
    expect((await readJoinLine(good.line, READER)).key).toBe(inviteKeys.spki);
  });
});

describe("WebCrypto's own faults are not refusals", () => {
  test.each([
    ["sign", "OperationError", () => readJoinLine(good.line, READER)],
    ["importKey", "NotSupportedError", () => readJoinLine(good.line, READER)],
    ["exportKey", "OperationError", async () => writeJoinLine(SERVICE, ACCOUNT, LIST, await importInvite(true))],
  ] as const)("a %s %s goes up as it came, with nothing of the line", async (method, name, run) => {
    const thrown = new DOMException("injected by the test", name);
    await withSpy(crypto.subtle, method, async (spy) => {
      spy.mockImplementation((() => Promise.reject(thrown)) as never);
      expect(await run().then(() => null, (e: unknown) => e)).toBe(thrown);
    });
    expect(leaksOf(thrown, privateTexts(good.line, good.keys))).toEqual([]);
  });
});
