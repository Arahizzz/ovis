import { expect, it } from "bun:test";
import { newRecordId, signSafetyRecord, type BlockRecord } from "../../../shared/account-records.ts";
import { FakeAccountService } from "../../../shared/account-service-fake.ts";
import { MemoryDeviceStore } from "../relay/device.test.ts";
import { leaveAccount } from "./leave.ts";
import { AccountService, AccountServiceError, AccountServiceUnreachableError } from "./service.ts";
import { memoryAccountStore, newKey, type AccountSession, type AccountStore } from "./store.ts";
import { keepUnsent, postKept, refusalShown, unsentBlocks } from "./unsentBlocks.ts";

const session: AccountSession = {
  service: "https://account.example", account: "acct", provider: "github", sign_in_id: "this-sign-in",
  access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000,
};

async function block(): Promise<BlockRecord> {
  const own = await newKey();
  return signSafetyRecord({
    v: 1, kind: "block", account: "acct", target: (await newKey()).public_spki, target_no: 3, signer: own.public_spki, signer_no: 1,
    signed_at: new Date().toISOString(), nonce: newRecordId(),
  }, own.private_key);
}

async function setupKept(sess: AccountSession = session, count = 1) {
  const store = memoryAccountStore();
  await store.set("session", sess);
  const records = await Promise.all(Array.from({ length: count }, () => block()));
  await keepUnsent(store, sess, records);
  return { store, record: records[0]!, records };
}

const flatKept = async (store: AccountStore, sess: AccountSession = session) => (await unsentBlocks(store, sess)).flatMap((k) => k.records);

it("S32-1: kept before any delivery, and dropped once the service confirms it", async () => {
  const { store, record } = await setupKept();
  expect(await flatKept(store)).toEqual([record]);
  expect(await postKept(store, session, [record], async () => {})).toBe("sent");
  expect(await unsentBlocks(store, session)).toEqual([]);
});

it("S32-1: retryable, mismatched-status, and non-refusal 4xx errors keep the exact record and throw", async () => {
  const failures: unknown[] = [
    new AccountServiceUnreachableError({ cause: new TypeError("down") }),
    new AccountServiceError(503, "unavailable", "busy"),
    new AccountServiceError(401, "unauthorized", "x"),
    new AccountServiceError(408, "timeout", "x"),
    new AccountServiceError(429, "too_many", "x"),
    new DOMException("slow", "TimeoutError"),
    // record code on wrong status
    new AccountServiceError(503, "target_removed", "x"),
    new AccountServiceError(500, "signer_not_older", "x"),
    // 4xx that is no refusal of the record itself
    new AccountServiceError(404, "not_found", "x"),
    new AccountServiceError(409, "try_again", "x"),
    new AccountServiceError(403, "session_not_fresh", "x"),
    new AccountServiceError(400, "invalid_request", "x"),
  ];
  for (const failure of failures) {
    const { store, record } = await setupKept();
    await expect(postKept(store, session, [record], async () => { throw failure; })).rejects.toBe(failure);
    expect(await unsentBlocks(store, session)).toEqual([{ account: session.account, sign_in_id: session.sign_in_id, records: [record] }]);
  }
});

it("S32-1: target_removed leaves the queue at once; a final refusal stays, marked refused, until shown to the right stored account", async () => {
  const { store, record: removed } = await setupKept();
  expect(await postKept(store, session, [removed], async () => { throw new AccountServiceError(409, "target_removed", "gone"); })).toBe("done");
  expect(await unsentBlocks(store, session)).toEqual([]);

  for (const failure of [new AccountServiceError(403, "signer_not_older", "x"), new AccountServiceError(400, "record_invalid", "x")]) {
    const { store: s, record } = await setupKept();
    expect(await postKept(s, session, [record], async () => { throw failure; })).toBe("refused");
    expect(await unsentBlocks(s, session)).toEqual([{ account: session.account, sign_in_id: session.sign_in_id, records: [record], refused: true }]);
    // another account's page, another stored account, or signed out removes nothing
    await refusalShown(s, "other", [record.id]);
    await s.set("session", { ...session, account: "other", sign_in_id: "b" });
    await refusalShown(s, session.account, [record.id]);
    await s.set("session", undefined);
    await refusalShown(s, session.account, [record.id]);
    expect(await unsentBlocks(s, session)).toHaveLength(1);
    await s.set("session", session);
    await refusalShown(s, session.account, [record.id]);
    expect(await unsentBlocks(s, session)).toEqual([]);
  }
});

it("S32-1: only a 200 with the record's id confirms it: a 202 pending, 201, 204, or redirect keeps it", async () => {
  const nonConfirming: Array<(id: string, init?: RequestInit) => Response> = [
    (id) => Response.json({ id, status: "pending" }, { status: 202 }),
    (id) => Response.json({ id }, { status: 201 }),
    () => new Response(null, { status: 204 }),
    (id, init) => { if (init?.redirect === "error") throw new TypeError("redirected"); return Response.json({ id }); },
  ];
  for (const answer of nonConfirming) {
    const { store, record } = await setupKept();
    const service = new AccountService({ store, fetch: async (_input, init) => answer(record.id, init) });
    await expect(postKept(store, session, [record], (kept) => service.postSafetyRecord(kept))).rejects.toThrow();
    expect(await flatKept(store)).toEqual([record]);
  }
  const { store, record } = await setupKept();
  const service = new AccountService({ store, fetch: async () => Response.json({ id: record.id }) });
  expect(await postKept(store, session, [record], (kept) => service.postSafetyRecord(kept))).toBe("sent");
  expect(await unsentBlocks(store, session)).toEqual([]);
});

it("S32-1: a block post refused 401 again after a refresh that worked leaves the entry open, not refused", async () => {
  const { store, record } = await setupKept();
  const service = new AccountService({ store, fetch: async (input) => new URL(String(input)).pathname === "/v1/token"
    ? Response.json({ access_token: "fresh", refresh_token: "fresh-r", expires_in: 3600, account: session.account, provider: "github" })
    : Response.json({ error: { code: "unauthorized", message: "x" } }, { status: 401 }) });
  await expect(postKept(store, session, [record], (kept) => service.postSafetyRecord(kept))).rejects.toMatchObject({ status: 401 });
  expect(await unsentBlocks(store, session)).toEqual([{ account: session.account, sign_in_id: session.sign_in_id, records: [record] }]);
  expect((await store.get("session"))?.access_token).toBe("fresh");
});

it.each([
  ["/v1/pcs", () => Response.json({ error: { code: "unauthorized" } }, { status: 401 })],
  ["/v1/token", () => Response.json({ error: { code: "invalid_grant" } }, { status: 400 })],
] as const)("S32-1: a redirect on %s never ends a valid sign-in", async (path, followed) => {
  const store = memoryAccountStore();
  const start = { ...session, expires_at: path === "/v1/token" ? Date.now() : session.expires_at };
  await store.set("session", start);
  const service = new AccountService({ store, fetch: async (_input, init) => { if (init?.redirect === "error") throw new TypeError("redirected"); return followed(); } });
  await expect(service.listPcs()).rejects.toBeInstanceOf(AccountServiceUnreachableError);
  expect((await store.get("session"))?.refresh_token).toBe(start.refresh_token);
});

it("S32-1: a record still waiting is never removed as a shown refusal", async () => {
  const { store, record } = await setupKept();
  await refusalShown(store, session.account, [record.id]);
  expect(await flatKept(store)).toEqual([record]);
});

it("S32-1: a token refresh that fails in any way or answers for another account keeps the record without posting", async () => {
  const tokenReplies: Array<() => Promise<Response>> = [
    ...[400, 401, 403, 404, 409, 429, 503].map((status) => async () => Response.json({ error: { code: "refused" } }, { status })),
    async () => { throw new TypeError("down"); },
    async () => Response.json({ access_token: "b-access", refresh_token: "b-refresh", expires_in: 3600, account: "another-account", provider: "github" }),
  ];
  for (const token of tokenReplies) {
    const expired = { ...session, expires_at: Date.now() };
    const { store, record } = await setupKept(expired);
    const asked: string[] = [];
    const service = new AccountService({ store, fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      asked.push(path);
      return path === "/v1/token" ? token() : Response.json({ id: record.id });
    } });
    await expect(postKept(store, expired, [record], (kept) => service.postSafetyRecord(kept))).rejects.toThrow();
    expect(asked).toEqual(["/v1/token"]);
    expect(Object.values(await store.get("unsent_blocks") ?? {}).flatMap((kept) => kept.records)).toEqual([record]);
  }
});

it("S32-1: while the service hides the route (step 2 off for this account), the block stays", async () => {
  const fake = new FakeAccountService();
  const signedIn = { ...session, access_token: fake.issueToken("acct") };
  const { store, record } = await setupKept(signedIn);
  const service = new AccountService({ store, fetch: fake.fetch });
  await expect(postKept(store, signedIn, [record], (kept) => service.postSafetyRecord(kept))).rejects.toMatchObject({ status: 404 });
  expect(await flatKept(store, signedIn)).toEqual([record]);
});

it("S32-1: of a partly accepted set, only the records still unconfirmed stay", async () => {
  const { store, records: [taken, left] } = await setupKept(session, 2);
  await expect(postKept(store, session, [taken!, left!], async (r) => { if (r === left) throw new AccountServiceError(503, "unavailable", "busy"); })).rejects.toThrow();
  expect(await flatKept(store)).toEqual([left!]);
  expect(await postKept(store, session, [taken!, left!], async () => {})).toBe("sent");
  expect(await unsentBlocks(store, session)).toEqual([]);
});

it("S32-1: a later sign-in to the same account takes the queue on with the same records; another account never sees it", async () => {
  const { store, record } = await setupKept();
  expect(await flatKept(store, { ...session, sign_in_id: "a-later-sign-in" })).toEqual([record]);
  expect(await unsentBlocks(store, { ...session, account: "other" })).toEqual([]);
  // a post under the other account's sign-in removes nothing of this account's
  expect(await postKept(store, { ...session, account: "other" }, [record], async () => {})).toBe("sent");
  expect(Object.keys(await store.get("unsent_blocks") ?? {})).toEqual([record.id]);
});

it("S32-1: a block kept by one sign-in and sent by a later sign-in of the account is refused for good", async () => {
  const fake = new FakeAccountService();
  fake.opensAll = true;
  const first = fake.issueToken("acct");
  const [own, stranger] = [await newKey(), await newKey()];
  const signerNo = fake.registerSessionKey(first, own.public_spki, "Phone");
  const targetNo = fake.registerDevice("acct", stranger.public_spki, "Stranger");
  const record = await signSafetyRecord({
    v: 1, kind: "block", account: "acct", target: stranger.public_spki, target_no: targetNo, signer: own.public_spki, signer_no: signerNo,
    signed_at: new Date().toISOString(), nonce: newRecordId(),
  }, own.private_key);
  const store = memoryAccountStore();
  const before = { ...session, access_token: first };
  await store.set("session", before);
  await keepUnsent(store, before, [record]);
  const later = { ...session, sign_in_id: "a-later-sign-in", access_token: fake.issueToken("acct") };
  await store.set("session", later);
  const service = new AccountService({ store, fetch: fake.fetch });
  await expect(service.postSafetyRecord(record)).rejects.toMatchObject({ status: 403, code: "signer_not_member" });
  expect(await postKept(store, later, [record], (kept) => service.postSafetyRecord(kept))).toBe("refused");
  expect(Object.values(await store.get("unsent_blocks") ?? {}).map((entry) => entry.refused)).toEqual([true]);
});

it("S32-1: leaving the account keeps every unsent block: only the service's answer takes one away", async () => {
  const fake = new FakeAccountService();
  const a = { ...session, access_token: fake.issueToken("acct") };
  const { store } = await setupKept(a);
  await store.update("unsent_blocks", (current) => ({ ...current, theirs: { account: "acct", sign_in_id: "b", records: [] } }));
  const before = await store.get("unsent_blocks");
  expect(Object.keys(before ?? {})).toHaveLength(2);
  await leaveAccount({ service: new AccountService({ store, fetch: fake.fetch }), accountStore: store, relayStore: new MemoryDeviceStore(), session: a });
  expect(await store.get("unsent_blocks")).toEqual(before);
});

it("S32-1: a failed post never writes its records back into a queue that a sign-out cleared meanwhile", async () => {
  const { store, record } = await setupKept();
  await expect(postKept(store, session, [record], async () => {
    await store.set("unsent_blocks", { theirs: { account: session.account, sign_in_id: "another", records: [record] } });
    throw new AccountServiceError(503, "unavailable", "busy");
  })).rejects.toThrow();
  expect(Object.keys(await store.get("unsent_blocks") ?? {})).toEqual(["theirs"]);
});

it("S32-1: nothing is kept for a sign-in that is no longer the stored one", async () => {
  const store = memoryAccountStore();
  await store.set("session", { ...session, sign_in_id: "a-later-sign-in" });
  expect([await keepUnsent(store, session, [await block()]), await store.get("unsent_blocks")]).toEqual([false, undefined]);
  await store.set("session", session);
  expect(await keepUnsent(store, session, [await block()])).toBe(true);
});
