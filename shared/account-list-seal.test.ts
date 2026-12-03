import { describe, expect, spyOn, test } from "bun:test";
import { gcm } from "@noble/ciphers/aes.js";
import { p256 } from "@noble/curves/nist.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isListKeyEncoding, isListPoint, LIST_BODY_MAX, type ListField, writeFieldsUnder } from "./account-list-entry.ts";
import {
  type CannotOpen, type EpochKey, type EpochOpening, epochKeyCommitment, generateDeviceEncryptionKey, generateStoredEncryptionKey, linkEpochs,
  LIST_EPOCH_LINK_BYTES, LIST_EPOCH_WALK_MAX, LIST_SEALED_OVERHEAD, LIST_SEALED_PAD_BYTES, LIST_SEALED_PREFIX, LIST_STORED_KEY_BYTES, LIST_WRAP_BYTES, LIST_WRAP_TEXT_LENGTH,
  ListSealError, type MemberEncryptionKey, newEpochKey, nextEpoch, openLink, openSealed, openWrap, readStoredEncryptionKey, sealFields, walkBack,
  wrapEpochKey, wrapEpochKeyFor, wrapFromText, wrapToText,
} from "./account-list-seal.ts";
import { type SealVector, type SealVectorResult, sealVectorResult } from "./account-list-seal-vectors.ts";
import { newInvite, readJoinLine } from "./account-list-join.ts";
import { SPKI_PREFIX } from "./account-records.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";

const LIST = "5c".repeat(32);
const OTHER_LIST = "a7".repeat(32);
const text = (name: string, value: string): ListField => ({ name, value: utf8ToBytes(value) });
const NAMES = [text("endpoint", "pc.example:17420"), text("label", "Home laptop"), text("os", "linux")];
const shown = (fields: readonly ListField[]) => fields.map((f) => [f.name, new TextDecoder().decode(f.value)]);
const flipped = (bytes: Uint8Array, bit: number): Uint8Array => {
  const copy = new Uint8Array(bytes);
  copy[bit >> 3] = (copy[bit >> 3] ?? 0) ^ (1 << (bit & 7));
  return copy;
};
const u64 = (value: number): Uint8Array => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(value)); return b; };
const why = (result: { open: boolean; why?: CannotOpen }): CannotOpen | "open" => (result.open ? "open" : (result.why ?? "open"));
const closed = (reason: CannotOpen) => ({ open: false as const, why: reason });
const commit = (epoch: EpochKey, list = LIST) => epochKeyCommitment({ list, epoch });
const refusal = (run: () => Promise<unknown>): Promise<unknown> => run().then(() => null, (e: unknown) => e);
const seal = (given: { place: { list: string; seq: number }; epoch: EpochKey; fields: readonly ListField[] }) =>
  sealFields({ ...given, commitment: commit(given.epoch) });

async function withSpy<T extends object, K extends keyof T, R>(target: T, method: K, fn: (spy: ReturnType<typeof spyOn<T, K>>) => Promise<R> | R): Promise<R> {
  const spy = spyOn(target, method as never) as ReturnType<typeof spyOn<T, K>>;
  try { return await fn(spy); } finally { spy.mockRestore(); }
}
async function chain(length: number): Promise<{ keys: EpochKey[]; openings: Map<number, { commitment: string; link?: Uint8Array | null }> }> {
  const keys = [newEpochKey(0)];
  const openings = new Map<number, { commitment: string; link?: Uint8Array | null }>([[0, { commitment: commit(keys[0]!) }]]);
  for (let epoch = 1; epoch < length; epoch += 1) {
    const next = await nextEpoch({ list: LIST, current: keys[epoch - 1]!, members: [] });
    keys.push(next.epoch);
    openings.set(epoch, { commitment: next.commitment, link: next.link });
  }
  return { keys, openings };
}

const [alice, bob, carol] = [await generateDeviceEncryptionKey(), await generateDeviceEncryptionKey(), await generateDeviceEncryptionKey()];

const REF_SPKI = hexToBytes("3059301306072a8648ce3d020106082a8648ce3d03010703420004");
const ref64 = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
function refWrapText(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{151}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? new Uint8Array(bytes) : null;
}
function refFields(plaintext: Uint8Array): (readonly [string, string])[] {
  const prefix = "ovis-list-sealed/1";
  if (plaintext.length > 8192 || Buffer.from(plaintext.subarray(0, prefix.length)).toString("latin1") !== prefix) throw new Error("prefix");
  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const fields: (readonly [string, string])[] = [];
  let at = prefix.length, before = "";
  const take = (): Uint8Array => {
    if (at + 4 > plaintext.length) throw new Error("length");
    const length = view.getUint32(at);
    if (at + 4 + length > plaintext.length) throw new Error("value");
    at += 4 + length;
    return plaintext.subarray(at - length, at);
  };
  while (at < plaintext.length) {
    const name = Buffer.from(take()).toString("latin1");
    if (!/^[a-z][a-z_]{0,31}$/.test(name) || (fields.length > 0 && !(before < name))) throw new Error("name");
    fields.push([name, new TextDecoder().decode(take())]);
    before = name;
  }
  return fields;
}

const reference = {
  sub: (epochKey: Uint8Array, tag: string) => hkdf(sha256, epochKey, new Uint8Array(32), utf8ToBytes(tag), 32),
  commitment: (list: string, epoch: number, key: Uint8Array) =>
    bytesToHex(sha256(concatBytes(utf8ToBytes("ovis-list-epoch-key/1"), epoch === 0 ? new Uint8Array(32) : hexToBytes(list), u64(epoch), key))),
  onCurve: (point: Uint8Array) => { try { p256.Point.fromBytes(concatBytes(Uint8Array.of(4), point)).assertValidity(); return true; } catch { return false; } },
  wrapCipher(secret: Uint8Array, point: Uint8Array, list: string, epoch: number, member: string, ephemeral: Uint8Array) {
    const shared = p256.getSharedSecret(secret, concatBytes(Uint8Array.of(4), point), true).subarray(1);
    const derived = hkdf(sha256, shared, new Uint8Array(32), concatBytes(utf8ToBytes("ovis-list-wrap/1"), hexToBytes(list), u64(epoch), ref64(member), REF_SPKI, ephemeral), 44);
    return gcm(derived.subarray(0, 32), derived.subarray(32));
  },
  wrap(list: string, epoch: EpochKey, member: string): Uint8Array {
    const secret = p256.utils.randomSecretKey();
    const ephemeral = p256.getPublicKey(secret, false).subarray(1);
    return concatBytes(Uint8Array.of(1), ephemeral, reference.wrapCipher(secret, ref64(member).subarray(REF_SPKI.length), list, epoch.epoch, member, ephemeral).encrypt(epoch.key));
  },
  openWrap(list: string, epoch: number, commitment: string, wrap: Uint8Array, member: string, pkcs8: Uint8Array): SealVectorResult {
    if (wrap.length !== 113 || wrap[0] !== 1 || !reference.onCurve(wrap.subarray(1, 65))) return { why: "form" };
    try {
      const key = reference.wrapCipher(pkcs8.subarray(36, 68), wrap.subarray(1, 65), list, epoch, member, wrap.subarray(1, 65)).decrypt(wrap.subarray(65));
      return reference.commitment(list, epoch, key) === commitment ? { key: bytesToHex(key) } : { why: "other_key" };
    } catch { return { why: "refused" }; }
  },
  linkData: (list: string, epoch: number) => concatBytes(utf8ToBytes("ovis-list-epoch-link/1"), hexToBytes(list), u64(epoch)),
  link(list: string, opened: EpochKey, previous: Uint8Array): Uint8Array {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    return concatBytes(Uint8Array.of(1), nonce, gcm(reference.sub(opened.key, "ovis-list-epoch-link/1"), nonce, reference.linkData(list, opened.epoch)).encrypt(previous));
  },
  openLink(list: string, from: EpochKey, commitment: string, link: Uint8Array): SealVectorResult {
    if (link.length !== 61 || link[0] !== 1 || from.epoch < 1) return { why: "form" };
    try {
      const key = gcm(reference.sub(from.key, "ovis-list-epoch-link/1"), link.subarray(1, 13), reference.linkData(list, from.epoch)).decrypt(link.subarray(13));
      return bytesToHex(key) !== bytesToHex(from.key) && reference.commitment(list, from.epoch - 1, key) === commitment ? { key: bytesToHex(key) } : { why: "other_key" };
    } catch { return { why: "refused" }; }
  },
  sealedData: (list: string, seq: number, epoch: number) => concatBytes(utf8ToBytes("ovis-list-seal/1"), list === "" ? new Uint8Array(32) : hexToBytes(list), u64(seq), u64(epoch)),
  seal(list: string, seq: number, epoch: EpochKey, plaintext: Uint8Array): Uint8Array {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    return concatBytes(Uint8Array.of(1), nonce, gcm(reference.sub(epoch.key, "ovis-list-seal/1"), nonce, reference.sealedData(list, seq, epoch.epoch)).encrypt(plaintext));
  },
  openSealed(list: string, seq: number, epoch: EpochKey, sealed: Uint8Array): SealVectorResult {
    if ((seq === 0) !== (list === "") || (seq === 0 && epoch.epoch !== 0) || sealed.length < 47 || sealed.length > 8192 || sealed[0] !== 1) return { why: "form" };
    let plaintext: Uint8Array;
    try { plaintext = gcm(reference.sub(epoch.key, "ovis-list-seal/1"), sealed.subarray(1, 13), reference.sealedData(list, seq, epoch.epoch)).decrypt(sealed.subarray(13)); }
    catch { return { why: "refused" }; }
    try { return { fields: refFields(plaintext).filter(([name]) => name !== "pad") }; } catch { return { why: "form" }; }
  },
  result(vector: SealVector): SealVectorResult {
    if (vector.wrap) {
      const { list, epoch, commitment, member, text: wire } = vector.wrap;
      const pair = vector.keys?.[member];
      const wrap = refWrapText(wire);
      if (!pair) throw new Error("no key");
      return wrap === null ? { why: "form" } : reference.openWrap(list, epoch, commitment, wrap, pair.spki, ref64(pair.pkcs8));
    }
    if (vector.link) return reference.openLink(vector.link.list, { epoch: vector.link.from.epoch, key: hexToBytes(vector.link.from.key) }, vector.link.commitment, ref64(vector.link.bytes));
    if (vector.sealed) return reference.openSealed(vector.sealed.list, vector.sealed.seq, { epoch: vector.sealed.epoch.epoch, key: hexToBytes(vector.sealed.epoch.key) }, ref64(vector.sealed.bytes));
    throw new Error("no case");
  },
};

describe("the vectors of seal/", () => {
  const dir = join(import.meta.dir, "account-list-vectors", "seal");
  const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
  const ALL = [
    "wrap", "wrap-epoch-15-digits", "wrap-made-elsewhere", "wrap-other-member", "wrap-other-list", "wrap-other-epoch", "wrap-byte-changed", "wrap-tag-changed",
    "wrap-other-point", "wrap-point-off-curve", "wrap-version-2", "wrap-version-0", "wrap-short", "wrap-trailing-byte", "wrap-text-padded",
    "wrap-text-second-spelling", "wrap-text-empty", "wrap-of-another-key", "wrap-epoch-0", "wrap-epoch-0-commitment-with-list", "wrap-commitment-other-list",
    "wrap-commitment-other-epoch", "wrap-point-x-is-p", "wrap-point-x-above-p", "wrap-made-in-python", "wrap-epoch-0-made-in-python",
    "link", "link-made-elsewhere", "link-to-epoch-0", "link-other-list", "link-other-epoch", "link-other-from-key", "link-byte-changed", "link-nonce-changed",
    "link-version-2", "link-short", "link-trailing-byte", "link-of-another-key", "link-commitment-other-list", "link-from-epoch-0", "link-made-in-python", "link-same-key",
    "sealed", "sealed-made-elsewhere", "sealed-entry-0", "sealed-no-fields", "sealed-utf8", "sealed-seq-15-digits", "sealed-other-seq", "sealed-other-list",
    "sealed-other-epoch", "sealed-other-epoch-key", "sealed-as-entry-0", "sealed-byte-changed", "sealed-nonce-changed", "sealed-tag-changed",
    "sealed-trailing-byte", "sealed-version-2", "sealed-short", "sealed-entry-0-with-list", "sealed-list-missing", "sealed-names-not-ascending",
    "sealed-plaintext-other-prefix", "sealed-plaintext-cut", "sealed-filled", "sealed-filled-512", "sealed-filled-no-fields", "sealed-pad-other-bytes", "sealed-made-in-python", "sealed-entry-0-epoch-1",
  ];
  const vectors = files.map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as SealVector);

  test("there is one file for every vector named, every verdict has a vector, and every test key says what it is", () => {
    expect(files).toEqual(ALL.map((name) => `${name}.json`).sort());
    for (const [i, v] of vectors.entries()) expect(`${v.name}.json`).toBe(files[i] ?? "");
    expect([...new Set(vectors.map((v) => ("why" in v.expect ? v.expect.why : "open")))].sort()).toEqual(["form", "open", "other_key", "refused"]);
    for (const v of vectors) for (const [name, pair] of Object.entries(v.keys ?? {})) { expect(name).toContain("TEST-ONLY"); expect(isListPoint(pair.spki)).toBe(true); }
  });

  test.each(vectors)("$name", async (vector) => {
    expect(await sealVectorResult(vector)).toEqual(vector.expect);
    expect(reference.result(vector)).toEqual(vector.expect);
  });
});

describe("a member's encryption key", () => {
  test("device keys are non-exportable list keys; invalid runtime export is refused", async () => {
    expect([isListKeyEncoding(alice.key), isListPoint(alice.key), alice.privateKey.extractable, alice.privateKey.usages]).toEqual([true, true, false, ["deriveBits"]]);
    for (const format of ["pkcs8", "jwk"] as const) expect(await refusal(() => crypto.subtle.exportKey(format, alice.privateKey))).toBeInstanceOf(Error);
    const spki = crypto.subtle.exportKey.bind(crypto.subtle);
    await withSpy(crypto.subtle, "exportKey", async (offCurve) => {
      offCurve.mockImplementation((async (format: KeyFormat, key: CryptoKey) => {
        const exported = await spki(format as "spki", key);
        return format === "spki" ? flipped(new Uint8Array(exported), 8 * 90).buffer : exported;
      }) as typeof crypto.subtle.exportKey);
      for (const make of [generateDeviceEncryptionKey, generateStoredEncryptionKey]) {
        const error = await refusal(make);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ListSealError);
      }
    });
    expect(isListPoint((await generateDeviceEncryptionKey()).key)).toBe(true);
  });

  test("stored keys round-trip in PKCS8 join-line form, open wraps, and accept vector keys", async () => {
    const made = await generateStoredEncryptionKey();
    expect([fromBase64Url(made.secret).length, isListPoint(made.key)]).toEqual([LIST_STORED_KEY_BYTES, true]);
    const pc = await readStoredEncryptionKey(made.secret);
    expect([pc.key, pc.privateKey.extractable]).toEqual([made.key, false]);
    const epoch = newEpochKey(0);
    expect(await openWrap({ list: LIST, epoch: 0, commitment: commit(epoch), wrap: await wrapEpochKey({ list: LIST, epoch, member: made.key }), member: pc })).toEqual({ open: true, value: epoch });

    const pair = await crypto.subtle.importKey("pkcs8", new Uint8Array(fromBase64Url(made.secret)), { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair);
    expect(toBase64Url(concatBytes(SPKI_PREFIX, fromBase64Url(jwk.x ?? ""), fromBase64Url(jwk.y ?? "")))).toBe(made.key);

    const vector = JSON.parse(readFileSync(join(import.meta.dir, "account-list-vectors", "envelope", "genesis-entry.json"), "utf8")) as { keys: Record<string, { pkcs8: string; spki: string }> };
    const vPair = vector.keys["TEST-ONLY-owner"]!;
    const member = await readStoredEncryptionKey(vPair.pkcs8);
    expect(member.key).toBe(vPair.spki);
    const e2 = newEpochKey(2);
    expect(await openWrap({ list: LIST, epoch: 2, commitment: commit(e2), wrap: await wrapEpochKey({ list: LIST, epoch: e2, member: vPair.spki }), member })).toEqual({ open: true, value: e2 });
  });

  test("a stored key that is not in its one form, or whose point is not its own, is refused without a byte of it in the message", async () => {
    const made = await generateStoredEncryptionKey();
    const bytes = fromBase64Url(made.secret);
    const otherPoint = fromBase64Url((await generateStoredEncryptionKey()).secret).subarray(74);
    const order = hexToBytes("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
    const withScalar = (scalar: Uint8Array) => toBase64Url(concatBytes(bytes.subarray(0, 36), scalar, bytes.subarray(68)));
    const bad: [string, string][] = [
      ["a byte short", toBase64Url(bytes.subarray(0, 137))], ["a byte long", toBase64Url(concatBytes(bytes, Uint8Array.of(0)))],
      ["padded", `${made.secret.slice(0, -1)}=`], ["outside the alphabet", `${made.secret.slice(0, -1)}+`],
      ["another head", toBase64Url(flipped(bytes, 8 * 5))], ["another middle", toBase64Url(flipped(bytes, 8 * 70))],
      ["a zero private value", withScalar(new Uint8Array(32))], ["a private value of n", withScalar(order)],
      ["another key's point", toBase64Url(concatBytes(bytes.subarray(0, 74), otherPoint))], ["a point off the curve", toBase64Url(flipped(bytes, 8 * 137))], ["empty", ""],
    ];
    for (const [what, secret] of bad) {
      const error = await refusal(() => readStoredEncryptionKey(secret));
      expect(error instanceof ListSealError && error.reason, what).toBe("secret");
      if (error instanceof ListSealError && secret.length > 8) expect(error.message.includes(secret.slice(40, 60))).toBe(false);
    }
    expect(await refusal(() => readStoredEncryptionKey(undefined as never))).toBeInstanceOf(ListSealError);
  });
});

describe("a wrap", () => {
  const epoch = newEpochKey(4);
  const commitment = commit(epoch);

  test("opens for its member/list/epoch/commitment only, rejects bad lengths/other keys, and cross-checks with reference", async () => {
    const wrap = (await wrapEpochKey({ list: LIST, epoch, member: alice.key }))!;
    expect(wrap.length).toBe(LIST_WRAP_BYTES);
    expect(await openWrap({ list: LIST, epoch: 4, commitment, wrap, member: alice })).toEqual({ open: true, value: epoch });
    for (const args of [
      { list: LIST, epoch: 4, commitment, wrap, member: bob },
      { list: LIST, epoch: 4, commitment, wrap, member: { key: alice.key, privateKey: bob.privateKey } },
      { list: LIST, epoch: 4, commitment, wrap, member: { key: bob.key, privateKey: alice.privateKey } },
      { list: OTHER_LIST, epoch: 4, commitment, wrap, member: alice },
      { list: LIST, epoch: 5, commitment: commit({ epoch: 5, key: epoch.key }), wrap, member: alice },
    ]) expect(await openWrap(args)).toEqual(closed("refused"));
    for (const bytes of [wrap.subarray(0, 112), concatBytes(wrap, Uint8Array.of(0)), new Uint8Array(0), concatBytes(wrap, wrap)]) {
      expect(await openWrap({ list: LIST, epoch: 4, commitment, wrap: bytes, member: alice })).toEqual(closed("form"));
    }
    const services = newEpochKey(4);
    const serviceWrap = await wrapEpochKey({ list: LIST, epoch: services, member: alice.key });
    expect(await openWrap({ list: LIST, epoch: 4, commitment, wrap: serviceWrap, member: alice })).toEqual(closed("other_key"));
    expect(await openWrap({ list: LIST, epoch: 4, commitment: commit(services), wrap: serviceWrap, member: alice })).toEqual({ open: true, value: services });
    expect(await openWrap({ list: LIST, epoch: 4, commitment: commit(epoch, OTHER_LIST), wrap, member: alice })).toEqual(closed("other_key"));
    expect(await openWrap({ list: LIST, epoch: 4, commitment: commit({ epoch: 5, key: epoch.key }), wrap, member: alice })).toEqual(closed("other_key"));

    const stored = await generateStoredEncryptionKey();
    const member = await readStoredEncryptionKey(stored.secret);
    expect(await openWrap({ list: LIST, epoch: 4, commitment, wrap: reference.wrap(LIST, epoch, member.key), member })).toEqual({ open: true, value: epoch });
    expect(reference.openWrap(LIST, 4, commitment, (await wrapEpochKey({ list: LIST, epoch, member: member.key }))!, member.key, fromBase64Url(stored.secret))).toEqual({ key: bytesToHex(epoch.key) });
  });

  test("no single changed bit opens", async () => {
    const wrap = (await wrapEpochKey({ list: LIST, epoch, member: alice.key }))!;
    const verdicts = new Set<string>();
    for (let bit = 0; bit < wrap.length * 8; bit += 1) verdicts.add(why(await openWrap({ list: LIST, epoch: 4, commitment, wrap: flipped(wrap, bit), member: alice })));
    expect([...verdicts].sort()).toEqual(["form", "refused"]);
  }, 60_000);

  test("commitments (including epoch 0), uniqueness, batch wrapping, text encoding, and invalid arguments", async () => {
    expect([commitment, commitment]).toEqual([reference.commitment(LIST, 4, epoch.key), bytesToHex(sha256(concatBytes(utf8ToBytes("ovis-list-epoch-key/1"), hexToBytes(LIST), u64(4), epoch.key)))]);
    expect(commit({ epoch: 5, key: epoch.key })).not.toBe(commitment);
    expect(commit(epoch, OTHER_LIST)).not.toBe(commitment);
    expect(commit(newEpochKey(4))).not.toBe(commitment);
    for (const list of ["", "5C".repeat(32), "5c".repeat(31), undefined as never]) expect(() => epochKeyCommitment({ list, epoch })).toThrow(ListSealError);
    expect(() => epochKeyCommitment({ list: LIST, epoch: { epoch: 4, key: new Uint8Array(31) } })).toThrow(ListSealError);

    const first = newEpochKey(0);
    const atGenesis = commit(first, "");
    expect([atGenesis, commit(first), commit(first, OTHER_LIST)]).toEqual([
      bytesToHex(sha256(concatBytes(utf8ToBytes("ovis-list-epoch-key/1"), new Uint8Array(32), u64(0), first.key))), atGenesis, atGenesis,
    ]);
    const w0 = await wrapEpochKey({ list: LIST, epoch: first, member: alice.key });
    expect(await openWrap({ list: LIST, epoch: 0, commitment: atGenesis, wrap: w0, member: alice })).toEqual({ open: true, value: first });
    const withList = bytesToHex(sha256(concatBytes(utf8ToBytes("ovis-list-epoch-key/1"), hexToBytes(LIST), u64(0), first.key)));
    expect(await openWrap({ list: LIST, epoch: 0, commitment: withList, wrap: w0, member: alice })).toEqual(closed("other_key"));
    const next = await nextEpoch({ list: LIST, current: first, members: [] });
    expect([next.commitment, next.commitment]).toEqual([commit(next.epoch), reference.commitment(LIST, 1, next.epoch.key)]);
    expect(await openLink({ list: LIST, from: next.epoch, link: next.link, commitment: atGenesis })).toEqual({ open: true, value: first });

    const wraps = await Promise.all(Array.from({ length: 16 }, () => wrapEpochKey({ list: LIST, epoch, member: alice.key })));
    expect([new Set(wraps.map((w) => bytesToHex(w?.subarray(1, 65) ?? new Uint8Array(0)))).size, new Set(wraps.map((w) => bytesToHex(w?.subarray(65) ?? new Uint8Array(0)))).size]).toEqual([16, 16]);

    const offCurve = toBase64Url(flipped(fromBase64Url(alice.key), 8 * 90));
    expect([isListKeyEncoding(offCurve), await wrapEpochKey({ list: LIST, epoch, member: offCurve }), await wrapEpochKey({ list: LIST, epoch, member: "not a key" })]).toEqual([true, null, null]);
    const all = await wrapEpochKeyFor({ list: LIST, epoch, members: [alice.key, offCurve, bob.key, alice.key, ""] });
    expect([all.wraps.map((w) => w.member), all.unwrapped]).toEqual([[alice.key, bob.key], [offCurve, ""]]);
    for (const [i, member] of [alice, bob].entries()) expect(await openWrap({ list: LIST, epoch: 4, commitment, wrap: all.wraps[i]?.wrap, member })).toEqual({ open: true, value: epoch });

    const wrap = (await wrapEpochKey({ list: LIST, epoch, member: alice.key }))!;
    const wire = wrapToText(wrap);
    expect([wire.length, wrapFromText(wire)]).toEqual([LIST_WRAP_TEXT_LENGTH, wrap]);
    for (const bad of [`${wire}=`, wire.slice(0, -1), `${wire}A`, ` ${wire.slice(1)}`, `${wire.slice(0, -1)}\n`, wire.replace(/[-_A-Za-z0-9]$/, "+"), "", undefined as never]) expect(wrapFromText(bad)).toBeNull();
    expect(() => wrapToText(wrap.subarray(1))).toThrow(ListSealError);

    for (const given of [
      { list: "5C".repeat(32), epoch, member: alice.key }, { list: "", epoch, member: alice.key },
      { list: LIST, epoch: { epoch: 4, key: new Uint8Array(31) }, member: alice.key }, { list: LIST, epoch: { epoch: -1, key: epoch.key }, member: alice.key },
      { list: LIST, epoch: { epoch: 1.5, key: epoch.key }, member: alice.key }, { list: LIST, epoch: { epoch: 10 ** 15, key: epoch.key }, member: alice.key },
    ]) {
      const error = await refusal(() => wrapEpochKey(given));
      expect(error instanceof ListSealError && error.reason).toBe("argument");
    }
  });
});

describe("the chain of epochs", () => {
  test("a link opens one epoch back, refuses tampering/wrong context/same key/bad args, and cross-checks with reference", async () => {
    const before = newEpochKey(6), opened = newEpochKey(7), commitment = commit(before);
    const link = await linkEpochs({ list: LIST, opened, previous: before });
    expect(link.length).toBe(LIST_EPOCH_LINK_BYTES);
    expect(await openLink({ list: LIST, from: opened, link, commitment })).toEqual({ open: true, value: before });
    expect(reference.openLink(LIST, opened, commitment, link)).toEqual({ key: bytesToHex(before.key) });
    expect(await openLink({ list: LIST, from: opened, link: reference.link(LIST, opened, before.key), commitment })).toEqual({ open: true, value: before });

    expect(await openLink({ list: OTHER_LIST, from: opened, link, commitment })).toEqual(closed("refused"));
    expect(await openLink({ list: LIST, from: { epoch: 8, key: opened.key }, link, commitment: commit({ epoch: 7, key: before.key }) })).toEqual(closed("refused"));
    expect(await openLink({ list: LIST, from: newEpochKey(7), link, commitment })).toEqual(closed("refused"));
    expect(await openLink({ list: LIST, from: opened, link, commitment: commit(newEpochKey(6)) })).toEqual(closed("other_key"));
    const verdicts = new Set<string>();
    for (let bit = 0; bit < link.length * 8; bit += 1) verdicts.add(why(await openLink({ list: LIST, from: opened, link: flipped(link, bit), commitment })));
    expect([...verdicts].sort()).toEqual(["form", "refused"]);
    for (const bytes of [link.subarray(0, 60), concatBytes(link, Uint8Array.of(0))]) expect(await openLink({ list: LIST, from: opened, link: bytes, commitment })).toEqual(closed("form"));

    const same: EpochKey = { epoch: 7, key: new Uint8Array(before.key) };
    const sameErr = await refusal(() => linkEpochs({ list: LIST, opened: same, previous: before }));
    expect(sameErr instanceof ListSealError && sameErr.reason).toBe("argument");
    const sameLink = reference.link(LIST, same, before.key);
    expect(commit(same)).not.toBe(commitment);
    expect([await openLink({ list: LIST, from: same, link: sameLink, commitment }), reference.openLink(LIST, same, commitment, sameLink)]).toEqual([closed("other_key"), { why: "other_key" }]);

    const c4 = await chain(4);
    const twin: EpochKey = { epoch: 2, key: new Uint8Array(c4.keys[1]!.key) };
    c4.openings.set(2, { commitment: commit(twin), link: reference.link(LIST, twin, c4.keys[1]!.key) });
    c4.openings.set(3, { commitment: c4.openings.get(3)!.commitment, link: reference.link(LIST, c4.keys[3]!, twin.key) });
    expect(await walkBack({ list: LIST, from: c4.keys[3]!, openings: c4.openings })).toEqual({ keys: [c4.keys[3]!, twin], stopped: { epoch: 1, why: "other_key" } });
    expect(bytesToHex((await nextEpoch({ list: LIST, current: before, members: [] })).epoch.key)).not.toBe(bytesToHex(before.key));

    for (const given of [
      { list: LIST, opened: newEpochKey(3), previous: newEpochKey(3) }, { list: LIST, opened: newEpochKey(3), previous: newEpochKey(1) },
      { list: LIST, opened: newEpochKey(2), previous: newEpochKey(3) }, { list: "", opened: newEpochKey(1), previous: newEpochKey(0) },
    ]) expect(await refusal(() => linkEpochs(given))).toBeInstanceOf(ListSealError);
    const e0 = newEpochKey(0);
    expect(await openLink({ list: LIST, from: e0, link: new Uint8Array(61), commitment: commit(e0) })).toEqual(closed("form"));
  });

  test("walking back yields earlier keys, respects bounds, stops on broken/uncommitted entries, and never throws", async () => {
    const { keys, openings } = await chain(12);
    expect(await walkBack({ list: LIST, from: keys[11]!, openings })).toEqual({ keys: [...keys].reverse(), stopped: null });
    expect(await walkBack({ list: LIST, from: keys[11]!, to: 9, openings })).toEqual({ keys: [keys[11]!, keys[10]!, keys[9]!], stopped: null });
    expect(await walkBack({ list: LIST, from: keys[0]!, openings })).toEqual({ keys: [keys[0]!], stopped: null });

    const bounded = await walkBack({ list: LIST, from: keys[11]!, openings, max: 4 });
    expect(bounded).toEqual({ keys: [keys[11]!, keys[10]!, keys[9]!, keys[8]!, keys[7]!], stopped: { epoch: 6, why: "bound" } });
    expect(await walkBack({ list: LIST, from: bounded.keys.at(-1)!, openings })).toEqual({ keys: [...keys.slice(0, 8)].reverse(), stopped: null });
    expect(await walkBack({ list: LIST, from: keys[11]!, openings, max: 0 })).toEqual({ keys: [keys[11]!], stopped: { epoch: 10, why: "bound" } });

    const c6 = await chain(6);
    const from6 = c6.keys[5]!;
    const reached = [c6.keys[5]!, c6.keys[4]!, c6.keys[3]!];
    const without = (ep: number, opening?: EpochOpening) => { const m = new Map(c6.openings); if (opening) m.set(ep, opening); else m.delete(ep); return m; };
    const three = c6.openings.get(3)!, two = c6.openings.get(2)!;
    const stopCases: [Parameters<typeof walkBack>[0], { keys: EpochKey[]; stopped: { epoch: number; why: CannotOpen } }][] = [
      [{ list: LIST, from: from6, openings: without(2) }, { keys: reached, stopped: { epoch: 2, why: "missing" } }],
      [{ list: LIST, from: from6, openings: without(3, { commitment: three.commitment }) }, { keys: reached, stopped: { epoch: 2, why: "missing" } }],
      [{ list: LIST, from: from6, openings: without(3, { commitment: three.commitment, link: null }) }, { keys: reached, stopped: { epoch: 2, why: "missing" } }],
      [{ list: LIST, from: from6, openings: without(3, { commitment: three.commitment, link: flipped(three.link!, 200) }) }, { keys: reached, stopped: { epoch: 2, why: "refused" } }],
      [{ list: LIST, from: from6, openings: without(3, { commitment: three.commitment, link: c6.openings.get(4)?.link ?? null }) }, { keys: reached, stopped: { epoch: 2, why: "refused" } }],
      [{ list: LIST, from: from6, openings: without(2, { commitment: commit(newEpochKey(2)), link: two.link ?? null }) }, { keys: reached, stopped: { epoch: 2, why: "other_key" } }],
      [{ list: OTHER_LIST, from: from6, openings: c6.openings }, { keys: [], stopped: { epoch: 5, why: "other_key" } }],
      [{ list: LIST, from: from6, to: 9, openings: c6.openings }, { keys: [from6], stopped: { epoch: 9, why: "missing" } }],
      [{ list: LIST, from: { epoch: 5, key: new Uint8Array(3) }, openings: c6.openings }, { keys: [], stopped: { epoch: 0, why: "form" } }],
    ];
    for (const [args, want] of stopCases) expect(await walkBack(args)).toEqual(want);

    const c4 = await chain(4);
    const from4 = c4.keys[3]!;
    const silent = new Map(c4.openings); silent.delete(3);
    expect(await walkBack({ list: LIST, from: { epoch: 3, key: newEpochKey(3).key }, openings: c4.openings })).toEqual({ keys: [], stopped: { epoch: 3, why: "other_key" } });
    expect(await walkBack({ list: LIST, from: { epoch: 2, key: from4.key }, openings: c4.openings })).toEqual({ keys: [], stopped: { epoch: 2, why: "other_key" } });
    expect(await walkBack({ list: LIST, from: from4, openings: silent })).toEqual({ keys: [], stopped: { epoch: 3, why: "missing" } });
    expect(await walkBack({ list: LIST, from: from4, to: 3, openings: silent })).toEqual({ keys: [], stopped: { epoch: 3, why: "missing" } });
    expect(await walkBack({ list: LIST, from: from4, openings: new Map(c4.openings).set(3, { commitment: "not a hash", link: null }) })).toEqual({ keys: [], stopped: { epoch: 3, why: "form" } });
    expect(await walkBack({ list: "5C".repeat(32), from: from4, openings: c4.openings })).toEqual({ keys: [], stopped: { epoch: 3, why: "form" } });
    expect((await walkBack({ list: LIST, from: from4, to: 3, openings: c4.openings })).keys).toEqual([from4]);

    const throwing = (ep: number) => new Map(c4.openings).set(ep, { get commitment(): string { throw new Error("a getter that throws"); } });
    expect(await walkBack({ list: LIST, from: from4, openings: throwing(1) })).toEqual({ keys: [c4.keys[3]!, c4.keys[2]!], stopped: { epoch: 1, why: "unavailable" } });
    expect(await walkBack({ list: LIST, from: from4, openings: throwing(3) })).toEqual({ keys: [], stopped: { epoch: 3, why: "unavailable" } });
    for (const junk of [null, undefined, {}, 7, "text", [[0, null]]]) {
      const walk = await walkBack({ list: LIST, from: from4, openings: junk as never });
      expect(walk.keys).toEqual([]);
      expect(walk.stopped?.why === "unavailable" || walk.stopped?.why === "missing").toBe(true);
    }
    expect(await walkBack(null as never)).toEqual({ keys: [], stopped: { epoch: 0, why: "unavailable" } });
    expect(await walkBack(undefined as never)).toEqual({ keys: [], stopped: { epoch: 0, why: "unavailable" } });
    expect(await walkBack({ list: LIST, from: null as never, openings: c4.openings })).toEqual({ keys: [], stopped: { epoch: 0, why: "form" } });
  });

  test("no walk opens more than LIST_EPOCH_WALK_MAX links, whatever it is asked", async () => {
    const { keys, openings } = await chain(LIST_EPOCH_WALK_MAX + 3);
    const from = keys.at(-1)!;
    for (const max of [undefined, LIST_EPOCH_WALK_MAX + 100, Number.MAX_SAFE_INTEGER, -1, Number.NaN]) {
      const walk = await walkBack({ list: LIST, from, openings, ...(max === undefined ? {} : { max }) });
      expect([walk.keys.length, walk.stopped]).toEqual([LIST_EPOCH_WALK_MAX + 1, { epoch: 1, why: "bound" }]);
    }
  }, 120_000);
});

describe("a sealed field", () => {
  const epoch = newEpochKey(2);
  const place = { list: LIST, seq: 7 };

  test("opens to sorted fields for its place/epoch only, checks entry 0 rules, nonces, reference interop, and plaintext form", async () => {
    const sealed = await seal({ place, epoch, fields: [...NAMES].reverse() });
    const opened = await openSealed({ place, epoch, sealed });
    expect([opened.open && shown(opened.value), sealed.length, sealed[0]]).toEqual([shown(NAMES), LIST_SEALED_PAD_BYTES + LIST_SEALED_OVERHEAD, 1]);

    for (const args of [
      { place: { list: OTHER_LIST, seq: 7 }, epoch, sealed }, { place: { list: LIST, seq: 6 }, epoch, sealed },
      { place: { list: LIST, seq: 8 }, epoch, sealed }, { place: { list: "", seq: 0 }, epoch: { epoch: 0, key: epoch.key }, sealed },
      { place, epoch: { epoch: 3, key: epoch.key }, sealed }, { place, epoch: { epoch: 1, key: epoch.key }, sealed }, { place, epoch: newEpochKey(2), sealed },
    ]) expect(await openSealed(args)).toEqual(closed("refused"));

    const first = newEpochKey(0);
    const place0 = { list: "", seq: 0 };
    const sealed0 = await seal({ place: place0, epoch: first, fields: NAMES });
    const opened0 = await openSealed({ place: place0, epoch: first, sealed: sealed0 });
    expect(opened0.open && shown(opened0.value)).toEqual(shown(NAMES));
    expect(await openSealed({ place: { list: "00".repeat(32), seq: 1 }, epoch: first, sealed: sealed0 })).toEqual(closed("refused"));
    for (const bad of [{ list: LIST, seq: 0 }, { list: "", seq: 1 }, { list: "5C".repeat(32), seq: 1 }, { list: LIST, seq: -1 }, { list: LIST, seq: 1.5 }, { list: LIST, seq: 10 ** 15 }]) {
      expect(await openSealed({ place: bad, epoch: first, sealed: sealed0 })).toEqual(closed("form"));
      expect(await refusal(() => seal({ place: bad, epoch: first, fields: NAMES }))).toBeInstanceOf(ListSealError);
    }

    for (const number of [1, 2, 7]) {
      const key = newEpochKey(number);
      for (const plaintext of [utf8ToBytes(LIST_SEALED_PREFIX), writeFieldsUnder(LIST_SEALED_PREFIX, NAMES)]) {
        const s = reference.seal("", 0, key, plaintext);
        expect([await openSealed({ place: place0, epoch: key, sealed: s }), reference.openSealed("", 0, key, s)]).toEqual([closed("form"), { why: "form" }]);
      }
      const err = await refusal(() => seal({ place: place0, epoch: key, fields: NAMES }));
      expect(err instanceof ListSealError && err.reason).toBe("argument");
    }
    const ref0 = await openSealed({ place: place0, epoch: first, sealed: reference.seal("", 0, first, writeFieldsUnder(LIST_SEALED_PREFIX, NAMES)) });
    expect(ref0.open && shown(ref0.value)).toEqual(shown(NAMES));
    expect(await openSealed({ place: place0, epoch: first, sealed: reference.seal("", 0, first, utf8ToBytes(LIST_SEALED_PREFIX)) })).toEqual({ open: true, value: [] });

    const many = await Promise.all(Array.from({ length: 256 }, () => seal({ place, epoch, fields: NAMES })));
    expect([new Set(many.map((b) => bytesToHex(b.subarray(1, 13)))).size, new Set(many.map((b) => bytesToHex(b.subarray(13)))).size]).toEqual([256, 256]);

    const fromRef = await openSealed({ place, epoch, sealed: reference.seal(LIST, 7, epoch, writeFieldsUnder(LIST_SEALED_PREFIX, NAMES)) });
    expect(fromRef.open && shown(fromRef.value)).toEqual(shown(NAMES));
    expect(reference.openSealed(LIST, 7, epoch, await seal({ place, epoch, fields: NAMES }))).toEqual({ fields: shown(NAMES) as never });

    for (const plaintext of [
      writeFieldsUnder("ovis-list/1", NAMES), writeFieldsUnder(LIST_SEALED_PREFIX, NAMES).subarray(0, 40),
      concatBytes(writeFieldsUnder(LIST_SEALED_PREFIX, [text("os", "linux")]), writeFieldsUnder("", [text("label", "Phone")])),
      concatBytes(writeFieldsUnder(LIST_SEALED_PREFIX, NAMES), Uint8Array.of(0)), utf8ToBytes("ovis-list-sealed/2"),
    ]) expect(await openSealed({ place, epoch, sealed: reference.seal(LIST, 7, epoch, plaintext) })).toEqual(closed("form"));
    expect(await openSealed({ place, epoch, sealed: reference.seal(LIST, 7, epoch, utf8ToBytes(LIST_SEALED_PREFIX)) })).toEqual({ open: true, value: [] });
  });

  test("no single changed bit opens", async () => {
    const sealed = await seal({ place, epoch, fields: [text("label", "Phone")] });
    const verdicts = new Set<string>();
    for (let bit = 0; bit < sealed.length * 8; bit += 1) verdicts.add(why(await openSealed({ place, epoch, sealed: flipped(sealed, bit) })));
    expect([...verdicts].sort()).toEqual(["form", "refused"]);
    for (const bytes of [sealed.subarray(0, sealed.length - 1), concatBytes(sealed, Uint8Array.of(0)), sealed.subarray(1)]) expect((await openSealed({ place, epoch, sealed: bytes })).open).toBe(false);
  });

  test("size limits, 256-byte padding, pad field placement/stripping, and commitment enforcement", async () => {
    const largest = Math.floor((LIST_BODY_MAX - LIST_SEALED_OVERHEAD) / LIST_SEALED_PAD_BYTES) * LIST_SEALED_PAD_BYTES;
    const room = largest - LIST_SEALED_PREFIX.length - (8 + "label".length) - (8 + "pad".length);
    const fits = await seal({ place, epoch, fields: [{ name: "label", value: new Uint8Array(room) }] });
    expect(fits.length).toBe(largest + LIST_SEALED_OVERHEAD);
    const openedFits = await openSealed({ place, epoch, sealed: fits });
    expect(openedFits.open && openedFits.value.map((f) => [f.name, f.value.length])).toEqual([["label", room]]);
    for (const fields of [
      [{ name: "label", value: new Uint8Array(room + 1) }], [text("Label", "Phone")], [text("label", "Phone"), text("label", "Laptop")],
      [text("", "Phone")], [text("label", "Phone"), text("pad", "")], [{ name: "pad", value: new Uint8Array(40) }],
    ]) {
      const error = await refusal(() => seal({ place, epoch, fields }));
      expect(error instanceof ListSealError && error.reason).toBe("fields");
    }
    expect(await openSealed({ place, epoch, sealed: new Uint8Array(LIST_BODY_MAX + 1).fill(1) })).toEqual(closed("form"));

    const prefix = LIST_SEALED_PREFIX.length;
    const lengths: number[] = [];
    for (const size of [0, 1, 5, 48, 200, 256 - prefix - 16 - 5 - 3, 256 - prefix - 16 - 5 - 3 + 1, 300, 700]) {
      const sealed = await seal({ place, epoch, fields: [{ name: "label", value: new Uint8Array(size).fill(0x41) }] });
      lengths.push(sealed.length - LIST_SEALED_OVERHEAD);
      expect((sealed.length - LIST_SEALED_OVERHEAD) % LIST_SEALED_PAD_BYTES).toBe(0);
      const opened = await openSealed({ place, epoch, sealed });
      expect(opened.open && opened.value.map((f) => [f.name, f.value.length])).toEqual([["label", size]]);
    }
    expect(lengths).toEqual([256, 256, 256, 256, 256, 256, 512, 512, 768]);
    expect((await seal({ place, epoch, fields: [] })).length).toBe(256 + LIST_SEALED_OVERHEAD);
    expect((await seal({ place, epoch, fields: NAMES })).length).toBe((await seal({ place, epoch, fields: [text("label", "A")] })).length);

    const padded = await seal({ place, epoch, fields: [text("zone", "home"), text("label", "Phone")] });
    const plaintext = gcm(reference.sub(epoch.key, "ovis-list-seal/1"), padded.subarray(1, 13), reference.sealedData(LIST, 7, 2)).decrypt(padded.subarray(13));
    const fields = refFields(plaintext);
    expect([fields.map(([n]) => n), plaintext.length, fields[1]?.[1]]).toEqual([["label", "pad", "zone"], 256, "\0".repeat(256 - 18 - 18 - 11 - 16)]);
    const openedPadded = await openSealed({ place, epoch, sealed: padded });
    expect(openedPadded.open && shown(openedPadded.value)).toEqual([["label", "Phone"], ["zone", "home"]]);
    for (const rawPlain of [writeFieldsUnder(LIST_SEALED_PREFIX, [text("label", "Phone"), text("pad", "not zero bytes")]), writeFieldsUnder(LIST_SEALED_PREFIX, [text("label", "Phone")])]) {
      const res = await openSealed({ place, epoch, sealed: reference.seal(LIST, 7, epoch, rawPlain) });
      expect(res.open && shown(res.value)).toEqual([["label", "Phone"]]);
    }

    const commitment = commit(epoch);
    expect((await sealFields({ place, epoch, commitment, fields: NAMES })).length).toBe(256 + LIST_SEALED_OVERHEAD);
    for (const [what, other] of [["another key's", commit(newEpochKey(2))], ["another epoch's", commit({ epoch: 3, key: epoch.key })], ["another list's", commit(epoch, OTHER_LIST)]] as const) {
      const error = await refusal(() => sealFields({ place, epoch, commitment: other, fields: NAMES }));
      expect(error instanceof ListSealError && error.reason, what).toBe("other_key");
    }
    for (const junk of [undefined, null, "", "5C".repeat(32), commitment.slice(1), 7]) {
      const error = await refusal(() => sealFields({ place, epoch, commitment: junk as string, fields: NAMES }));
      expect(error instanceof ListSealError && error.reason).toBe("argument");
    }
    const first = newEpochKey(0), atGenesis = commit(first, "");
    for (const p of [{ list: "", seq: 0 }, place]) expect((await openSealed({ place: p, epoch: first, sealed: await sealFields({ place: p, epoch: first, commitment: atGenesis, fields: NAMES }) })).open).toBe(true);
    const later = await refusal(() => sealFields({ place: { list: "", seq: 0 }, epoch, commitment, fields: NAMES }));
    expect(later instanceof ListSealError && later.reason).toBe("argument");
  });
});

describe("a removal and an addition", () => {
  test("after a removal the member that left reads its removal and nothing sealed after it, and the others read on", async () => {
    const first = newEpochKey(0);
    const before = await wrapEpochKeyFor({ list: LIST, epoch: first, members: [alice, bob, carol].map((m) => m.key) });
    const removal = await seal({ place: { list: LIST, seq: 5 }, epoch: first, fields: [text("label", "Carol's phone")] });
    const next = await nextEpoch({ list: LIST, current: first, members: [alice.key, bob.key] });
    const after = await seal({ place: { list: LIST, seq: 6 }, epoch: next.epoch, fields: [text("label", "New laptop")] });
    expect([next.epoch.epoch, next.commitment, next.wraps.map((w) => w.member), next.unwrapped]).toEqual([1, commit(next.epoch), [alice.key, bob.key], []]);

    const carolsWrap = before.wraps.find((w) => w.member === carol.key)?.wrap;
    const carolsKey = await openWrap({ list: LIST, epoch: 0, commitment: commit(first), wrap: carolsWrap, member: carol });
    if (!carolsKey.open) throw new Error("Carol's wrap did not open");
    expect((await openSealed({ place: { list: LIST, seq: 5 }, epoch: carolsKey.value, sealed: removal })).open).toBe(true);
    expect(await openSealed({ place: { list: LIST, seq: 6 }, epoch: carolsKey.value, sealed: after })).toEqual(closed("refused"));
    expect(await openSealed({ place: { list: LIST, seq: 6 }, epoch: { epoch: 1, key: carolsKey.value.key }, sealed: after })).toEqual(closed("refused"));
    for (const wrap of [...next.wraps.map((w) => w.wrap), carolsWrap]) expect(await openWrap({ list: LIST, epoch: 1, commitment: next.commitment, wrap, member: carol })).toEqual(closed("refused"));
    expect(await openLink({ list: LIST, from: { epoch: 1, key: carolsKey.value.key }, link: next.link, commitment: commit(first) })).toEqual(closed("refused"));

    for (const [i, member] of [alice, bob].entries()) {
      const opened = await openWrap({ list: LIST, epoch: 1, commitment: next.commitment, wrap: next.wraps[i]?.wrap, member });
      if (!opened.open) throw new Error("a member that stayed has no key");
      expect((await openSealed({ place: { list: LIST, seq: 6 }, epoch: opened.value, sealed: after })).open).toBe(true);
      expect(await walkBack({ list: LIST, from: opened.value, openings: new Map([[0, { commitment: commit(first) }], [1, { commitment: next.commitment, link: next.link }]]) })).toEqual({ keys: [next.epoch, first], stopped: null });
    }
  });

  test("a member added later is given the current key and reads the whole history", async () => {
    const keys = [newEpochKey(0)];
    const openings = new Map<number, EpochOpening>([[0, { commitment: commit(keys[0]!) }]]);
    const sealed: Uint8Array[] = [await seal({ place: { list: "", seq: 0 }, epoch: keys[0]!, fields: [text("label", "entry 0")] })];
    for (let seq = 1; seq <= 6; seq += 1) {
      const current = keys.at(-1)!;
      sealed.push(await seal({ place: { list: LIST, seq }, epoch: current, fields: [text("label", `entry ${seq}`)] }));
      if (seq % 2 === 0) {
        const next = await nextEpoch({ list: LIST, current, members: [alice.key] });
        keys.push(next.epoch);
        openings.set(next.epoch.epoch, { commitment: next.commitment, link: next.link });
      }
    }
    const current = keys.at(-1)!;
    const given = await openWrap({ list: LIST, epoch: current.epoch, commitment: openings.get(current.epoch)?.commitment ?? "", wrap: await wrapEpochKey({ list: LIST, epoch: current, member: bob.key }), member: bob });
    if (!given.open) throw new Error("the new member has no key");
    const walk = await walkBack({ list: LIST, from: given.value, openings });
    expect(walk.stopped).toBeNull();
    const byEpoch = new Map(walk.keys.map((k) => [k.epoch, k]));
    const labels: string[] = [];
    for (const [seq, bytes] of sealed.entries()) {
      const opened = await openSealed({ place: { list: seq === 0 ? "" : LIST, seq }, epoch: byEpoch.get(seq === 0 ? 0 : Math.floor((seq - 1) / 2)), sealed: bytes });
      labels.push(opened.open ? (shown(opened.value)[0]?.[1] ?? "") : opened.why);
    }
    expect(labels).toEqual(["entry 0", "entry 1", "entry 2", "entry 3", "entry 4", "entry 5", "entry 6"]);
  });
});

describe("what cannot be opened is a result, never a throw", () => {
  test("missing, junk, non-Uint8Array, wrong key usage, and WebCrypto faults all produce structured results", async () => {
    const epoch = newEpochKey(1), commitment = commit(epoch), before = newEpochKey(0);
    const wrap = (await wrapEpochKey({ list: LIST, epoch, member: alice.key }))!;
    const sealed = await seal({ place: { list: LIST, seq: 1 }, epoch, fields: NAMES });
    const link = await linkEpochs({ list: LIST, opened: epoch, previous: before });

    for (const nothing of [null, undefined]) {
      expect(await openWrap({ list: LIST, epoch: 1, commitment, wrap: nothing, member: alice })).toEqual(closed("missing"));
      expect(await openLink({ list: LIST, from: epoch, link: nothing, commitment })).toEqual(closed("missing"));
      expect(await openSealed({ place: { list: LIST, seq: 1 }, epoch, sealed: nothing })).toEqual(closed("missing"));
      expect(await openSealed({ place: { list: LIST, seq: 1 }, epoch: nothing, sealed: new Uint8Array(64) })).toEqual(closed("missing"));
    }
    for (const value of [new Uint8Array(0), new Uint8Array(113), new Uint8Array(61), crypto.getRandomValues(new Uint8Array(113)), crypto.getRandomValues(new Uint8Array(300)), "text", 7, {}, [], Number.NaN] as unknown[]) {
      for (const res of await Promise.all([
        openWrap({ list: LIST, epoch: 1, commitment, wrap: value as Uint8Array, member: alice }),
        openLink({ list: LIST, from: epoch, link: value as Uint8Array, commitment }),
        openSealed({ place: { list: LIST, seq: 1 }, epoch, sealed: value as Uint8Array }),
        openSealed({ place: { list: LIST, seq: 1 }, epoch: value as EpochKey, sealed: new Uint8Array(64) }),
        openWrap({ list: value as string, epoch: 1, commitment, wrap, member: alice }),
        openWrap({ list: LIST, epoch: value as number, commitment, wrap, member: alice }),
        openWrap({ list: LIST, epoch: 1, commitment: value as string, wrap, member: alice }),
        openWrap({ list: LIST, epoch: 1, commitment, wrap, member: value as MemberEncryptionKey }),
        openWrap({ list: LIST, epoch: 1, commitment, wrap, member: { key: alice.key, privateKey: value as CryptoKey } }),
        openSealed({ place: value as { list: string; seq: number }, epoch, sealed: new Uint8Array(64) }),
      ])) expect(res.open).toBe(false);
    }
    expect([(await openWrap(null as never)).open, (await openLink(null as never)).open, (await openSealed(null as never)).open]).toEqual([false, false, false]);

    expect(await openWrap({ list: LIST, epoch: 1, commitment, wrap: Array.from(wrap) as never, member: alice })).toEqual(closed("form"));
    expect(await openSealed({ place: { list: LIST, seq: 1 }, epoch, sealed: Array.from(sealed) as never })).toEqual(closed("form"));
    expect(await openLink({ list: LIST, from: epoch, link: Array.from(new Uint8Array(61)) as never, commitment })).toEqual(closed("form"));
    let copied = 0;
    class Watched extends Uint8Array { override get length(): number { copied += 1; return super.length; } }
    const huge = new Watched(LIST_BODY_MAX + 1);
    copied = 0;
    expect(await openSealed({ place: { list: LIST, seq: 1 }, epoch, sealed: huge })).toEqual(closed("form"));
    expect(copied).toBeLessThanOrEqual(2);

    const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const sKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", signing.publicKey)));
    expect(await openWrap({ list: LIST, epoch: 1, commitment, wrap: await wrapEpochKey({ list: LIST, epoch, member: sKey }), member: { key: sKey, privateKey: signing.privateKey } })).toEqual(closed("unavailable"));

    const fault = new DOMException("The runtime failed", "NotSupportedError");
    await withSpy(crypto.subtle, "importKey", async (broken) => {
      broken.mockRejectedValue(fault);
      expect(await openWrap({ list: LIST, epoch: 1, commitment, wrap, member: alice })).toEqual(closed("unavailable"));
      expect(await openSealed({ place: { list: LIST, seq: 1 }, epoch, sealed })).toEqual(closed("unavailable"));
      expect(await openLink({ list: LIST, from: epoch, link, commitment: commit(before) })).toEqual(closed("unavailable"));
      expect(await walkBack({ list: LIST, from: epoch, openings: new Map([[0, { commitment: commit(before) }], [1, { commitment, link }]]) })).toEqual({ keys: [epoch], stopped: { epoch: 0, why: "unavailable" } });
      expect([await refusal(() => seal({ place: { list: LIST, seq: 1 }, epoch, fields: NAMES })), await refusal(() => wrapEpochKey({ list: LIST, epoch, member: alice.key }))]).toEqual([fault, fault]);
    });
    expect(await openWrap({ list: LIST, epoch: 1, commitment, wrap, member: alice })).toEqual({ open: true, value: epoch });

    await withSpy(crypto.subtle, "decrypt", async (broken) => {
      broken.mockRejectedValue(fault);
      expect(await openSealed({ place: { list: LIST, seq: 1 }, epoch, sealed })).toEqual(closed("unavailable"));
    });
    expect(await openSealed({ place: { list: LIST, seq: 2 }, epoch, sealed })).toEqual(closed("refused"));
  });
});

describe("what is handed over is read once", () => {
  test("keys, bytes, batches, nextEpoch, links, and sealed fields are unaffected by concurrent caller mutation", async () => {
    const epoch = newEpochKey(3), kept: EpochKey = { epoch: 3, key: new Uint8Array(epoch.key) }, place = { list: LIST, seq: 9 };
    const sealing = seal({ place, epoch, fields: NAMES });
    epoch.key.fill(0);
    const sealed = await sealing;
    expect((await openSealed({ place, epoch: kept, sealed })).open).toBe(true);

    const handed = new Uint8Array(sealed), key: EpochKey = { epoch: 3, key: new Uint8Array(kept.key) };
    const reading = openSealed({ place, epoch: key, sealed: handed });
    handed.fill(0); key.key.fill(0);
    expect((await reading).open).toBe(true);

    const wrapKey: EpochKey = { epoch: 3, key: new Uint8Array(kept.key) };
    const wrapping = wrapEpochKey({ list: LIST, epoch: wrapKey, member: alice.key });
    wrapKey.key.fill(0);
    const wrapHanded = new Uint8Array((await wrapping)!);
    const opening = openWrap({ list: LIST, epoch: 3, commitment: commit(kept), wrap: wrapHanded, member: alice });
    wrapHanded.fill(0);
    expect(await opening).toEqual({ open: true, value: kept });

    const bEpoch: { epoch: number; key: Uint8Array } = { epoch: 3, key: new Uint8Array(kept.key) };
    const members = [alice.key, bob.key];
    const given: { list: string; epoch: EpochKey; members: string[] } = { list: LIST, epoch: bEpoch, members };
    const batch = wrapEpochKeyFor(given);
    bEpoch.key.fill(0); bEpoch.epoch = 9; members.push(carol.key); given.list = OTHER_LIST; given.epoch = newEpochKey(3); given.members = [carol.key];
    const made = await batch;
    expect(made.wraps.map((w) => w.member)).toEqual([alice.key, bob.key]);
    for (const [i, member] of [alice, bob].entries()) expect(await openWrap({ list: LIST, epoch: 3, commitment: commit(kept), wrap: made.wraps[i]?.wrap, member })).toEqual({ open: true, value: kept });

    expect(await wrapEpochKeyFor({ list: LIST, epoch: newEpochKey(1), members: [] })).toEqual({ wraps: [], unwrapped: [] });
    for (const bad of [{ list: "", epoch: newEpochKey(1), members: [] }, { list: LIST, epoch: { epoch: 1, key: new Uint8Array(31) }, members: [] }, { list: LIST, epoch: newEpochKey(1), members: null as never }]) {
      const error = await refusal(() => wrapEpochKeyFor(bad));
      expect(error instanceof ListSealError && error.reason).toBe("argument");
    }

    const current = newEpochKey(0), kept0: EpochKey = { epoch: 0, key: new Uint8Array(current.key) }, staying = [alice.key, bob.key];
    const nextGiven = { list: LIST, current, members: staying };
    const making = nextEpoch(nextGiven);
    staying.push(carol.key); current.key.fill(0); nextGiven.members = [carol.key]; nextGiven.list = OTHER_LIST;
    const next = await making;
    expect([next.wraps.map((w) => w.member), next.unwrapped, next.commitment]).toEqual([[alice.key, bob.key], [], commit(next.epoch)]);
    for (const { wrap } of next.wraps) expect(await openWrap({ list: LIST, epoch: 1, commitment: next.commitment, wrap, member: carol })).toEqual(closed("refused"));
    for (const [i, member] of [alice, bob].entries()) expect(await openWrap({ list: LIST, epoch: 1, commitment: next.commitment, wrap: next.wraps[i]?.wrap, member })).toEqual({ open: true, value: next.epoch });
    expect(await openLink({ list: LIST, from: next.epoch, link: next.link, commitment: commit(kept0) })).toEqual({ open: true, value: kept0 });

    const opened = newEpochKey(2), previous = newEpochKey(1);
    const keptOpened: EpochKey = { epoch: 2, key: new Uint8Array(opened.key) }, keptPrevious: EpochKey = { epoch: 1, key: new Uint8Array(previous.key) };
    const linkGiven = { list: LIST, opened, previous };
    const linking = linkEpochs(linkGiven);
    opened.key.fill(0); previous.key.fill(0); linkGiven.list = OTHER_LIST;
    const linkHanded = new Uint8Array(await linking), from: EpochKey = { epoch: 2, key: new Uint8Array(keptOpened.key) };
    const openGiven = { list: LIST, from, link: linkHanded, commitment: commit(keptPrevious) };
    const readLink = openLink(openGiven);
    linkHanded.fill(0); from.key.fill(0); openGiven.list = OTHER_LIST;
    expect(await readLink).toEqual({ open: true, value: keptPrevious });

    const value = utf8ToBytes("Home laptop"), fields: ListField[] = [{ name: "label", value }], sealPlace = { list: LIST, seq: 4 };
    const sealGiven = { place: sealPlace, epoch: keptOpened, commitment: commit(keptOpened), fields };
    const sealing2 = sealFields(sealGiven);
    value.fill(0x58); fields.push(text("os", "linux")); sealPlace.seq = 5; sealGiven.fields = [];
    const read2 = await openSealed({ place: { list: LIST, seq: 4 }, epoch: keptOpened, sealed: await sealing2 });
    expect(read2.open && shown(read2.value)).toEqual([["label", "Home laptop"]]);
    const notBytes = await refusal(() => sealFields({ place: { list: LIST, seq: 4 }, epoch: keptOpened, commitment: commit(keptOpened), fields: [{ name: "label", value: 4096 as never }] }));
    expect(notBytes instanceof ListSealError && notBytes.reason).toBe("fields");
  });

  test("walkBack snapshots openings, accepts ReadonlyMap views and only queries walked epochs", async () => {
    const c5 = await chain(5);
    const from: EpochKey = { epoch: 4, key: new Uint8Array(c5.keys[4]!.key) };
    const given = { list: LIST, from, openings: c5.openings };
    const walking = walkBack(given);
    for (const opening of c5.openings.values()) { opening.link?.fill(0); opening.commitment = "00".repeat(32); }
    c5.openings.clear(); from.key.fill(0); given.list = OTHER_LIST;
    expect(await walking).toEqual({ keys: [...c5.keys].reverse(), stopped: null });

    const c6 = await chain(6);
    const asked: number[] = [];
    class ReadOnly implements ReadonlyMap<number, EpochOpening> {
      get size() { return c6.openings.size; }
      get(ep: number) { asked.push(ep); return c6.openings.get(ep); }
      has(ep: number) { return c6.openings.has(ep); }
      forEach(run: (v: EpochOpening, k: number, m: ReadonlyMap<number, EpochOpening>) => void) { c6.openings.forEach((v, k) => run(v, k, this)); }
      entries() { return c6.openings.entries(); }
      keys() { return c6.openings.keys(); }
      values() { return c6.openings.values(); }
      [Symbol.iterator]() { return c6.openings[Symbol.iterator](); }
    }
    const view = new ReadOnly();
    expect(view instanceof Map).toBe(false);
    expect(await walkBack({ list: LIST, from: c6.keys[5]!, openings: view })).toEqual({ keys: [...c6.keys].reverse(), stopped: null });
    asked.length = 0;
    expect(await walkBack({ list: LIST, from: c6.keys[5]!, to: 3, openings: view })).toEqual({ keys: [c6.keys[5]!, c6.keys[4]!, c6.keys[3]!], stopped: null });
    expect([...new Set(asked)].sort()).toEqual([3, 4, 5]);
    expect(await walkBack({ list: LIST, from: c6.keys[5]!, openings: { get: (ep: number) => c6.openings.get(ep) } as unknown as ReadonlyMap<number, EpochOpening> })).toEqual({ keys: [...c6.keys].reverse(), stopped: null });
    expect(await walkBack({ list: LIST, from: c6.keys[5]!, openings: Object.freeze(new Map(c6.openings)) })).toEqual({ keys: [...c6.keys].reverse(), stopped: null });
  });

  test("the key a join line gives opens a wrap made to the invite's key, and signs nothing", async () => {
    const service = "https://accounts.ovis.test";
    const invite = await newInvite(service, "TEST-ONLY-account", LIST);
    const line = await readJoinLine(invite.line, { service, followsLists: true });
    expect([line.key, line.encryptionKey.extractable, line.encryptionKey.usages]).toEqual([invite.key, false, ["deriveBits"]]);
    const epoch = newEpochKey(2), commitment = commit(epoch);
    const wrap = await wrapEpochKey({ list: LIST, epoch, member: invite.key });
    expect(await openWrap({ list: LIST, epoch: 2, commitment, wrap, member: { key: line.key, privateKey: line.encryptionKey } })).toEqual({ open: true, value: epoch });
    expect(await openWrap({ list: LIST, epoch: 2, commitment, wrap, member: { key: alice.key, privateKey: line.encryptionKey } })).toEqual(closed("refused"));
  });
});
