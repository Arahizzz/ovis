import { describe, expect, test } from "bun:test";
import { x25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { exportAccountKey, newRecordId, pcAddSigningBytes, signAccountRecord, signSafetyRecord, type AccountRecord, type PcAddPurpose } from "./account-records.ts";
import { assembleSnapshot, parseSnapshotPage, type AccountSnapshotPage } from "./account-snapshot.ts";
import { SNAPSHOT_PAGE, ACCESS_TOKEN_TTL_S, ADMISSION_TTL_MS, ACCOUNT_RING, ADMISSIONS_PER_WINDOW, DEVICE_POLL_S, DIRECTORY_MAX, FakeAccountService, isAllowedRedirect, LISTING_ASKS_MS, MAILBOX_TTL_MS, PC_ADD_CHALLENGE_TTL_MS, PC_LEFT_MS, WEB_REDIRECT, type FakePc } from "./account-service-fake.ts";
import { toBase64Url } from "./relay-pair-sas.ts";
import { answerServerChallenge, deriveServerId, serverChallenge, verifyServerProof, type ProofRoute } from "./relay-server-proof.ts";
import { newInvite, readJoinLine, signInviteRedeem, type InviteRedeem } from "./pc-invite.ts";

const READER = { service: "https://account.test" } as const;
const BASE = "https://account.test";
const RELAY = "wss://relay.ovis.sh";
const T0 = Date.parse("2026-11-05T00:00:00.000Z");
const T_INV = Date.parse("2026-11-24T00:00:00Z");
const DAY = 24 * 60 * 60_000;
const PUSH_KEYS = { p256dh: "B" + "A".repeat(86), auth: "A".repeat(22) };
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

type ClientKey = { pair: CryptoKeyPair; spki: string };
type Machine = ReturnType<typeof pc>;
type JsonObj = Record<string, unknown> & { error?: { code: string; message?: string; left_at?: string } };
type Env = ReturnType<typeof makeEnv>;

async function client(): Promise<ClientKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { pair, spki: await exportAccountKey(pair.publicKey) };
}
const clients = (n: number) => Promise.all(Array.from({ length: n }, client));
function pc() {
  const keys = x25519.keygen();
  return { keys, serverId: deriveServerId(keys.publicKey), publicKey: bytesToHex(keys.publicKey) };
}
const pcsN = (n: number) => Array.from({ length: n }, pc);

const req = (method: string, path: string, body?: unknown, token?: string) => new Request(BASE + path, {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
});
async function parseRes<T = JsonObj>(res: Response) {
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text === "" ? {} : JSON.parse(text)) as T & { error?: { code: string; message?: string; left_at?: string } } };
}
const statusOrErr = async (res: Response) => (res.ok ? res.status : `${res.status} ${(await parseRes(res)).body.error?.code}`);
const errCode = async (res: Response) => (await parseRes(res)).body.error?.code;
const usedAccount = (s: FakeAccountService, account = "acct_1") => (s as unknown as { usedAccounts: Set<string> }).usedAccounts.has(account);
const removeRecord = (account: string, signer: ClientKey, key: string): Promise<AccountRecord> =>
  signAccountRecord({ v: 1, kind: "remove", account, key, issued_at: new Date().toISOString(), id: newRecordId(), signer: signer.spki }, signer.pair.privateKey);

function makeEnv(opts: { now?: number; opensAll?: boolean; admitAsksTwoStep?: boolean } = {}) {
  let now = opts.now ?? Date.now();
  const s = new FakeAccountService(opts.now === undefined ? undefined : () => now);
  if (opts.opensAll) s.opensAll = true;
  if (opts.admitAsksTwoStep) s.admitAsksTwoStep = true;
  const tok = (acct = "acct_1", device = false) => s.issueToken(acct, device ? { device: true } : undefined);
  const send = (method: string, path: string, body?: unknown, token?: string) => s.fetch(req(method, path, body, token));
  const call = async <T = JsonObj>(method: string, path: string, body?: unknown, token?: string) => parseRes<T>(await send(method, path, body, token));
  const stat = async (method: string, path: string, body?: unknown, token?: string) => statusOrErr(await send(method, path, body, token));
  const put = (token: string, m: Machine, extra: Record<string, unknown> = {}) =>
    send("PUT", `/v1/pcs/${m.serverId}`, { label: "pc", public_key: m.publicKey, relay: RELAY, ...extra }, token);
  const del = (token: string, m: Machine) => send("DELETE", `/v1/pcs/${m.serverId}`, undefined, token);
  const pcs = (token: string, q = "") => call<{ pcs: (FakePc & Record<string, unknown>)[] }>("GET", `/v1/pcs${q}`, undefined, token);
  const adm = (token: string, m: Machine, extra: Record<string, unknown> = {}) =>
    send("POST", "/v1/admissions", { server_id: m.serverId, label: "Mac", ...extra }, token);
  const proof = async (m: Machine, role: ProofRoute["role"] = "account") => {
    const ch = (await call<{ challenge_id: string; frame: string }>("POST", "/v1/pc/challenge", { server_id: m.serverId, public_key: m.publicKey })).body;
    return { ch, challenge_id: ch.challenge_id, proof: answerServerChallenge(ch.frame, m.keys.secretKey, { server_id: m.serverId, role, connection_id: ch.challenge_id }) };
  };
  const pull = async (m: Machine, ack: number | null, role: ProofRoute["role"] = "account", account = "acct_1") => {
    const p = await proof(m, role);
    const res = await call<{ records?: { seq: number; record: AccountRecord }[]; admissions?: { key: string }[]; quiet_admissions?: { key: string }[] }>(
      "POST", "/v1/pc/mailbox", { server_id: m.serverId, challenge_id: p.challenge_id, proof: p.proof, ack, account },
    );
    return { ...res, ch: p.ch, proof: p.proof };
  };
  const leave = async (m: Machine, body?: unknown) =>
    send("POST", `/v1/pcs/${m.serverId}/leave`, body ?? { server_id: m.serverId, account: "acct_1", ...(await proof(m)) });
  return { s, tok, send, call, stat, put, del, pcs, adm, proof, pull, leave, pass: (ms: number) => { now += ms; }, setNow: (t: number) => { now = t; }, now: () => now };
}

describe("the fake account service", () => {
  test("PCR-1: device-code listing removal rules across Step 2 off, on, transition, and post-admission mutations", async () => {
    const mutateAndDel = async (e: Env, cli: string, after: Partial<FakePc>) => {
      const m = pc();
      expect((await e.put(cli, m)).status).toBe(200);
      Object.assign(e.s.pcs("acct_1").find((row) => row.server_id === m.serverId)!, after);
      return statusOrErr(await e.del(cli, m));
    };
    const e0 = makeEnv();
    const c0 = e0.tok("acct_1", true);
    for (const after of [{ completed_at: new Date().toISOString() }, { digit_admitted: true }]) expect(await mutateAndDel(e0, c0, after)).toBe("403 own_sign_in_required");
    // Step 2 off -> on: listing stays a member, its end counts as a removal
    const trans = makeEnv();
    const [tCli, tPc] = [trans.tok("acct_1", true), pc()];
    expect((await trans.put(tCli, tPc)).status).toBe(200);
    trans.s.opensAll = true;
    expect([(await trans.del(tCli, tPc)).status, usedAccount(trans.s)]).toEqual([204, true]);
    // Step 2 off ruling (b): another sign-in is 403 (unused), own ends (used)
    const off = makeEnv();
    const [oCli, oPc] = [off.tok("acct_1", true), pc()];
    expect((await off.put(oCli, oPc)).status).toBe(200);
    expect([(await off.del(off.tok("acct_1", true), oPc)).status, usedAccount(off.s)]).toEqual([403, false]);
    expect([(await off.del(oCli, oPc)).status, off.s.pcs("acct_1"), usedAccount(off.s)]).toEqual([204, [], true]);
    // Step 2 on: ends only own pending listing; relist allowed; other/mutated/unknown -> 403
    const on = makeEnv({ opensAll: true });
    const [cli, mine] = [on.tok("acct_1", true), pc()];
    expect((await on.put(cli, mine)).status).toBe(200);
    expect([await statusOrErr(await on.del(on.tok("acct_1", true), mine)), await statusOrErr(await on.del(cli, mine)), on.s.pcs("acct_1"), (await on.put(cli, mine)).status])
      .toEqual(["403 own_sign_in_required", 204, [], 200]);
    for (const after of [{ listed_by_device: false }, { admitted_at: new Date().toISOString() }, { listed_by_session: undefined }]) {
      expect(await mutateAndDel(on, cli, after)).toBe("403 own_sign_in_required");
    }
    expect(await statusOrErr(await on.del(cli, pc()))).toBe("403 own_sign_in_required");
  });

  test("records: delivery, ack clearing, 30-day TTL, validation refusals, and cross-account isolation", async () => {
    const e = makeEnv({ now: T0 });
    const [owner, attacker] = [e.tok("acct_1"), e.tok("acct_evil")];
    const [phone, lost, evil] = await clients(3);
    const [a, b] = pcsN(2);
    for (const m of [a!, b!]) await e.put(owner, m);
    await e.put(attacker, a!);
    // forged, wrong account, unknown PC, extra field, unauthorized -> all refused, nothing queued
    const record = await removeRecord("acct_1", phone!, lost!.spki);
    for (const [body, bearer, code] of [
      [{ server_ids: [a!.serverId], record: { ...record, issued_at: "2026-11-05T00:00:00.000Z" } }, owner, "signature_invalid"],
      [{ server_ids: [a!.serverId], record: await removeRecord("acct_2", phone!, (await client()).spki) }, owner, "account_mismatch"],
      [{ server_ids: [pc().serverId], record }, owner, "unknown_pc"],
      [{ server_ids: [a!.serverId], record: { ...record, extra: true } }, owner, "record_invalid"],
      [{ server_ids: [a!.serverId], record }, undefined, "unauthorized"],
    ] as [unknown, string | undefined, string][]) expect(await errCode(await e.send("POST", "/v1/records", body, bearer))).toBe(code);
    expect(e.s.mailbox(a!.serverId, "acct_1")).toEqual([]);
    // cross-account attacker cannot pollute acct_1's mailbox or see last_seen_at
    for (let i = 0; i < 5; i++) await e.send("POST", "/v1/records", { server_ids: [a!.serverId], record: await removeRecord("acct_evil", evil!, (await client()).spki) }, attacker);
    expect((await e.send("POST", "/v1/records", { server_ids: [a!.serverId, b!.serverId], record }, owner)).status).toBe(200);
    const first = await e.pull(a!, null);
    expect([first.body.records?.map((r) => r.record), (await e.pcs(attacker)).body.pcs[0]?.last_seen_at]).toEqual([[record], null]);
    expect([(await e.pull(a!, first.body.records![0]!.seq)).body.records, e.s.mailbox(b!.serverId, "acct_1")]).toEqual([[], [record]]);
    // 30-day TTL drops unacked records on b
    e.pass(MAILBOX_TTL_MS + 1);
    expect((await e.pull(b!, null)).body.records).toEqual([]);
  });

  test("mailbox proof role, challenge replay, relay proof separation, and address book validation", async () => {
    const e = makeEnv();
    const [token, m] = [e.tok(), pc()];
    expect((await e.pull(m, null, "control")).status).toBe(401);
    const ok = await e.pull(m, null);
    expect([
      ok.status,
      (await e.send("POST", "/v1/pc/mailbox", { server_id: m.serverId, challenge_id: ok.ch.challenge_id, proof: ok.proof, ack: null, account: "acct_1" })).status,
      (await e.send("POST", "/v1/pc/challenge", { server_id: m.serverId, public_key: pc().publicKey })).status,
    ]).toEqual([200, 401, 401]);
    const route: ProofRoute = { server_id: m.serverId, role: "control", connection_id: null };
    const relay = serverChallenge(m.keys.publicKey, route);
    expect([
      verifyServerProof(answerServerChallenge(relay.frame, m.keys.secretKey, { ...route, role: "account" }), relay.expected),
      verifyServerProof(answerServerChallenge(relay.frame, m.keys.secretKey, route), relay.expected),
    ]).toEqual([false, true]);
    expect([(await e.put(token, m, { public_key: pc().publicKey })).status, (await e.put(token, m, { relay: "https://relay.ovis.sh" })).status, (await e.put(token, m)).status]).toEqual([400, 400, 200]);
    expect((await e.pcs(token)).body.pcs).toEqual([expect.objectContaining({ server_id: m.serverId, public_key: m.publicKey, relay: RELAY })]);
  });

  test("admissions: mailbox TTL, account listing isolation, os/place metadata, and quiet admissions", async () => {
    const e = makeEnv({ now: T0 });
    const [mine, other] = [e.tok("acct_1"), e.tok("acct_2")];
    const m = pc();
    for (const t of [mine, other]) await e.put(t, m);
    const waiting = await client();
    expect((await e.adm(mine, m)).status).toBe(400);
    await e.adm(mine, m, { key: waiting.spki });
    await e.adm(other, m, { label: "Other", key: (await client()).spki });
    const listMine = async () => (await e.call<{ admissions: Record<string, unknown>[] }>("GET", "/v1/admissions", undefined, mine)).body.admissions;
    expect((await e.pull(m, null)).body.admissions?.map(({ key }) => key)).toEqual([waiting.spki]);
    expect(await listMine()).toEqual([{ key: waiting.spki, label: "Mac", server_id: m.serverId, at: "2026-11-05T00:00:00.000Z", os: null, country: null, city: null }]);
    e.pass(ADMISSION_TTL_MS);
    expect([(await e.pull(m, null)).body.admissions, await listMine(), (await e.send("GET", "/v1/admissions")).status]).toEqual([[], [], 401]);

    // os + requestPlace
    const pEnv = makeEnv({ now: T0 });
    pEnv.s.requestPlace = { country: "KR", city: "Seoul" };
    const [pTok, pPc, [ios, unk]] = [pEnv.tok(), pc(), await clients(2)];
    await pEnv.put(pTok, pPc);
    await pEnv.adm(pTok, pPc, { label: "iPhone", key: ios!.spki, os: "ios" });
    await pEnv.adm(pTok, pPc, { label: "Tablet", key: unk!.spki, os: "plan9" });
    const meta = (await pEnv.call<{ admissions: { label: string; os: unknown; country: unknown; city: unknown }[] }>("GET", "/v1/admissions", undefined, pTok)).body.admissions;
    expect(meta.map(({ label, os, country, city }) => ({ label, os, country, city }))).toEqual([
      { label: "iPhone", os: "ios", country: "KR", city: "Seoul" },
      { label: "Tablet", os: null, country: "KR", city: "Seoul" },
    ]);

    // quiet admissions: no ring, omitted from GET /v1/admissions, separate mailbox field, cleared on DELETE PC
    const qEnv = makeEnv();
    const [qMine, qPhone, qPc, [quiet, ordinary]] = [qEnv.tok(), qEnv.tok(), pc(), await clients(2)];
    await qEnv.send("PUT", "/v1/push", { endpoint: "https://push.test/1", keys: PUSH_KEYS }, qPhone);
    await qEnv.put(qMine, qPc);
    const rings = qEnv.s.rings().length;
    expect([(await qEnv.adm(qMine, qPc, { key: quiet!.spki, quiet: "yes" })).status, (await qEnv.adm(qMine, qPc, { key: quiet!.spki, quiet: true })).status, qEnv.s.rings().length]).toEqual([400, 200, rings]);
    await qEnv.adm(qMine, qPc, { key: ordinary!.spki });
    const qList = (await qEnv.call<{ admissions: { key: string }[] }>("GET", "/v1/admissions", undefined, qMine)).body.admissions;
    const pulled = (await qEnv.pull(qPc, null)).body;
    expect([qEnv.s.rings().length, qList.map(({ key }) => key), pulled.admissions?.map(({ key }) => key), pulled.quiet_admissions?.map(({ key }) => key)])
      .toEqual([rings + 1, [ordinary!.spki], [ordinary!.spki], [quiet!.spki]]);
    await qEnv.del(qMine, qPc);
    expect((await qEnv.pull(qPc, null)).body.quiet_admissions).toEqual([]);
  });
});

async function pkce() {
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  return { verifier, challenge: toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))) };
}

async function signIn(e: Env, redirect = WEB_REDIRECT, mode?: string) {
  const { verifier, challenge } = await pkce();
  const answer = await e.send("GET", `/v1/signin/github?redirect_uri=${encodeURIComponent(redirect)}&state=s1&code_challenge=${challenge}&code_challenge_method=S256${mode ? `&response_mode=${mode}` : ""}`);
  const back = new URL(answer.headers.get("location") ?? "about:blank");
  const params = back.hash ? new URLSearchParams(back.hash.slice(1)) : back.searchParams;
  return { answer, back, params, verifier, redirect, code: params.get("code") ?? "" };
}

const grant = (e: Env, body: unknown) => e.call<Record<string, string | number>>("POST", "/v1/token", body);
const exchange = (e: Env, flow: Awaited<ReturnType<typeof signIn>>, code_verifier = flow.verifier) =>
  grant(e, { grant_type: "authorization_code", code: flow.code, code_verifier, redirect_uri: flow.redirect });
const refresh = (e: Env, refresh_token: unknown) => grant(e, { grant_type: "refresh_token", refresh_token });
const pcsStatus = async (e: Env, access: unknown) => (await e.send("GET", "/v1/pcs", undefined, String(access))).status;

describe("signing in to the fake account service", () => {
  test("PKCE auth code flow, 60s expiry, Apple nonce, and redirect/response_mode validation", async () => {
    const e = makeEnv({ now: 0 });
    e.s.signInAs("github", "acct_7");
    const flow = await signIn(e);
    expect([flow.answer.status, flow.back.origin + flow.back.pathname, flow.back.search, flow.params.get("state")]).toEqual([302, flow.redirect, "", "s1"]);
    expect((await exchange(e, flow, (await pkce()).verifier)).status).toBe(400);
    const again = await signIn(e);
    const granted = (await exchange(e, again)).body;
    expect(granted).toMatchObject({ account: "acct_7", provider: "github", expires_in: ACCESS_TOKEN_TTL_S });
    expect([await pcsStatus(e, granted.access_token), (await exchange(e, again)).status]).toEqual([200, 400]);

    // 60s code expiry + Apple identity token nonces
    const expiring = await signIn(e);
    e.setNow(60_000);
    const nonce = "nonce-0123456789ab";
    const hashed = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce))).toString("hex");
    const apple = (id_token: string, n: string) => grant(e, { grant_type: "apple_id_token", id_token, nonce: n });
    const idToken = e.s.appleIdToken("acct_apple", hashed);
    expect([
      (await exchange(e, expiring)).status,
      (await apple(e.s.appleIdToken("acct_apple", ""), "")).status,
      (await apple(e.s.appleIdToken("acct_apple", hashed), "nonce-ba9876543210")).status,
      (await apple(e.s.appleIdToken("acct_apple", nonce), nonce)).status,
    ]).toEqual([400, 400, 400, 400]);
    expect((await apple(idToken, nonce)).body).toMatchObject({ account: "acct_apple", provider: "apple" });
    expect((await apple(idToken, nonce)).status).toBe(400);

    // redirects, response_mode, and missing PKCE/state
    for (const ok of ["https://app.ovis.sh/", "ovis://account/callback", "http://127.0.0.1:53117/callback"]) expect(isAllowedRedirect(ok)).toBe(true);
    for (const bad of ["https://app.ovis.sh/account/callback", "https://app.ovis.sh", "https://app.ovis.sh/s/x/", "https://evil.example/account/callback", "http://localhost:53117/callback",
      "http://127.0.0.1:53117/other", "http://127.0.0.1:53117/callback/elsewhere", "http://127.0.0.1:99999/callback", "https://app.ovis.sh/account/callback?x=1"]) expect(isAllowedRedirect(bad)).toBe(false);
    const [loopback, app] = [await signIn(e, "http://127.0.0.1:53117/callback"), await signIn(e, "ovis://account/callback", "fragment")];
    expect([
      loopback.back.hash, loopback.back.searchParams.get("code"),
      (await signIn(e, "http://127.0.0.1:53117/callback", "fragment")).answer.status,
      (await signIn(e, WEB_REDIRECT, "query")).answer.status,
      app.back.search, app.params.get("code"),
    ]).toEqual(["", loopback.code, 400, 400, "", app.code]);
    const { challenge } = await pkce();
    for (const query of [
      `redirect_uri=${encodeURIComponent("https://evil.example/cb")}&state=s&code_challenge=${challenge}&code_challenge_method=S256`,
      `redirect_uri=${encodeURIComponent("ovis://account/callback")}&state=s&code_challenge=${challenge}&code_challenge_method=plain`,
      `redirect_uri=${encodeURIComponent("ovis://account/callback")}&code_challenge=${challenge}&code_challenge_method=S256`,
    ]) expect((await e.send("GET", `/v1/signin/github?${query}`)).status).toBe(400);
  });

  test("refresh token rotation, reuse revocation, access token expiry, signout, and signout/all", async () => {
    const e = makeEnv({ now: T0 });
    const first = (await exchange(e, await signIn(e))).body;
    const second = (await refresh(e, first.refresh_token)).body;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect([await pcsStatus(e, second.access_token), (await refresh(e, first.refresh_token)).status]).toEqual([200, 400]);
    expect([await pcsStatus(e, second.access_token), (await refresh(e, second.refresh_token)).status]).toEqual([401, 400]);

    const granted = (await exchange(e, await signIn(e))).body;
    e.pass(ACCESS_TOKEN_TTL_S * 1000);
    expect(await pcsStatus(e, granted.access_token)).toBe(401);
    const fresh = (await refresh(e, granted.refresh_token)).body;
    expect([(await e.send("POST", "/v1/signout", undefined, String(fresh.access_token))).status, await pcsStatus(e, fresh.access_token), (await refresh(e, fresh.refresh_token)).status]).toEqual([204, 401, 400]);

    const allEnv = makeEnv({ now: 0 });
    const [caller, browser, typed, other] = [allEnv.tok("acct_all"), allEnv.tok("acct_all"), allEnv.tok("acct_all", true), allEnv.tok("acct_other")];
    expect(await allEnv.stat("POST", "/v1/signout/all", {}, typed)).toBe("403 web_sign_in_required");
    allEnv.pass(11 * 60_000);
    const freshAll = allEnv.tok("acct_all");
    expect(await allEnv.stat("POST", "/v1/signout/all", {}, caller)).toBe("403 reauth_required");
    for (const t of [caller, browser, typed]) expect(await pcsStatus(allEnv, t)).toBe(200);
    expect((await allEnv.send("POST", "/v1/signout/all", {}, freshAll)).status).toBe(204);
    for (const t of [freshAll, caller, browser, typed]) expect(await pcsStatus(allEnv, t)).toBe(401);
    expect(await pcsStatus(allEnv, other)).toBe(200);
  });

  test("GitHub device flow: pending, slow_down, PKCE verifier, denial, and delete-account refusal", async () => {
    const e = makeEnv({ now: 0 });
    const startDev = async (body: unknown = {}) => (await e.call<{ device_code: string; user_code: string; interval?: number; code_challenge_method?: string }>("POST", "/v1/signin/github/device", body)).body;
    const poll = async (code: string, extra: Record<string, unknown> = {}) => (await grant(e, { grant_type: DEVICE_GRANT, device_code: code, ...extra })).body;
    const started = await startDev();
    expect([started.interval, (await poll(started.device_code)).error?.code, (await poll(started.device_code)).error?.code]).toEqual([DEVICE_POLL_S, "authorization_pending", "slow_down"]);
    e.pass(60_000);
    e.s.approveDevice(started.user_code, "acct_head");
    const session = await poll(started.device_code);
    e.pass(60_000);
    expect([session.account, (await poll(started.device_code)).error?.code, await e.stat("DELETE", "/v1/account", undefined, String(session.access_token))]).toEqual(["acct_head", "expired_token", "403 web_sign_in_required"]);
    const refreshed = (await refresh(e, session.refresh_token)).body;
    expect([(await e.send("DELETE", "/v1/account", undefined, String(refreshed.access_token))).status, e.s.deleted("acct_head")]).toEqual([403, false]);
    const { verifier, challenge } = await pkce();
    const withPkce = await startDev({ code_challenge: challenge, code_challenge_method: "S256" });
    e.s.approveDevice(withPkce.user_code, "acct_page");
    expect([withPkce.code_challenge_method, (await poll(withPkce.device_code)).error?.code, (await poll(withPkce.device_code, { code_verifier: (await pkce()).verifier })).error?.code, (await poll(withPkce.device_code, { code_verifier: verifier })).account])
      .toEqual(["S256", "invalid_grant", "invalid_grant", "acct_page"]);
    const denied = await startDev();
    e.s.denyDevice(denied.user_code);
    expect((await poll(denied.device_code)).error?.code).toBe("access_denied");
  });
});

describe("the fake account service's doorbell and limits", () => {
  test("push rings on PC join and other-session admissions, and directory/admission limits", async () => {
    const e = makeEnv();
    const [phone, laptop, m] = [e.tok(), e.tok(), pc()];
    expect((await e.send("PUT", "/v1/push", { endpoint: "https://push.ovis.sh/p/1", keys: PUSH_KEYS }, phone)).status).toBe(204);
    await e.put(laptop, m);
    await e.put(laptop, m, { label: "renamed" });
    await e.adm(laptop, m, { key: (await client()).spki });
    await e.adm(phone, m, { key: (await client()).spki });
    const ring = { account: "acct_1", endpoint: "https://push.ovis.sh/p/1", payload: ACCOUNT_RING };
    expect([e.s.rings(), (await e.send("DELETE", "/v1/push", undefined, phone)).status]).toEqual([[ring, ring], 204]);
    await e.adm(laptop, m, { key: (await client()).spki });
    expect(e.s.rings().length).toBe(2);

    const lim = makeEnv();
    const token = lim.tok();
    let last = pc();
    for (let i = 0; i < DIRECTORY_MAX; i++) expect((await lim.put(token, (last = pc()))).status).toBe(200);
    expect(await errCode(await lim.put(token, pc()))).toBe("directory_full");
    for (let i = 0; i < ADMISSIONS_PER_WINDOW; i++) expect((await lim.adm(token, last, { key: (await client()).spki })).status).toBe(200);
    expect((await lim.adm(token, last, { key: (await client()).spki })).status).toBe(429);
  });
});

describe("the fake's snapshot wire (device table P6, G1, P16)", () => {
  async function read(e: Env, m: Machine, ask: { snapshot?: string; page?: number } = {}, listed = true) {
    if (listed) await e.put(e.tok(), m);
    const { challenge_id, proof } = await e.proof(m);
    return e.call<AccountSnapshotPage>("POST", "/v1/pc/snapshot", { server_id: m.serverId, challenge_id, proof, account: "acct_1", ...ask });
  }
  const snap = async (e: Env, m = pc()) => parseSnapshotPage((await read(e, m)).body);
  const postSafety = (e: Env, token: string, record: unknown) => e.stat("POST", "/v1/safety-records", { record }, token);
  const makeBlock = (signer: ClientKey, signer_no: number, target: ClientKey, target_no: number) =>
    signSafetyRecord({ v: 1, account: "acct_1", signed_at: new Date().toISOString(), kind: "block", target: target.spki, target_no, signer: signer.spki, signer_no, nonce: newRecordId() }, signer.pair.privateKey);
  const makeLift = (signer: ClientKey, signer_no: number, target: string) =>
    signSafetyRecord({ v: 1, account: "acct_1", signed_at: new Date().toISOString(), kind: "lift", target, signer: signer.spki, signer_no }, signer.pair.privateKey);

  test("gating, unlisted refusal, and device/removed paging with snapshot_gone", async () => {
    const off = makeEnv();
    expect([(await read(off, pc(), {}, false)).status, (await off.send("POST", "/v1/safety-records", { record: {} }, off.tok())).status]).toEqual([404, 404]);
    const e = makeEnv({ opensAll: true });
    const keys = await clients(SNAPSHOT_PAGE + 1);
    keys.forEach((d, i) => expect(e.s.registerDevice("acct_1", d.spki, `Device ${i}`)).toBe(i + 1));
    const stranger = await read(e, pc(), {}, false);
    expect([stranger.status, stranger.body.error?.code]).toEqual([403, "not_listed"]);
    const m = pc();
    const first = await read(e, m);
    e.s.registerDevice("acct_1", (await client()).spki, "Later");
    const second = await read(e, m, { snapshot: first.body.snapshot, page: 1 });
    expect(assembleSnapshot([parseSnapshotPage(first.body), parseSnapshotPage(second.body)], { account: "acct_1", server_id: m.serverId, lastApplied: null }).devices.map((d) => d.no))
      .toEqual(keys.map((_, i) => i + 1));
    for (const gone of [await read(e, pc(), { snapshot: first.body.snapshot, page: 1 }), (e.s.dropSnapshots(), await read(e, m, { snapshot: first.body.snapshot, page: 1 }))]) {
      expect([gone.status, gone.body.error?.code]).toEqual([410, "snapshot_gone"]);
    }
    const r = makeEnv({ opensAll: true });
    const rm = pc();
    for (const [i, d] of (await clients(SNAPSHOT_PAGE + 1)).entries()) { r.s.registerDevice("acct_1", d.spki, `Device ${i}`); r.s.removeDevice("acct_1", d.spki); }
    const r1 = await read(r, rm);
    const r2 = await read(r, rm, { snapshot: r1.body.snapshot, page: 1 });
    expect([r1.body.last, r1.body.removed.length, assembleSnapshot([parseSnapshotPage(r1.body), parseSnapshotPage(r2.body)], { account: "acct_1", server_id: rm.serverId, lastApplied: null }).removed.length])
      .toEqual([false, SNAPSHOT_PAGE, SNAPSHOT_PAGE + 1]);
  });

  test("T52 & P16/G12: signer eligibility, session binding, block/lift freeze lines, and version bump", async () => {
    const e = makeEnv({ opensAll: true });
    const token = e.tok();
    const [eligibleOld, unready, blocked] = await clients(3);
    const [eNo, uNo, bNo] = [e.s.registerDevice("acct_1", eligibleOld!.spki, "Phone"), e.s.registerDevice("acct_1", unready!.spki, "Old tablet", false), e.s.registerDevice("acct_1", blocked!.spki, "Laptop")];
    const blk = await makeBlock(eligibleOld!, eNo, blocked!, bNo);
    expect([await postSafety(e, token, blk), await postSafety(e, token, await makeLift(unready!, uNo, blk.id))]).toEqual([200, "403 not_eligible"]);
    expect((await snap(e)).freezes.map((line) => line.block)).toEqual([blk.id]);

    // signer signs only on registering sign-in
    const s2 = makeEnv({ opensAll: true });
    const [first, later, [phone, stranger]] = [s2.tok(), s2.tok(), await clients(2)];
    const b2 = await makeBlock(phone!, s2.s.registerSessionKey(first, phone!.spki, "Phone"), stranger!, s2.s.registerDevice("acct_1", stranger!.spki, "Stranger"));
    expect([await postSafety(s2, later, b2), await postSafety(s2, first, b2), await postSafety(s2, later, b2)]).toEqual(["403 signer_not_member", 200, "403 signer_not_member"]);

    // older blocks newer; freeze excludes newer & later; lift restores and bumps version
    const e3 = makeEnv({ opensAll: true });
    const t3 = e3.tok();
    const [d1, d2, d3, d4] = await clients(4);
    const [n1, n2, n3, n4] = [d1, d2, d3, d4].map((d, i) => e3.s.registerDevice("acct_1", d!.spki, `D${i}`)) as [number, number, number, number];
    const wrongWay = await makeBlock(d2!, n2, d1!, n1);
    const b3 = await makeBlock(d1!, n1, d2!, n2);
    expect([
      await postSafety(e3, t3, wrongWay),
      await postSafety(e3, t3, { ...wrongWay, kind: "rename" }),
      await postSafety(e3, t3, b3),
      await postSafety(e3, t3, b3),
      await postSafety(e3, t3, await makeBlock(d1!, n1, d2!, n2)),
    ]).toEqual(["403 signer_not_older", "400 record_invalid", 200, 200, "409 target_removed"]);
    const after = await snap(e3);
    expect({ devices: after.devices.map((d) => [d.no, d.eligible]), removed: after.removed.map((r) => r.no), blocks: after.blocks.map((b) => b.id), freezes: after.freezes })
      .toEqual({ devices: [[n1, true], [n3, false], [n4, false]], removed: [n2], blocks: [b3.id], freezes: [{ block: b3.id, target: d2!.spki, after: n2 }] });
    const laterClient = await client();
    const laterNo = e3.s.registerDevice("acct_1", laterClient.spki, "Later");
    expect((await snap(e3)).devices.map((d) => [d.no, d.eligible])).toEqual([[n1, true], [n3, false], [n4, false], [laterNo, false]]);
    expect([
      await postSafety(e3, t3, await makeBlock(laterClient, laterNo, d1!, n1)),
      await postSafety(e3, t3, await makeBlock(d3!, n3, d4!, n4)),
      await postSafety(e3, t3, await makeLift(d3!, n3, b3.id)),
    ]).toEqual(["403 frozen", "403 frozen", "403 frozen"]);
    const lift = await makeLift(d1!, n1, b3.id);
    expect(await postSafety(e3, t3, lift)).toBe(200);
    const lifted = await snap(e3);
    expect({ freezes: lifted.freezes, lifts: lifted.lifts.map((l) => l.id), version: lifted.version > after.version, eligible: lifted.devices.filter((d) => d.eligible).map((d) => d.no) })
      .toEqual({ freezes: [], lifts: [lift.id], version: true, eligible: [n1, n3, n4, laterNo] });
  });
});

describe("the fake's first-PC exemption, as the account service has it (account#62)", () => {
  const admit = async (e: Env, token: string, m: Machine) => {
    const res = await e.send("POST", `/v1/pcs/${m.serverId}/admit`, {}, token);
    return res.ok ? "admitted" : await errCode(res);
  };
  const fresh = () => makeEnv({ opensAll: true, admitAsksTwoStep: true });

  test.each([
    ["phone signed in first leaves first PC exempt", async () => {
      const e = fresh();
      e.s.registerSessionKey(e.tok(), (await client()).spki, "Phone");
      const [desk, owner] = [pc(), e.tok()];
      expect([(await e.put(owner, desk)).ok, await admit(e, owner, desk)]).toEqual([true, "admitted"]);
    }],
    ["device code pending listing leaves unused; removal marks used", async () => {
      const e = fresh();
      const [desk, owner] = [pc(), e.tok()];
      expect([(await e.put(e.tok("acct_1", true), pc())).ok, (await e.put(owner, desk)).ok, await admit(e, owner, desk)]).toEqual([true, true, "admitted"]);
      const r = fresh();
      const [rem, gone, next] = [r.tok(), pc(), pc()];
      expect((await r.put(rem, gone)).ok).toBe(true);
      await r.del(rem, gone);
      expect([(await r.put(rem, next)).ok, await admit(r, rem, next)]).toEqual([true, "two_step_required"]);
    }],
    ["admitAsksTwoStep off admits used account and confirms device listing", async () => {
      const e = fresh();
      e.s.admitAsksTwoStep = false;
      const [owner, typed] = [e.tok(), pc()];
      expect([(await e.put(owner, pc())).ok, (await e.put(e.tok("acct_1", true), typed)).ok, await admit(e, owner, typed), e.s.pcs("acct_1").find((r) => r.server_id === typed.serverId)?.listed_by_device])
        .toEqual([true, true, "admitted", false]);
    }],
    ["devices count once account has a PC, and always for confirm", async () => {
      const e = fresh();
      e.s.registerSessionKey(e.tok(), (await client()).spki, "Phone");
      const [laptop, desk, second] = pcsN(3);
      expect([(await e.put(e.tok("acct_1", true), laptop!)).ok, await statusOrErr(await e.put(e.tok(), laptop!, { confirm: true }))]).toEqual([true, "403 two_step_required"]);
      const [owner, again] = [e.tok(), e.tok()];
      expect([(await e.put(owner, desk!)).ok, await admit(e, owner, desk!), (await e.put(again, second!)).ok, await admit(e, again, second!)]).toEqual([true, "admitted", true, "two_step_required"]);
    }],
  ])("%s", async (_name, run) => { await run(); });
});

describe("a PC's own leave (account#65)", () => {
  const listed = async (e: Env, token: string) => (await e.pcs(token)).body.pcs.map((row) => row.server_id);

  test("leave requires own proof, blocks PUT with 409 pc_left for 30 days, and lifts on PC proof or expiry", async () => {
    const e = makeEnv({ now: Date.parse("2026-11-21T00:00:00Z") });
    const [token, m, other] = [e.tok(), pc(), pc()];
    expect((await e.put(token, m)).status).toBe(200);
    // invalid leaves are refused and keep PC listed
    expect([
      (await e.leave(m, { server_id: m.serverId, account: "acct_1" })).status,
      (await e.leave(m, { server_id: other.serverId, account: "acct_1", ...(await e.proof(other)) })).status,
      (await e.leave(m, { server_id: m.serverId, account: "acct_1", ...(await e.proof(other)) })).status,
      await listed(e, token),
    ]).toEqual([400, 400, 401, [m.serverId]]);
    // valid leave removes PC and sets 30-day pc_left mark
    expect([(await e.leave(m)).status, await listed(e, token)]).toEqual([204, []]);
    const refused = await parseRes(await e.put(token, m));
    expect([refused.status, refused.body.error, (await e.put(token, m, await e.proof(other))).status])
      .toEqual([409, expect.objectContaining({ code: "pc_left", left_at: new Date(e.now()).toISOString() }), 401]);
    const proof = await e.proof(m);
    expect([(await e.put(token, m, proof)).status, await listed(e, token), (await e.put(token, m, proof)).status, (await e.put(token, m)).status]).toEqual([200, [m.serverId], 401, 200]);
    expect((await e.leave(m)).status).toBe(204);
    e.pass(PC_LEFT_MS);
    expect((await e.put(token, m)).status).toBe(200);
  });
});

describe("adding a PC with an old sign-in's key proof, and who asks", () => {
  async function signedIn() {
    const e = makeEnv({ now: Date.now(), opensAll: true });
    const [own, key] = [e.tok(), await client()];
    e.s.registerSessionKey(own, key.spki, "Phone");
    const listing = (m: Machine) => e.s.pcs("acct_1").find((row) => row.server_id === m.serverId)?.listing_id ?? "";
    const proof = async (token: string, signer: ClientKey, purpose: PcAddPurpose, m: Machine, over?: string) => {
      const { challenge_id, challenge, expires_in } = (await e.call<{ challenge_id: string; challenge: string; expires_in: number }>("POST", "/v1/pcs/challenge", {}, token)).body;
      expect(expires_in * 1000).toBe(PC_ADD_CHALLENGE_TTL_MS);
      const bytes = pcAddSigningBytes(purpose, "acct_1", m.serverId, over ?? listing(m), challenge_id, challenge);
      return { challenge_id, signature: toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.pair.privateKey, bytes))) };
    };
    const typedIn = async (m: Machine, extra: Record<string, unknown> = {}) =>
      expect(await statusOrErr(await e.put(e.tok("acct_1", true), m, { label: "desk", relay: "wss://relay.test", ...extra }))).toBe(200);
    return { ...e, own, key, proof, typedIn };
  }

  test("challenge gating, key-proof validation, TTL, and sign-in binding", async () => {
    const x = await signedIn();
    expect([await x.stat("POST", "/v1/pcs/challenge", {}, x.own), await x.stat("POST", "/v1/pcs/challenge", {}, x.tok("acct_1", true))]).toEqual([200, "403 own_sign_in_required"]);
    x.s.opensAll = false;
    expect(await x.stat("POST", "/v1/pcs/challenge", {}, x.own)).toBe("404 not_found");
    x.s.opensAll = true;
    x.s.pcAddProofs = false;
    expect(await x.stat("POST", "/v1/pcs/challenge", {}, x.own)).toBe("404 not_found");
    x.s.pcAddProofs = true;

    const m = pc();
    x.pass(30 * DAY);
    await x.typedIn(m);
    const tryAdmit = (body: unknown, token = x.own) => x.stat("POST", `/v1/pcs/${m.serverId}/admit`, body, token);
    for (const [body, expected] of [
      [{}, "403 session_not_fresh"],
      [{ key_proof: { challenge_id: "x", signature: "y" } }, "400 invalid_request"],
      [{ key_proof: await x.proof(x.own, await client(), "admit", m) }, "403 session_not_fresh"],
      [{ key_proof: await x.proof(x.own, x.key, "confirm", m) }, "403 session_not_fresh"],
      [{ key_proof: await x.proof(x.own, x.key, "admit", m, "0".repeat(32)) }, "403 session_not_fresh"],
    ] as const) expect(await tryAdmit(body)).toBe(expected);
    const late = await x.proof(x.own, x.key, "admit", m);
    x.pass(PC_ADD_CHALLENGE_TTL_MS + 1);
    const good = await x.proof(x.own, x.key, "admit", m);
    expect([
      await tryAdmit({ key_proof: late }),
      await tryAdmit({ key_proof: await x.proof(x.own, x.key, "admit", m) }, x.tok()),
      await tryAdmit({ key_proof: good }),
      await tryAdmit({ key_proof: good }),
      x.s.pcs("acct_1")[0]?.listed_by_device,
    ]).toEqual(["400 challenge_invalid", "400 challenge_invalid", 200, "400 challenge_invalid", false]);
  });

  test("confirm, new listing, upkeep, device listing, listProofRequired=false, and pcAddProofs=false", async () => {
    const x = await signedIn();
    x.pass(30 * DAY);
    const [typed, fresh, kept, quiet, badly, before, typedBefore] = pcsN(7) as [Machine, Machine, Machine, Machine, Machine, Machine, Machine];
    await x.typedIn(typed);
    const putStat = (t: string, m: Machine, extra?: Record<string, unknown>) => x.put(t, m, extra).then(statusOrErr);
    expect([
      await putStat(x.own, typed, { confirm: true }),
      await putStat(x.own, typed, { confirm: true, key_proof: await x.proof(x.own, x.key, "confirm", typed) }),
      await putStat(x.own, fresh),
      x.s.pcs("acct_1").some((row) => row.server_id === fresh.serverId),
      await putStat(x.own, fresh, { key_proof: await x.proof(x.own, x.key, "list", fresh) }),
      x.s.pcs("acct_1").find((row) => row.server_id === fresh.serverId)?.listed_by_device,
      await putStat(x.own, fresh, { label: "renamed" }),
    ]).toEqual(["403 session_not_fresh", 200, "403 session_not_fresh", false, 200, false, 200]);
    const typedOld = x.tok("acct_1", true);
    x.pass(30 * DAY);
    expect(await putStat(typedOld, kept)).toBe(200);
    x.s.listProofRequired = false;
    expect([await putStat(x.own, quiet), await putStat(x.own, badly, { key_proof: await x.proof(x.own, await client(), "list", badly) })]).toEqual([200, "403 session_not_fresh"]);
    x.s.listProofRequired = true;
    x.s.pcAddProofs = false;
    await x.typedIn(typedBefore);
    const dummy = { challenge_id: "0".repeat(32), signature: "A".repeat(86) };
    expect([await putStat(x.own, before), await putStat(x.own, typedBefore, { confirm: true, key_proof: dummy }), await x.stat("POST", `/v1/pcs/${typedBefore.serverId}/admit`, { key_proof: dummy }, x.own)])
      .toEqual([200, "403 session_not_fresh", "400 invalid_request"]);
  });

  test("asking metadata, 10-minute expiry on admit/confirm, DELETE rules, and pcAddProofs=false fallback", async () => {
    const x = await signedIn();
    x.s.requestPlace = { country: "KR", city: "Seoul" };
    const [asking, lapsed, member] = pcsN(3) as [Machine, Machine, Machine];
    await x.typedIn(asking, { os: "linux" });
    const row = async (m: Machine) => (await x.pcs(x.own, "?include=unconfirmed")).body.pcs.find((each) => each.server_id === m.serverId)!;
    const { asking_os, asking_country, asking_city, asking_until } = await row(asking);
    expect({ asking_os, asking_country, asking_city }).toEqual({ asking_os: "linux", asking_country: "KR", asking_city: "Seoul" });
    expect(Date.parse(asking_until as string) - Date.now()).toBeGreaterThan(LISTING_ASKS_MS - 60_000);
    await x.typedIn(lapsed);
    x.pass(LISTING_ASKS_MS + 1);
    expect([
      await x.stat("POST", `/v1/pcs/${lapsed.serverId}/admit`, { key_proof: await x.proof(x.own, x.key, "admit", lapsed) }, x.own),
      await statusOrErr(await x.put(x.own, lapsed, { confirm: true, key_proof: await x.proof(x.own, x.key, "confirm", lapsed) })),
      await statusOrErr(await x.del(x.own, lapsed)),
      await statusOrErr(await x.put(x.own, member, { key_proof: await x.proof(x.own, x.key, "list", member) })),
      await statusOrErr(await x.del(x.own, member)),
    ]).toEqual(["409 listing_expired", "409 listing_expired", 204, 200, "403 reauth_required"]);
    x.s.pcAddProofs = false;
    expect([Object.keys(await row(asking)).filter((n) => n.startsWith("asking_")), await statusOrErr(await x.del(x.own, asking))]).toEqual([[], "403 reauth_required"]);
  });
});

describe("PC invites (POST /v1/pc-invites, /v1/pc-invites/redeem)", () => {
  const DEAD = { status: 400, body: { error: { code: "invite_invalid", message: "This invite does not work" } } };
  const expectDead = (res: { status: number; body: unknown }) => expect({ status: res.status, body: res.body }).toEqual(DEAD);
  const invKey = async (acct = "acct_1") => (await newInvite(BASE, acct, null)).key;

  function invEnv(opensAll = true) {
    const e = makeEnv({ now: T_INV, opensAll });
    const made = (token: string, body: unknown) => e.call("POST", "/v1/pc-invites", body, token);
    const invite = async (account = "acct_1", auto = false): Promise<string> => {
      const fresh = await newInvite(BASE, account, null);
      const res = await made(e.tok(account), { invite_key: fresh.key, ...(auto ? { auto: true } : {}) });
      expect([res.status, res.body.account]).toEqual([200, account]);
      return fresh.line;
    };
    const redeem = async (line: string, m: Machine, extra: Record<string, unknown> = {}, signed: Partial<Omit<InviteRedeem, "account">> = {}) => {
      const read = await readJoinLine(line, READER);
      const { challenge_id, proof } = await e.proof(m);
      const invite_signature = await signInviteRedeem(read, { server_id: m.serverId, public_key: m.publicKey, challenge_id, ...signed });
      return e.call("POST", "/v1/pc-invites/redeem", { invite_key: read.key, invite_signature, server_id: m.serverId, public_key: m.publicKey, relay: RELAY, label: "Desk", os: "linux", challenge_id, proof, ...extra });
    };
    const admission = async (m: Machine, account = "acct_1") => {
      const { challenge_id, proof } = await e.proof(m);
      return e.call("POST", "/v1/pc/admission", { server_id: m.serverId, account, with_listing_id: true, challenge_id, proof });
    };
    const press = async (m: Machine) => (await e.send("POST", `/v1/pcs/${m.serverId}/admit`, {}, e.tok())).status;
    return { ...e, made, invite, redeem, admission, press };
  }

  test("creating invites: shape, unique key, strict body, device/stale/cap/flag refusals", async () => {
    const e = invEnv(false);
    const [token, first] = [e.tok(), await newInvite(BASE, "acct_1", null)];
    const answered = await e.made(token, { invite_key: first.key });
    expect([answered.status, answered.body]).toEqual([200, { id: answered.body.id, account: "acct_1", expires_at: new Date(e.now() + 15 * 60_000).toISOString(), auto: false }]);
    expect(answered.body.id).toMatch(/^[0-9a-f]{32}$/);
    expect([(await e.made(token, { invite_key: first.key })).body.error?.code, (await e.made(e.tok("acct_2"), { invite_key: first.key })).body.error?.code, (await e.made(token, { invite_key: await invKey(), auto: true })).body.auto])
      .toEqual(["invite_key_used", "invite_key_used", true]);
    for (const body of [{}, { invite_key: await invKey(), auto: "yes" }, { invite_key: await invKey(), other: 1 }, { invite_key: "A".repeat(122) }, { invite_key: await invKey(), invite: "x" }, []]) {
      expect((await e.made(token, body)).body.error?.code).toBe("invalid_request");
    }
    expect((await e.made(e.tok("acct_1", true), { invite_key: await invKey() })).body.error?.code).toBe("own_sign_in_required");
    for (let open = 2; open < 5; open++) expect((await e.made(token, { invite_key: await invKey() })).status).toBe(200);
    expect(await e.made(token, { invite_key: await invKey() })).toMatchObject({ status: 409, body: { error: { code: "invites_full" } } });
    e.pass(11 * 60_000);
    expect(await e.made(token, { invite_key: await invKey() })).toMatchObject({ status: 403, body: { error: { code: "session_not_fresh" } } });
    e.s.pcInvites = false;
    expect((await e.made(e.tok(), { invite_key: await invKey() })).status).toBe(404);
  });

  test("plain invite: idempotent redeem, other PC dead, Add admission, 15m/10m expiry, and PC leave", async () => {
    const e = invEnv();
    const [line, m, m2] = [await e.invite(), pc(), pc()];
    const first = await e.redeem(line, m);
    expect([first.status, first.body]).toEqual([200, expect.objectContaining({ account: "acct_1", auto: false, card_until: new Date(e.now() + 10 * 60_000).toISOString(), admission_until: null })]);
    expect(e.s.pcs("acct_1")).toMatchObject([{ server_id: m.serverId, label: "Desk", listed_by_device: true, listing_id: first.body.listing_id }]);
    expect((await e.redeem(line, m)).body).toEqual(first.body);
    expectDead(await e.redeem(line, pc()));
    expect([(await e.admission(m)).body.error?.code, await e.press(m)]).toEqual(["no_admission", 200]);
    expect(await e.admission(m)).toMatchObject({ status: 200, body: { account: "acct_1", listing_id: first.body.listing_id } });
    e.pass(15 * 60_000);
    expectDead(await e.redeem(line, m));
    expect((await e.redeem(await e.invite(), m2)).status).toBe(200);
    e.pass(10 * 60_000 + 1);
    expect([(await e.admission(m2)).body.error?.code, await e.stat("POST", `/v1/pcs/${m2.serverId}/admit`, {}, e.tok()), (await e.leave(m2)).status, e.s.pcs("acct_1").some((row) => row.server_id === m2.serverId)])
      .toEqual(["listing_expired", "409 listing_expired", 204, false]);
    expect([(await e.redeem(await e.invite(), m2)).status, (await e.admission(m2)).body.error?.code]).toEqual([200, "no_admission"]);
  });

  test("redeem verification: signature binding, field validation, revocation, and expiry", async () => {
    const e = invEnv(false);
    const line = await e.invite();
    expectDead(await e.redeem((await newInvite(BASE, "acct_1", null)).line, pc()));
    for (const signed of [{ server_id: pc().serverId }, { public_key: pc().publicKey }, { challenge_id: "0".repeat(32) }]) expectDead(await e.redeem(line, pc(), {}, signed));
    const elsewhere = await newInvite(BASE, "acct_2", null);
    expect((await e.made(e.tok(), { invite_key: elsewhere.key })).status).toBe(200);
    expectDead(await e.redeem(elsewhere.line, pc()));
    expectDead(await e.redeem(line, pc(), { invite_key: (await readJoinLine((await newInvite(BASE, "acct_1", null)).line, READER)).key }));
    expectDead(await e.redeem(line, pc(), { invite_signature: "A".repeat(86) }));
    for (const [extra, expected] of [
      [{ invite: line }, "invalid_request"], [{ proof: "x".repeat(86) }, "proof_invalid"], [{ public_key: pc().publicKey }, "server_key_mismatch"],
      [{ relay: "https://relay.ovis.sh" }, "invalid_relay"], [{ label: "a\u0007b" }, "invalid_label"], [{ os: "beos" }, "invalid_request"],
    ] as const) expect((await e.redeem(line, pc(), extra)).body.error?.code).toBe(expected);
    expect((await e.redeem(line, pc())).status).toBe(200);
    const [expired, revoked, owner] = [await e.invite(), await e.invite(), e.tok()];
    const id = (await e.call<{ invites: { id: string }[] }>("GET", "/v1/pc-invites", undefined, owner)).body.invites.at(-1)!.id;
    expect((await e.send("DELETE", `/v1/pc-invites/${id}`, undefined, owner)).status).toBe(204);
    expectDead(await e.redeem(revoked, pc()));
    e.pass(15 * 60_000);
    expectDead(await e.redeem(expired, pc()));
  });

  test("auto invite: immediate admission, 10m expiry, maker sign-out lifecycle, and daily one-press cap", async () => {
    const e = invEnv();
    const m = pc();
    const first = await e.redeem(await e.invite("acct_1", true), m);
    expect([first.body, (await e.admission(m)).status]).toEqual([{ account: "acct_1", listing_id: first.body.listing_id, auto: true, card_until: null, admission_until: "2026-11-24T00:10:00.000Z" }, 200]);
    const [owner, unused] = [e.tok(), await newInvite(BASE, "acct_1", null)];
    expect([(await e.made(owner, { invite_key: unused.key, auto: true })).status, (await e.send("POST", "/v1/signout", {}, owner)).status, (await e.redeem(unused.line, pc())).body.error?.code])
      .toEqual([200, 204, "invite_invalid"]);
    const [maker, used, other] = [e.tok(), await newInvite(BASE, "acct_1", null), pc()];
    expect((await e.made(maker, { invite_key: used.key, auto: true })).status).toBe(200);
    const once = await e.redeem(used.line, other);
    expect([once.status, (await e.send("POST", "/v1/signout", {}, maker)).status]).toEqual([200, 204]);
    expect([(await e.admission(other)).body.error?.code, e.s.pcs("acct_1").find((r) => r.server_id === other.serverId)?.listed_by_device, (await e.redeem(used.line, other)).body])
      .toEqual(["no_admission", false, { ...once.body, admission_until: null }]);
    const slow = pc();
    expect((await e.redeem(await e.invite("acct_1", true), slow)).status).toBe(200);
    e.pass(10 * 60_000 + 1);
    expect((await e.admission(slow)).body.error?.code).toBe("no_admission");

    const cap = invEnv();
    expect((await cap.redeem(await cap.invite("acct_1", true), pc())).status).toBe(200);
    const early = await cap.invite("acct_1", true);
    for (let i = 0; i < 2; i++) expect((await cap.redeem(await cap.invite("acct_1", true), pc())).status).toBe(200);
    const refused = await cap.made(cap.tok(), { invite_key: await invKey(), auto: true });
    expect([refused.status, refused.body.error?.code, Number(refused.headers.get("retry-after")) > 0, (await cap.invite()).startsWith("ovis-join:1:")]).toEqual([429, "pc_add_cap", true, true]);
    const late = pc();
    expect([(await cap.redeem(early, late)).body.error?.code, cap.s.pcs("acct_1").some((r) => r.server_id === late.serverId), (await cap.redeem(early, late)).body.error?.code])
      .toEqual(["pc_add_cap", false, "pc_add_cap"]);
    cap.pass(DAY);
    expect([(await cap.redeem(early, late)).body.error?.code, (await cap.redeem(await cap.invite("acct_1", true), late)).status]).toEqual(["invite_invalid", 200]);
  });

  test("directory_full, per-PC redeem rate limit, and GET/DELETE /v1/pc-invites", async () => {
    const full = invEnv(false);
    const tok = full.tok();
    for (let i = 0; i < DIRECTORY_MAX; i++) expect((await full.put(tok, pc())).status).toBe(200);
    const [line, m] = [await full.invite(), pc()];
    expect((await full.redeem(line, m)).body.error?.code).toBe("directory_full");
    for (let tries = 1; tries < 10; tries++) await full.redeem(line, m, { label: "" });
    const { challenge_id, proof } = await full.proof(m);
    const limited = await full.send("POST", "/v1/pc-invites/redeem", { invite_key: "x", invite_signature: "y", server_id: m.serverId, public_key: m.publicKey, relay: RELAY, label: "Desk", challenge_id, proof });
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "60"]);

    const e = invEnv(false);
    e.s.requestPlace = { country: "KR", city: "Seoul" };
    const [owner, usedInvite, m2] = [e.tok(), await newInvite(BASE, "acct_1", null), pc()];
    e.s.registerSessionKey(owner, (await client()).spki, "Pixel");
    const used = (await e.made(owner, { invite_key: usedInvite.key, auto: true })).body;
    const open = (await e.made(e.tok(), { invite_key: await invKey() })).body;
    expect((await e.redeem(usedInvite.line, m2)).status).toBe(200);
    const list = (token = owner) => e.call<{ invites: Record<string, unknown>[] }>("GET", "/v1/pc-invites", undefined, token);
    const listed = await list();
    expect(JSON.stringify(listed.body)).not.toContain(usedInvite.key);
    expect(listed.body.invites).toEqual([
      { id: used.id, made_at: "2026-11-24T00:00:00.000Z", expires_at: "2026-11-24T00:15:00.000Z", auto: true, device_no: 1, device_label: "Pixel", yours: true, used_at: "2026-11-24T00:00:00.000Z",
        used_by: { server_id: m2.serverId, listing_id: e.s.pcs("acct_1")[0]!.listing_id, label: "Desk", os: "linux", country: "KR", city: "Seoul" } },
      { id: open.id, made_at: "2026-11-24T00:00:00.000Z", expires_at: "2026-11-24T00:15:00.000Z", auto: false, device_no: null, device_label: null, yours: false, used_at: null, used_by: null },
    ]);
    const remove = (id: unknown, token = owner) => e.call("DELETE", `/v1/pc-invites/${String(id)}`, undefined, token);
    expect([
      (await remove(used.id)).body.error?.code, (await remove(open.id)).status, (await remove(open.id, e.tok("acct_2"))).status,
      (await remove("0".repeat(32))).status, (await list(e.tok("acct_1", true))).body.error?.code, (await list()).body.invites.map((row) => row.id),
    ]).toEqual(["invite_used", 204, 404, 404, "own_sign_in_required", [used.id as string]]);
    e.pass(DAY);
    expect((await list(e.tok())).body.invites).toEqual([]);
  });
});

describe("what a PC moving between accounts reads of the service", () => {
  const proved = async (service: FakeAccountService, machine: Machine, path: string, body: Record<string, unknown>) => {
    const { challenge_id, frame } = await (await service.fetch(req("POST", "/v1/pc/challenge", { server_id: machine.serverId, public_key: machine.publicKey }))).json() as { challenge_id: string; frame: string };
    const proof = answerServerChallenge(frame, machine.keys.secretKey, { server_id: machine.serverId, role: "account", connection_id: challenge_id });
    return service.fetch(req("POST", path, { server_id: machine.serverId, challenge_id, proof, ...body }));
  };

  test("an admit repeated within ten minutes answers the admission it made, also after the PC took it, and missing relay pass returns 503", async () => {
    const { s: service, send, put } = makeEnv({ opensAll: true });
    service.completions = true;
    const token = service.issueToken("acct_1", { twoStep: true }), machine = pc();
    expect((await put(token, machine)).status).toBe(200);
    const first = await (await send("POST", `/v1/pcs/${machine.serverId}/admit`, {}, token)).json() as { admitted_at: string };
    expect((await proved(service, machine, "/v1/pc/admission", { account: "acct_1", with_listing_id: true })).status).toBe(200);
    const admitted = async () => (await (await proved(service, machine, "/v1/pc/mailbox", { account: "acct_1", with_listing_id: true })).json() as { listing_admitted: boolean }).listing_admitted;
    expect(await admitted()).toBe(true);
    const again = await send("POST", `/v1/pcs/${machine.serverId}/admit`, {}, token);
    expect([again.status, (await again.json() as { admitted_at: string }).admitted_at, await admitted()]).toEqual([200, first.admitted_at, true]);
    const noPass = await proved(new FakeAccountService(), pc(), "/v1/pc/relay-pass", { account: "acct_1", pass_versions: [1, 2] });
    expect([noPass.status, await errCode(noPass)]).toEqual([503, "relay_pass_unavailable"]);
  });
});
