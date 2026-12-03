import { afterEach, expect, test } from "bun:test";
import type { PendingKey } from "../../shared/machines.ts";
import { signPairProof } from "../../shared/pair-fingerprint.ts";
import { bindTestPc } from "../pc-add-policy.test-helpers.ts";
import { pairingPc, phone, type Pc } from "./pairing.test-helpers.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });

async function pc(accountOpensAll: boolean) {
  const made = await pairingPc({ prepare: bindTestPc, server: { accountOpensAll } });
  pcs.push(made);
  return made;
}
async function redeemed(made: Pc, code: string, label: string) {
  const pending = made.app.context.services.pendingRedemptions!;
  const { keys, spki } = await phone();
  const serverId = made.app.context.services.relay.currentIdentity()!.server_id;
  const { challenge } = pending.name(code, label, spki, "relay");
  return (await pending.prove(challenge, await signPairProof(serverId, challenge, spki, keys.privateKey)))!;
}
const pendingOf = async (made: Pc) => (await made.local("/api/devices/pending")).body.pending as PendingKey[];
const post = (made: Pc, path: string, body: unknown, headers: Record<string, string> = {}) =>
  made.local(path, { method: "POST", headers: { "x-herdr-machine": "1", ...headers }, body });

test("T71: the PC's window lists every device waiting for its screen, with the fingerprint to compare and the code's slots", async () => {
  const made = await pc(true);
  const first = await redeemed(made, "123456", "Phone");
  await redeemed(made, "123456", "Laptop");
  const listed = await made.local("/api/devices/pending");
  const pending = listed.body.pending as PendingKey[];
  expect([listed.status, pending[0]!.fingerprint, pending[0]!.id]).toEqual([200, first.fingerprint, first.id]);
  expect(pending.map(e => [e.label, e.via, e.slots])).toEqual([["Phone", "relay", { used: 2, of: 5 }], ["Laptop", "relay", { used: 2, of: 5 }]]);
});

test("T72: declining one frees its slot, and the others stay", async () => {
  const made = await pc(true);
  const first = await redeemed(made, "123456", "Stranger");
  await redeemed(made, "123456", "Phone");
  expect((await post(made, "/api/devices/pending/decline", { id: first.id })).status).toBe(200);
  expect((await pendingOf(made)).map(e => [e.label, e.slots])).toEqual([["Phone", { used: 1, of: 5 }]]);
});

test("T72: no route approves a waiting device", async () => {
  const made = await pc(true);
  const first = await redeemed(made, "123456", "Phone");
  for (const path of ["/api/devices/pending/approve", `/api/devices/pending/${first.id}`]) {
    expect((await post(made, path, { id: first.id, fingerprint: first.fingerprint })).status).toBeGreaterThanOrEqual(400);
  }
  expect((await pendingOf(made)).map(e => e.id)).toEqual([first.id]);
});

test("T71: a decline from another page is refused", async () => {
  const made = await pc(true);
  const first = await redeemed(made, "123456", "Phone");
  expect((await post(made, "/api/devices/pending/decline", { id: first.id }, { origin: "http://evil.example" })).status).toBe(403);
});

test("T71: with the release flag off there is no pending list", async () => {
  const made = await pc(false);
  expect(made.app.context.services.pendingRedemptions).toBeUndefined();
  const tried = await made.local("/api/devices/pending");
  expect(tried.status).not.toBe(200);
  expect(tried.body.pending).toBeUndefined();
});
