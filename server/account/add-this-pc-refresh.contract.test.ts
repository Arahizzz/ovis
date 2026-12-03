import { afterEach, expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import { listThisPc } from "../../src/lib/account/addThisPc.ts";
import { AccountService } from "../../src/lib/account/service.ts";
import { memoryAccountStore } from "../../src/lib/account/store.ts";
import { nativeTransport, setTransport } from "../../src/lib/transport.ts";
import { pairingPc, setUpFor } from "./pairing.test-helpers.ts";

const ACCOUNT = "acct_refresh";
const SERVICE = "https://account.test";
const LISTING = "a".repeat(32);
const RELIST_MS = 9 * 60_000;
const INVITATION_MS = 10 * 60_000;
const closes: (() => Promise<void>)[] = [];

afterEach(async () => {
  setTransport(nativeTransport);
  for (const close of closes.splice(0)) await close();
});

async function sessionStore(access_token: string, refresh_token: string, now: number) {
  const store = memoryAccountStore();
  await store.set("session", { account: ACCOUNT, provider: "github", service: SERVICE, access_token, refresh_token, expires_at: now + 3_600_000 });
  return store;
}

async function fixture(mode: "bind" | "complete" | "completed" | "pending" | "refusal" | "unusable", listing: unknown = LISTING, age = 2 * INVITATION_MS) {
  const pc = await pairingPc({ server: { accountOpensAll: true } });
  let passSetup: Promise<Response> | undefined;
  closes.push(async () => { try { await passSetup; } finally { await pc.close(); } });
  pc.account.opensAll = true;
  const identity = pc.app.context.services.relay.currentIdentity();
  if (!identity) throw new TypeError("The relay fixture needs its identity");
  const serverId = identity.server_id;
  const path = `/v1/pcs/${serverId}`;
  const now = Date.now();
  const added = new Date(now - age).toISOString();
  let invitedAt = added;
  const store = await sessionStore(pc.account.issueToken(ACCOUNT), "fixture", now);
  await new AccountService({ store, fetch: pc.account.fetch }).putPc(serverId, { label: "Desk", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.test" });
  await setUpFor(pc, ACCOUNT);

  const admit = new AccountService({ store: await sessionStore(pc.account.issueToken(ACCOUNT, { twoStep: true }), "other-fixture", now), fetch: pc.account.fetch });
  const binds = mode === "bind" || mode === "complete";
  let raced = false;
  const bind = async () => {
    raced = true;
    expect(pc.devices.account()).toBeNull();
    await admit.admitPc(serverId);
    expect((await pc.local("/api/account/one-press", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { account: ACCOUNT } })).status).toBe(200);
  };
  const changes: string[] = [];
  const directory = new AccountService({ store, fetch: async (input, init) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    if (pathname === "/v1/pcs" && request.method === "GET") {
      const body = await (await pc.account.fetch(request)).json() as { pcs?: unknown[] };
      if (!Array.isArray(body?.pcs)) throw new TypeError("The account fake did not return its PC directory");
      return Response.json({ pcs: body.pcs.map((entry) =>
        typeof entry === "object" && entry !== null && "server_id" in entry && entry.server_id === serverId
          ? { ...entry, added_at: added, listing_id: listing, invited_at: invitedAt, ...(mode === "completed" ? { completed_at: added } : {}) }
          : entry,
      ) });
    }
    if (pathname === path || pathname === `${path}/refresh`) {
      changes.push(`${request.method} ${pathname}`);
      if (!raced && (binds || (mode === "unusable" && request.method === "DELETE"))) await bind();
      if (pathname === `${path}/refresh`) {
        if (mode === "unusable") return Response.json({ error: { code: "not_found" } }, { status: 404 });
        expect(await request.json()).toEqual({ listing_id: LISTING });
        if (mode === "refusal" || mode === "complete" || mode === "completed") return Response.json({ error: { code: "listing_changed" } }, { status: 409 });
        invitedAt = new Date(now).toISOString();
        return Response.json({ invited_at: invitedAt });
      }
      const answer = await pc.account.fetch(request);
      if (raced && request.method === "DELETE") await pc.app.context.services.accountMailbox.readSnapshot();
      return answer;
    }
    return pc.account.fetch(request);
  } });
  const base = `http://127.0.0.1:${pc.app.port}`;
  const fetchPc = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), base);
    const reply = fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), origin: base } });
    if (url.pathname === "/api/account/relay-account") passSetup = reply;
    return reply;
  };
  setTransport({ ...nativeTransport, fetch: Object.assign(fetchPc, { preconnect: fetch.preconnect }) });
  return { pc, directory, changes, serverId, refresh: `POST ${path}/refresh`, bind, raced: () => raced };
}

test.each(["bind", "complete"] as const)("refresh races a real one-press %s without removing the binding", async (mode) => {
  const f = await fixture(mode);
  const listed = await listThisPc(f.directory, { relistMs: RELIST_MS });
  await f.pc.app.context.services.accountMailbox.readSnapshot();
  expect(f.pc.devices.account()).toBe(ACCOUNT);
  expect(f.changes).toEqual([f.refresh]);
  expect(listed).toMatchObject({ membership: { account: ACCOUNT, enrolling: false } });
});

test("a PC out of the account whose old add the account holds as complete is listed in place and added by a new press", async () => {
  const f = await fixture("completed");
  const listed = await listThisPc(f.directory, { relistMs: RELIST_MS });
  expect(listed.membership).toBeUndefined();
  expect(f.changes).toEqual([`PUT /v1/pcs/${f.serverId}`]);
  await f.bind();
  expect(f.pc.devices.account()).toBe(ACCOUNT);
});

test("a changed-listing response never triggers legacy removal or recreates the row", async () => {
  const f = await fixture("refusal");
  await expect(listThisPc(f.directory, { relistMs: RELIST_MS })).rejects.toMatchObject({ code: "listing_changed" });
  expect(f.changes).toEqual([f.refresh]);
});

test.each([["malformed", "invalid"], ["null", null]] as const)("a %s listing ID the directory sent never falls back to removal on a 404, so a one-press bind stays", async (_kind, listing) => {
  const f = await fixture("unusable", listing);
  await expect(listThisPc(f.directory, { relistMs: RELIST_MS })).rejects.toMatchObject({ code: "invalid_answer" });
  if (!f.raced()) await f.bind();
  await f.pc.app.context.services.accountMailbox.readSnapshot();
  expect(f.changes).toEqual([]);
  expect(f.pc.devices.account()).toBe(ACCOUNT);
});

test.each([["a malformed", "invalid"], ["a numeric", 17], ["an empty", ""]] as const)("a fresh row with %s listing ID the directory sent is not listed again", async (_kind, listing) => {
  const f = await fixture("unusable", listing, 1_000);
  await expect(listThisPc(f.directory, { relistMs: RELIST_MS })).rejects.toMatchObject({ code: "invalid_answer" });
  expect(f.changes).toEqual([]);
});
