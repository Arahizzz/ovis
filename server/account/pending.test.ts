/**
 * Redeemed, waiting for its key confirm (device-row-states rows S31, T71, T72): a code admits nobody by being redeemed.
 * The device names its key, then gets a fresh challenge, proves the key over it, and waits in memory until the PC's
 * screen approves that one key.
 */
import { expect, test } from "bun:test";
import { signPairProof } from "../../shared/pair-fingerprint.ts";
import { phone as device, SERVER_ID as SERVER } from "./pairing.test-helpers.ts";
import { PENDING_MS, PENDING_PER_CODE, PENDING_TOTAL, PendingLimitError, PendingRedemptions } from "./pending.ts";

function store() {
  let now = 1_000_000;
  const dropped: { key: string; label: string; reason: string }[] = [];
  const released: { codeId: string; key: string }[] = [];
  const pending = new PendingRedemptions({
    serverId: SERVER, now: () => now,
    journalDrop: (entry) => { dropped.push(entry); },
    release: (codeId, key) => { released.push({ codeId, key }); },
  });
  return { pending, dropped, released, advance: (ms: number) => { now += ms; } };
}

async function proved(pending: PendingRedemptions, code: string, label = "Phone", via: "relay" | "address" = "relay", codeId = `id-${code}`) {
  const phone = await device();
  const { challenge } = pending.name(code, label, phone.spki, via, undefined, { codeId });
  const entry = await pending.prove(challenge, await signPairProof(SERVER, challenge, phone.spki, phone.keys.privateKey));
  if (entry === null) throw new Error("The proof was refused");
  return { phone, entry, challenge };
}

test("T71: a redeemed code waits as a pending redemption with the fingerprint of the key it proved, and admits nobody", async () => {
  const { pending } = store();
  const { entry, phone } = await proved(pending, "code1");
  expect(entry.key).toBe(phone.spki);
  expect(entry.fingerprint).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  expect(pending.list().map((open) => open.id)).toEqual([entry.id]);
  expect(pending.take(entry.id, "AAAA-BBBB")).toBeNull();
  expect(pending.take(entry.id, entry.fingerprint)?.key).toBe(phone.spki);
  expect(pending.list()).toEqual([]);
});

test("T71: one challenge answers at most one proof, and naming again replaces the old challenge", async () => {
  const { pending } = store();
  const [first, second] = [await device(), await device()];
  const { challenge } = pending.name("code1", "Phone", first.spki, "relay");
  const proof = await signPairProof(SERVER, challenge, first.spki, first.keys.privateKey);
  expect(await pending.prove(challenge, "bad")).toBeNull();
  expect(await pending.prove(challenge, proof)).toBeNull();

  const named = pending.name("code1", "Phone", first.spki, "relay");
  const again = pending.name("code1", "Phone", second.spki, "relay", named.challenge);
  expect(again.challenge).not.toBe(named.challenge);
  expect(await pending.prove(named.challenge, await signPairProof(SERVER, named.challenge, first.spki, first.keys.privateKey))).toBeNull();
  expect((await pending.prove(again.challenge, await signPairProof(SERVER, again.challenge, second.spki, second.keys.privateKey)))?.key).toBe(second.spki);
});

test("S31: a pending redemption ends after five minutes, unapproved", async () => {
  const { pending, advance } = store();
  const { entry } = await proved(pending, "code1");
  advance(PENDING_MS + 1);
  expect(pending.list()).toEqual([]);
  expect(pending.take(entry.id, entry.fingerprint)).toBeNull();
});

test("S31: at most five wait per code and eight in all, including proofs in flight", async () => {
  const { pending } = store();
  const first = await device();
  const { challenge } = pending.name("code1", "Phone", first.spki, "relay", undefined, { codeId: "use-1" });
  const proving = pending.prove(challenge, await signPairProof(SERVER, challenge, first.spki, first.keys.privateKey));
  for (let i = 1; i < PENDING_PER_CODE; i++) await proved(pending, "code1", `Phone ${i}`, "relay", `use-${i + 1}`);
  expect(() => pending.name("code1", "One more", first.spki, "relay")).toThrow(PendingLimitError);
  await proving;
  for (let i = PENDING_PER_CODE; i < PENDING_TOTAL; i++) await proved(pending, `code${i}`);
  expect(() => pending.name("other", "Phone", first.spki, "relay")).toThrow(PendingLimitError);
});

test("T71: declining, removing/blocking a key, or ending its code drops the pending redemption and notifies listeners", async () => {
  const { pending, dropped } = store();
  const heard: number[] = [];
  pending.onChange(() => { heard.push(pending.view().length); });
  const [first, second, ended, kept] = [await proved(pending, "code1", "Stranger"), await proved(pending, "code1", "Phone"), await proved(pending, "code2"), await proved(pending, "code3")];
  pending.decline(first.entry.id);
  expect(dropped).toEqual([{ key: first.phone.spki, label: "Stranger", reason: "declined" }]);
  pending.dropKey(second.phone.spki, "removed");
  pending.dropCode(ended.entry.codeId!);
  expect(pending.list().map((open) => open.id)).toEqual([kept.entry.id]);
  expect(heard).toEqual([1, 2, 3, 4, 3, 2, 1]);
});

test("T71/S31: dropping a named key releases its code use and its challenge cannot enter the waiting list", async () => {
  const { pending, released } = store();
  const phone = await device();
  const { challenge } = pending.name("code1", "Phone", phone.spki, "relay", undefined, { codeId: "use-1" });
  const proof = await signPairProof(SERVER, challenge, phone.spki, phone.keys.privateKey);
  pending.dropKey(phone.spki, "removed");
  expect(await pending.prove(challenge, proof)).toBeNull();
  expect(pending.list()).toEqual([]);
  expect(released).toEqual([{ codeId: "use-1", key: phone.spki }]);
});

test.each([
  ["its code ends (Revoke all, identity reset, expiry)", "code"],
  ["its key is removed, blocked or Revoked", "key"],
  ["its session closes (KeyProofPairings.leave)", "session"],
] as const)("S13-1: a proof in flight when %s never reaches the waiting list or the screen, and gives its use back once", async (_name, end) => {
  const { pending, released } = store();
  const phone = await device();
  const codeId = "use-1";
  const { challenge } = pending.name("code1", "Phone", phone.spki, "relay", undefined, { codeId });
  const signature = await signPairProof(SERVER, challenge, phone.spki, phone.keys.privateKey);
  const screenUpdates: number[] = [];
  pending.onChange(() => { screenUpdates.push(pending.view().length); });

  const verifying = pending.prove(challenge, signature);
  if (end === "code") pending.dropCode(codeId);
  else if (end === "key") pending.dropKey(phone.spki, "revoked");
  else pending.forget(challenge);

  const result = await verifying;
  expect({ proved: result?.label ?? null, waiting: pending.view().map((e) => e.label), screenUpdates, released })
    .toEqual({ proved: null, waiting: [], screenUpdates: [], released: [{ codeId, key: phone.spki }] });
});

test("T71: the PC's screen sees every redemption of a code side by side, with how each came", async () => {
  const { pending } = store();
  await proved(pending, "code1", "Phone", "relay");
  await proved(pending, "code1", "Laptop", "address");
  expect(pending.list().map((open) => [open.code, open.label, open.via])).toEqual([["code1", "Phone", "relay"], ["code1", "Laptop", "address"]]);
});

test("T71: a redemption that ends unapproved gives its code's use back, and an approved one keeps it", async () => {
  const { pending, released, advance } = store();
  const [declined, approved] = [await proved(pending, "code1", "Phone", "relay", "use-1"), await proved(pending, "code1", "Phone", "relay", "use-2")];
  await proved(pending, "code2", "Phone", "relay", "use-3");
  pending.decline(declined.entry.id);
  pending.take(approved.entry.id, approved.entry.fingerprint);
  advance(PENDING_MS + 1);
  pending.list();
  expect(released.map((r) => r.codeId)).toEqual(["use-1", "use-3"]);
  pending.name("code3", "Phone", (await device()).spki, "relay", undefined, { codeId: "use-4" });
  advance(PENDING_MS + 1);
  pending.list();
  expect(released.map((r) => r.codeId)).toEqual(["use-1", "use-3", "use-4"]);
});
