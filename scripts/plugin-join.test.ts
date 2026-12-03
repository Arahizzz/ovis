/**
 * `ovis join` against a stand-in local server whose account calls go to FakeAccountService with real key proofs.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";

import { newInvite } from "../shared/pc-invite.ts";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { importPublicKey, importSecretKey } from "../shared/relay-e2ee.ts";
import { answerServerChallenge } from "../shared/relay-server-proof.ts";
import { loadRelayIdentity } from "../server/relay/identity.ts";
import { absoluteInviteFile, join, JOIN_EXIT, parseJoinArgs, readInviteFile } from "./plugin-join.ts";
import { linkSettings } from "./plugin-link.ts";
import { createKeyboard, createScratchPool, encodeTestOffer, jsonError, TEST_ORIGIN, TEST_RELAY, TEST_SERVICE } from "./plugin.test-helpers.ts";

const CLOSING = "Check: ovis status      Undo: ovis logout\n";
const HINT = "If your phone asks for six digits when you open old-desktop, run ovis approve on this PC and type them.\n";
const ASKED = [
  "This invite adds this PC to Ovis account acct_1.",
  "Compare this ID with Settings → Manage account → Account ID in your",
  "Ovis app, or with ovis status on a PC you already use.",
  "Is this your account? Type yes to add this PC to it: ",
].join("\n");

const pool = createScratchPool("ovis-join-");
afterEach(() => pool.cleanup());

function clock() {
  let now = Date.parse("2026-11-24T12:00:00Z");
  return {
    now: () => now,
    pass: (ms: number) => { now += ms; },
    wait: async (ms: number, signal: AbortSignal) => { signal.throwIfAborted(); await new Promise((resolve) => setTimeout(resolve, 0)); now += ms; signal.throwIfAborted(); },
  };
}
type FakeClock = ReturnType<typeof clock>;

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly line: string;
  readonly made: string;
  readonly service: FakeAccountService;
  readonly serverId: string;
  readonly local: string[];
  readonly calls: string[];
  readonly bodies: string[];
  readonly beforeQuestion: { readonly service: string[]; readonly local: string[] } | null;
  readonly pressed: string[];
  readonly listed: () => { server_id: string; listed_by_device?: boolean }[];
  readonly stateDir: string;
  readonly state: { account: string | null; named: string | null; relayOn: boolean; namings: (string | null)[]; stops: number };
}

interface Setup {
  readonly args?: readonly string[] | ((line: string) => readonly string[]);
  readonly auto?: boolean;
  readonly line?: (made: string) => string;
  readonly terminal?: boolean;
  readonly isTty?: boolean;
  readonly confirm?: string | false;
  readonly pressAfter?: number;
  readonly stopAt?: number;
  readonly inAccount?: string;
  readonly running?: boolean;
  readonly blocked?: string;
  readonly prepare?: (service: FakeAccountService, time: FakeClock) => Promise<void> | void;
  readonly afterMade?: (service: FakeAccountService) => Promise<void> | void;
  readonly serviceAnswer?: (path: string, request: Request, stop: () => void, forward: () => Promise<Response>) => Response | Promise<Response | undefined> | undefined;
  readonly localAnswer?: (path: string, request: Request) => Response | Promise<Response> | undefined;
  readonly relayOff?: boolean;
  readonly namedBefore?: string;
  readonly settings?: Record<string, string>;
  readonly inviteEnv?: string | ((line: string) => string);
  readonly stdin?: string;
  readonly service?: FakeAccountService;
  readonly time?: FakeClock;
  readonly stateDir?: string;
  readonly inviteService?: string;
  readonly inviteList?: string;
  readonly inviteAccount?: string;
}

async function joining(setup: Setup = {}): Promise<Run> {
  const stateDir = setup.stateDir ?? pool.make();
  const identity = loadRelayIdentity(stateDir);
  const time = setup.time ?? clock();
  const service = setup.service ?? new FakeAccountService(time.now);
  service.opensAll = true;
  await setup.prepare?.(service, time);
  const ACCOUNT = setup.inviteAccount ?? "acct_1";
  const owner = service.issueToken(ACCOUNT);
  const fresh = await newInvite(setup.inviteService ?? TEST_SERVICE, ACCOUNT, setup.inviteList ?? null);
  const made = await service.fetch(new Request(`${TEST_SERVICE}/v1/pc-invites`, {
    method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
    body: JSON.stringify({ invite_key: fresh.key, ...setup.auto ? { auto: true } : {} }),
  }));
  expect(made.status).toBe(200);
  await setup.afterMade?.(service);
  const madeLine = fresh.line;
  const line = setup.line?.(madeLine) ?? madeLine;
  const state = { account: setup.inAccount ?? null as string | null, named: setup.namedBefore ?? null as string | null, relayOn: setup.relayOff !== true, namings: [] as (string | null)[], stops: 0 };
  const local: string[] = [], calls: string[] = [], bodies: string[] = [], pressed: string[] = [];
  const stop = new AbortController();

  const serviceFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    calls.push(`${req.method} ${path}`);
    bodies.push(await req.clone().text());
    expect(new URL(req.url).origin).toBe(TEST_SERVICE);
    return await setup.serviceAnswer?.(path, req.clone(), () => stop.abort(), () => service.fetch(req.clone())) ?? await service.fetch(req);
  };
  const prove = async () => {
    const challenge = await (await serviceFetch(`${TEST_SERVICE}/v1/pc/challenge`, { method: "POST", body: JSON.stringify({ server_id: identity.server_id, public_key: bytesToHex(importPublicKey(identity.public_key)) }) })).json() as { challenge_id: string; frame: string };
    return { server_id: identity.server_id, challenge_id: challenge.challenge_id, proof: answerServerChallenge(challenge.frame, importSecretKey(identity.secret_key), { server_id: identity.server_id, role: "account", connection_id: challenge.challenge_id })! };
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const req = new Request(input, init);
    const url = new URL(req.url);
    expect(url.origin).toBe(TEST_ORIGIN);
    const path = url.pathname;
    local.push(`${req.method} ${path}`);
    const answered = await setup.localAnswer?.(path, req.clone());
    if (answered !== undefined) return answered;
    if (path === "/api/account/status") return Response.json({ account: state.account, enrolling: false });
    if (path === "/api/relay" && req.method === "GET") return Response.json({ phase: !state.relayOn ? "off" : state.account === null ? "connecting" : "online", blocked: setup.blocked ?? null, relay_account: state.named });
    if (path === "/api/relay/start") { state.relayOn = true; return Response.json({ phase: "connecting", blocked: null }); }
    if (path === "/api/relay/stop") { state.relayOn = false; state.stops++; return Response.json({ phase: "off", blocked: null }); }
    if (path === "/api/relay/link") return Response.json({ url: encodeTestOffer(identity, { name: "old-desktop" }) });
    if (path === "/api/relay/link/close") return Response.json({ ok: true });
    if (path === "/api/account/relay-account") { state.named = (await req.json() as { account: string | null }).account; state.namings.push(state.named); return new Response(null, { status: 204 }); }
    if (path === "/api/account/pc-proof") return Response.json(await prove());
    if (path === "/api/account/one-press") {
      const body = await req.json() as { account?: unknown };
      if (typeof body.account !== "string") return jsonError("invalid_account", 400);
      pressed.push(body.account);
      if (pressed.length === setup.stopAt) { stop.abort(); return jsonError("no_admission", 404); }
      if (pressed.length === setup.pressAfter) {
        const admit = await service.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${identity.server_id}/admit`, { method: "POST", headers: { authorization: `Bearer ${service.issueToken(ACCOUNT)}` }, body: "{}" }));
        expect(admit.status).toBe(200);
      }
      if (state.named !== body.account) return jsonError("account_mismatch", 409);
      if (state.account !== null) return jsonError("in_account", 409);
      const admitted = await serviceFetch(`${TEST_SERVICE}/v1/pc/admission`, { method: "POST", body: JSON.stringify({ ...await prove(), account: body.account, with_listing_id: true }) });
      if (admitted.status === 404) return jsonError("no_admission", 404);
      if (!admitted.ok) {
        const code = ((await admitted.json()) as { error?: { code?: string } }).error?.code;
        return code === "listing_expired" ? jsonError("listing_expired", 409) : jsonError("account_unavailable", 503);
      }
      state.account = body.account;
      return Response.json({ account: state.account });
    }
    return jsonError("not_found", 404);
  };

  const keys = createKeyboard();
  const out: string[] = [], err: string[] = [];
  let beforeQuestion: Run["beforeQuestion"] = null;
  const heard = (text: string): void => {
    if (text.includes("Is this your account? Type yes")) {
      beforeQuestion ??= { service: [...calls], local: [...local] };
      if (setup.confirm !== false) { time.pass(2_000); keys.type(setup.confirm ?? "yes"); }
    }
  };
  const args = typeof setup.args === "function" ? setup.args(line) : setup.args ?? ["--invite-file", "/invite"];
  const inviteEnv = typeof setup.inviteEnv === "function" ? setup.inviteEnv(line) : setup.inviteEnv;
  const code = await join(args, {
    origin: TEST_ORIGIN, headers: {}, fetch, serviceFetch, accountService: TEST_SERVICE, now: time.now, wait: time.wait, signal: stop.signal,
    lines: keys.lines, discard: keys.discard, terminal: setup.terminal ?? true, isTty: setup.isTty ?? true, running: setup.running ?? true,
    ...linkSettings(setup.settings ?? {}),
    ...inviteEnv === undefined ? {} : { inviteEnv },
    platform: "linux",
    readFile: (path) => { if (path !== "/invite") throw new Error("ENOENT"); return `${line}\n`; },
    readStdin: async () => setup.stdin ?? `  ${line}\n`,
    out: (text) => { out.push(text); heard(text); },
    err: (text) => { err.push(text); heard(text); },
  });
  return {
    code, out: out.join(""), err: err.join(""), line, made: madeLine, service, serverId: identity.server_id, local, calls, bodies, beforeQuestion, pressed, stateDir, state,
    listed: () => service.pcs(ACCOUNT).filter((e) => e.server_id === identity.server_id),
  };
}

const secretOf = (line: string): string => (JSON.parse(Buffer.from(line.slice("ovis-join:1:".length), "base64url").toString("utf8")) as { secret: string }).secret;

function expectNoInvite(run: Run): void {
  const secret = secretOf(run.made);
  expect(secret).toHaveLength(184);
  const payload = run.made.slice("ovis-join:1:".length);
  for (const text of [run.out, run.err, ...run.bodies]) {
    for (const part of [secret, payload, secret.slice(40, 80), payload.slice(-60)]) expect(text).not.toContain(part);
    expect(text).not.toContain("ovis-join:1:eyJ");
  }
}

const PINNED_JSON: Setup = { args: ["--invite-file", "/invite", "--account", "acct_1", "--json"], terminal: false, isTty: false };

describe("ovis join: the invite", () => {
  it("reads from file, stdin, argv, or OVIS_INVITE, and sends only public key + signature", async () => {
    const pinned = ["--account", "acct_1"];
    for (const [form, setup] of [
      ["a file", { args: ["--invite-file", "/invite", ...pinned] }],
      ["standard input", { args: ["-", ...pinned] }],
      ["the command line", { args: (line: string) => [line, ...pinned] }],
      ["OVIS_INVITE", { args: pinned, inviteEnv: (line: string) => ` ${line}\n` }],
    ] as const) {
      const run = await joining({ ...setup, terminal: false, isTty: false, pressAfter: 1 });
      expect([form, run.code]).toEqual([form, 0]);
      expect(run.calls).toContain("POST /v1/pc-invites/redeem");
      expectNoInvite(run);
    }
    expect((await joining({ args: ["--invite-file", "/invite", ...pinned], inviteEnv: "ovis-join:1:x", terminal: false, isTty: false, pressAfter: 1 })).code).toBe(0);

    const run = await joining({ pressAfter: 1 });
    expect(run.code).toBe(0);
    const redeem = JSON.parse(run.bodies[run.calls.indexOf("POST /v1/pc-invites/redeem")]!) as Record<string, string>;
    expect(Object.keys(redeem).sort()).toEqual(["challenge_id", "invite_key", "invite_signature", "label", "os", "proof", "public_key", "relay", "server_id"]);
    expect(redeem.invite_signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expectNoInvite(run);
  });

  it("refuses bad args, malformed invites, wrong service, and signed-list invites before sending anything", async () => {
    const line = (await newInvite(TEST_SERVICE, "acct_1", null)).line;
    for (const [args, said] of [
      [[line, "--invite-file", "/invite"], "give the invite one way only"],
      [[line, line], "give the invite one way only"],
      [["-", "--invite-file", "/invite"], "give the invite one way only"],
      [[], "needs an invite line you already have"],
      [["--invite-file"], "--invite-file needs a value"],
      [["--force", line], "unknown flag --force"],
      [[`--account=${line}`, "--invite-file", "/invite"], "--account takes the id of the Ovis account the invite is for"],
    ] as const) {
      const run = await joining({ args });
      expect([args, run.code, run.local, run.calls]).toEqual([args, JOIN_EXIT.usage, [], []]);
      expect(run.out).toContain(said);
      expect(run.out).not.toContain(secretOf(line).slice(40, 80));
    }
    const unread = await joining({ args: ["--invite-file", "/elsewhere"] });
    expect([unread.code, unread.out]).toEqual([JOIN_EXIT.usage, "Could not read the file --invite-file names (it must be a file you can read). Nothing was sent.\n"]);
    expect(parseJoinArgs(["--json", "-", "--account=acct_1"])).toEqual({ source: { kind: "stdin" }, account: "acct_1", json: true });

    const NOT_ONE = "That is not an Ovis invite: an invite is one line that starts with ovis-join:1:. Nothing was sent.\n";
    for (const mutate of [
      (m: string) => `${m}x`, (m: string) => m.slice(0, -1), () => "hello", (m: string) => m.replace("ovis-join:1:", "ovis-join:2:"),
      (m: string) => m.replace("ovis-join:1:", "ovis-invite:1:"), () => `ovis-invite:1:acct_1:${"A".repeat(42)}w`, (m: string) => `${m}=`,
    ]) {
      const run = await joining({ line: mutate });
      expect([run.code, run.out, run.local, run.calls]).toEqual([JOIN_EXIT.invite_invalid, NOT_ONE, [], []]);
      expectNoInvite(run);
    }

    for (const other of ["https://account.ovis.sh", "https://account.test:8443", "https://evil.example"]) {
      const run = await joining({ inviteService: other });
      expect([other, run.code, run.local, run.calls]).toEqual([other, JOIN_EXIT.invite_invalid, [], []]);
      expect(run.out).toBe("This invite is for another account service than the one this PC uses (https://account.test). Nothing was sent. Check OVIS_ACCOUNT_SERVICE_URL here. Without an invite, add this PC with ovis login (the Ovis apps no longer make invites).\n");
    }
    const listed = await joining({ inviteList: "0f484e9226ad290aaac6dea9244aced4e2b7b97297ecd8d52d437a57c33e5383" });
    expect([listed.code, listed.local, listed.calls]).toEqual([JOIN_EXIT.not_available, [], []]);
    expect(listed.out).toBe("This invite was made for your account's signed member list, which Ovis no longer uses, so this PC cannot join with it. Nothing was sent.\n");
  });
});

describe("ovis join: the account it joins", () => {
  it("confirms account at a terminal (supporting full-width YES) before touching service", async () => {
    for (const answer of ["y", "", "no", "yes please"]) {
      const run = await joining({ confirm: answer });
      expect([answer, run.code, run.calls, run.listed()]).toEqual([answer, JOIN_EXIT.not_confirmed, [], []]);
      expect(run.out).toContain(ASKED);
      expect(run.out.endsWith("This PC was not added, and the invite was not used.\n")).toBe(true);
      expect(run.local).toEqual(["GET /api/account/status", "POST /api/account/one-press"]);
      expectNoInvite(run);
    }
    const yes = await joining({ confirm: "ＹＥＳ", pressAfter: 1 });
    expect(yes.code).toBe(0);
    expect(yes.beforeQuestion).toEqual({ service: [], local: ["GET /api/account/status", "POST /api/account/one-press"] });
  });

  it("handles --account exact/prefix matching and mismatches without sending anything", async () => {
    const same = await joining({ args: ["--invite-file", "/invite", "--account", "acct_1"], pressAfter: 1 });
    expect(same.code).toBe(0);
    expect(same.out).not.toContain("Is this your account?");
    expect(same.out).toContain("Ovis account acct_1 is the one --account names.\n");

    const mismatchMsg = "The invite is for another Ovis account than the one --account names. Nothing was sent, and the invite was not used. ovis status --json on a PC already in your account shows its full id.";
    for (const other of ["acct_2", "acct_10", "acct"]) {
      const run = await joining({ args: ["--invite-file", "/invite", `--account=${other}`, "--json"] });
      expect([other, run.code, run.err, run.local, run.calls]).toEqual([other, JOIN_EXIT.account_mismatch, `${mismatchMsg}\n`, [], []]);
      expect(JSON.parse(run.out)).toEqual({ ok: false, error: "account_mismatch", message: mismatchMsg });
    }

    const long = "acct_0123456789abcdef";
    for (const given of [long, long.slice(0, 12), long.slice(0, 16)]) {
      expect((await joining({ inviteAccount: long, args: ["--invite-file", "/invite", "--account", given], terminal: false, isTty: false, pressAfter: 1 })).code).toBe(0);
    }
    for (const given of [long.slice(0, 11), `${long.slice(0, 12)}x`]) {
      const run = await joining({ inviteAccount: long, args: ["--invite-file", "/invite", "--account", given], terminal: false, isTty: false });
      expect([given, run.code]).toEqual([given, JOIN_EXIT.account_mismatch]);
      expect(run.out).not.toContain(long.slice(0, 6));
    }
  });

  it("requires terminal or --account, respects fleet preview, and checks existing account", async () => {
    for (const [terminal, isTty] of [[false, false], [true, false], [false, true]] as const) {
      const run = await joining({ terminal, isTty });
      expect([terminal, isTty, run.code, run.calls]).toEqual([terminal, isTty, JOIN_EXIT.not_confirmed, []]);
      expect(run.out).toContain("Not run in a terminal, so nobody here can confirm the account the invite is for. Run ovis join --account <the account's id>");
    }
    expect((await joining({ args: ["-"] })).code).toBe(JOIN_EXIT.not_confirmed);

    const json = await joining({ args: ["--invite-file", "/invite", "--json"] });
    expect([json.code, json.beforeQuestion, json.calls]).toEqual([JOIN_EXIT.not_confirmed, null, []]);
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, error: "not_confirmed" });
    expect(json.err).toContain("With --json nothing is asked: name the account with ovis join --account <the account's id>");

    const preview = { settings: { OVIS_PREVIEW: "fleet" } };
    const asked = await joining({ ...preview, args: ["--invite-file", "/invite", "--account", "acct_1"], pressAfter: 1 });
    expect(asked.code).toBe(0);
    expect(asked.out).toContain(ASKED);
    for (const extra of [{ terminal: false, isTty: false }, { args: ["--invite-file", "/invite", "--account", "acct_1", "--json"] }] as Setup[]) {
      const refused = await joining({ ...preview, args: ["--invite-file", "/invite", "--account", "acct_1"], ...extra });
      expect([refused.code, refused.calls]).toEqual([JOIN_EXIT.not_confirmed, []]);
      expect(refused.out + refused.err).toContain("Adding this PC needs a terminal");
    }

    const same = await joining({ inAccount: "acct_1" });
    expect([same.code, same.out, same.calls]).toEqual([0, "This PC is already in Ovis account acct_1. The invite was not used.\n", []]);
    const sameJson = await joining({ inAccount: "acct_1", ...PINNED_JSON });
    expect(JSON.parse(sameJson.out)).toEqual({ ok: true, account: "acct_1", added: false, online: null });
    const other = await joining({ inAccount: "acct_other0000" });
    expect([other.code, other.out, other.calls]).toEqual([JOIN_EXIT.other_account, "This PC is in another Ovis account (acct_other00). Run ovis logout to take it out of that one first, then run ovis join again. The invite was not used.\n", []]);
  });
});

describe("ovis join: adding this PC", () => {
  it("lists, waits for Add, binds, handles auto invites, and formats --json output", async () => {
    const plain = await joining({ pressAfter: 3 });
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("This PC is listed in Ovis account acct_1 as old-desktop. Open Ovis on your phone or another device signed in to that account and press Add for old-desktop (its card shows for 10 minutes).\nWaiting… (up to 10:00, Ctrl+C to stop)\n");
    expect(plain.out.endsWith(`Added. Open old-desktop from My PCs.\n${HINT}${CLOSING}`)).toBe(true);
    expect(plain.pressed).toEqual(["acct_1", "acct_1", "acct_1"]);
    expect(plain.listed().map((e) => e.listed_by_device)).toEqual([false]);
    expect(plain.calls.filter((c) => !c.endsWith("/challenge"))).toEqual(["POST /v1/pc-invites/redeem", "POST /v1/pc/admission", "POST /v1/pc/admission", "POST /v1/pc/admission"]);
    expect(plain.local).toContain("POST /api/relay/link/close");
    expect(plain.local.indexOf("POST /api/account/relay-account")).toBeLessThan(plain.local.lastIndexOf("POST /api/account/one-press"));
    expectNoInvite(plain);

    const auto = await joining({ auto: true, args: ["--invite-file", "/invite", "--account", "acct_1"], terminal: false, isTty: false });
    expect([auto.code, auto.pressed]).toEqual([0, ["acct_1"]]);
    expect(auto.out).toBe(`Ovis account acct_1 is the one --account names.\nThis PC is listed in Ovis account acct_1 as old-desktop, and the invite adds it with no Add to press.\nAdded. Open old-desktop from My PCs.\n${HINT}${CLOSING}`);
    expectNoInvite(auto);

    const json = await joining({ args: ["--json", "--invite-file", "/invite", "--account", "acct_1"], pressAfter: 1 });
    expect([json.code, json.out.split("\n").length]).toEqual([0, 2]);
    expect(JSON.parse(json.out)).toEqual({ ok: true, account: "acct_1", added: true, online: true });
    expect(json.err).toContain("Ovis account acct_1 is the one --account names.\n");
    expect(json.err).toContain("Added. Open old-desktop from My PCs.\n");
    expect(json.local).not.toContain("GET /api/relay/joins");
    expectNoInvite(json);
  });

  it("leaves the account's list on timeout or Ctrl+C, and resumes after a failed leave", async () => {
    const timedOut = await joining(PINNED_JSON);
    expect(timedOut.code).toBe(JOIN_EXIT.no_add);
    expect(timedOut.code).not.toBe(JOIN_EXIT.invite_invalid);
    expect(timedOut.err).toContain("Nobody pressed Add for old-desktop within 10 minutes of its listing. This PC was taken off your account's list; it is in no account. To try again, add this PC with ovis login (the Ovis apps no longer make invites).\n");
    expect(JSON.parse(timedOut.out)).toEqual({ ok: false, error: "no_add", message: "Not added while its card offered Add: nobody pressed it, or a device declined it.", listed: false });
    expect(timedOut.calls).toContain(`POST /v1/pcs/${timedOut.serverId}/leave`);
    expect(timedOut.listed()).toEqual([]);
    expectNoInvite(timedOut);

    const stopped = await joining({ stopAt: 2 });
    expect([stopped.code, stopped.listed()]).toEqual([JOIN_EXIT.stopped, []]);
    expect(stopped.out.endsWith("Stopped. This PC was taken off your account's list; it is in no account. To try again, add this PC with ovis login (the Ovis apps no longer make invites).\n")).toBe(true);
    expectNoInvite(stopped);

    const time = clock(), service = new FakeAccountService(time.now), stateDir = pool.make();
    let line = "";
    const first = await joining({ service, time, stateDir, stopAt: 2, line: (m) => { line = m; return m; }, serviceAnswer: (p) => p.endsWith("/leave") ? jsonError("unavailable", 503) : undefined });
    expect([first.code, first.listed().length]).toEqual([JOIN_EXIT.stopped, 1]);
    expect(first.out).toContain("could not be taken off your account's list just now: choose No on its card on a device of your account, or run ovis join again.");
    time.pass(60_000);
    const again = await joining({ service, time, stateDir, line: () => line, pressAfter: 1 });
    expect(again.code).toBe(0);
    expect(again.listed().map((e) => e.listed_by_device)).toEqual([false]);
    expectNoInvite(again);
  });
});

describe("ovis join: what the account service says", () => {
  const plainly = (setup: Setup = {}) => joining({ ...PINNED_JSON, ...setup });
  const UNCLEAR = "The account service did not say whether it took this PC. Try again in a moment. This PC was taken off that account's list again; the invite may be spent.";
  const answered = (code: string, status: number, headers?: Record<string, string>) => (path: string) =>
    path === "/v1/pc-invites/redeem" ? jsonError(code, status, `the service's own words ${code}`, headers) : undefined;

  it("handles spent, expired, retried, capped, and expired-card invites", async () => {
    const time = clock(), service = new FakeAccountService(time.now);
    let line = "";
    expect((await plainly({ service, time, pressAfter: 1, line: (m) => { line = m; return m; } })).code).toBe(0);
    const second = await plainly({ service, time, line: () => line });
    expect([second.code, second.listed()]).toEqual([JOIN_EXIT.invite_invalid, []]);
    expect(JSON.parse(second.out)).toEqual({ ok: false, error: "invite_invalid", message: "This invite does not work: it is mistyped, used or expired (an invite works once, for 15 minutes). Without an invite, add this PC with ovis login (the Ovis apps no longer make invites)." });
    expectNoInvite(second);

    const time2 = clock(), service2 = new FakeAccountService(time2.now);
    const fresh = await newInvite(TEST_SERVICE, "acct_1", null);
    expect((await service2.fetch(new Request(`${TEST_SERVICE}/v1/pc-invites`, { method: "POST", headers: { authorization: `Bearer ${service2.issueToken("acct_1")}` }, body: JSON.stringify({ invite_key: fresh.key }) }))).status).toBe(200);
    time2.pass(15 * 60_000);
    const expired = await plainly({ service: service2, time: time2, line: () => fresh.line });
    expect([expired.code, expired.listed(), expired.local.at(-1)]).toEqual([JOIN_EXIT.invite_invalid, [], "POST /api/relay/link/close"]);

    let tries = 0;
    const retried = await plainly({ pressAfter: 1, serviceAnswer: (p) => p !== "/v1/pc-invites/redeem" || ++tries > 2 ? undefined : jsonError(tries === 1 ? "proof_invalid" : "try_again", tries === 1 ? 401 : 409) });
    expect(retried.code).toBe(0);
    const tried = retried.bodies.filter((_, i) => retried.calls[i] === "POST /v1/pc-invites/redeem").map((b) => JSON.parse(b) as { challenge_id: string; invite_signature: string });
    expect([tried.length, new Set(tried.map((b) => b.challenge_id)).size, new Set(tried.map((b) => b.invite_signature)).size]).toEqual([3, 3, 3]);

    const capped = await plainly({ auto: true, afterMade: async (svc) => {
      for (let i = 0; i < 3; i++) {
        const pc = loadRelayIdentity(pool.make("ovis-join-other-"));
        const owner = svc.issueToken("acct_1");
        await svc.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${pc.server_id}`, { method: "PUT", headers: { authorization: `Bearer ${owner}` }, body: JSON.stringify({ label: "pc", public_key: bytesToHex(importPublicKey(pc.public_key)), relay: TEST_RELAY }) }));
        expect((await svc.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${pc.server_id}/admit`, { method: "POST", headers: { authorization: `Bearer ${owner}` }, body: "{}" }))).status).toBe(200);
      }
    } });
    expect(capped.code).toBe(JOIN_EXIT.pc_add_cap);
    expect((JSON.parse(capped.out) as { retry_after: number }).retry_after).toBeGreaterThan(0);

    const time3 = clock(), service3 = new FakeAccountService(time3.now), stateDir3 = pool.make();
    let line3 = "";
    await joining({ service: service3, time: time3, stateDir: stateDir3, args: ["--invite-file", "/invite", "--account", "acct_1"], terminal: false, isTty: false, stopAt: 1, line: (m) => { line3 = m; return m; }, serviceAnswer: (p) => p.endsWith("/leave") ? Response.json({}, { status: 503 }) : undefined });
    time3.pass(11 * 60_000);
    const cardOut = await plainly({ service: service3, time: time3, stateDir: stateDir3, line: () => line3 });
    expect([cardOut.code, cardOut.pressed, cardOut.listed()]).toEqual([JOIN_EXIT.no_add, [], []]);
    expect(JSON.parse(cardOut.out)).toEqual({ ok: false, error: "no_add", listed: false, message: "The card that offers Add for this PC ran out 10 minutes after the invite was first used. Without an invite, add this PC with ovis login (the Ovis apps no longer make invites). This PC was taken off that account's list again; the invite may be spent." });
  });

  it("maps each refusal to its own exit code and message, never leaking the service's words", async () => {
    for (const [setup, error, said] of [
      [{ serviceAnswer: answered("rate_limited", 429, { "retry-after": "60" }) }, "rate_limited", "The account service asks this PC to wait: try again in 60 seconds."],
      [{ serviceAnswer: answered("pc_add_cap", 429, { "retry-after": "18000" }) }, "pc_add_cap", "Your Ovis account has added as many PCs as it may for now: try again in 5 hours. The invite was not used."],
      [{ serviceAnswer: answered("directory_full", 409) }, "directory_full", "Your account holds as many PCs as it can. Remove one in the Ovis app, then run ovis join again while the invite works (15 minutes), or add this PC with ovis login."],
      [{ serviceAnswer: answered("not_found", 404) }, "not_available", "The account service takes no PC invites for this account. Add this PC with ovis add instead."],
      [{ serviceAnswer: answered("internal", 500) }, "service_unreachable", UNCLEAR],
      [{ serviceAnswer: (p: string) => { if (p === "/v1/pc-invites/redeem") throw new TypeError("fetch failed"); return undefined; } }, "service_unreachable", UNCLEAR],
      [{ serviceAnswer: (p: string) => p === "/v1/pc-invites/redeem" ? new Response("<html>", { status: 200 }) : undefined }, "service_unreachable", UNCLEAR],
      [{ serviceAnswer: answered("list_endpoint", 409) }, "not_added", "The account service did not take this PC (list_endpoint). This PC was not added."],
      [{ blocked: "serve_only" }, "relay_unavailable", "The Ovis relay cannot run here (serve_only). Nothing was sent."],
      [{ running: false }, "not_running", "Ovis is not running on this PC. Start it (ovis start, or open the app), then run this again."],
    ] as const) {
      const run = await plainly(setup as Setup);
      const obj = JSON.parse(run.out) as { ok: boolean; error: string; message: string; retry_after?: number };
      expect([error, run.code, obj.ok, obj.error, obj.message]).toEqual([error, JOIN_EXIT[error], false, error, said]);
      expect(run.err.endsWith(`${said}\n`)).toBe(true);
      expect(run.err).not.toContain("the service's own words");
      if (said === UNCLEAR) expect([error, run.calls.filter((c) => c === "POST /v1/pc-invites/redeem").length, run.calls.at(-1)]).toEqual([error, 3, `POST /v1/pcs/${run.serverId}/leave`]);
      if (error === "rate_limited") expect(obj.retry_after).toBe(60);
      if (error === "pc_add_cap") expect(obj.retry_after).toBe(18000);
      expect(run.listed()).toEqual([]);
      expectNoInvite(run);
    }
  });
});

describe("ovis join: what a run that does not finish leaves", () => {
  const redeems = (run: Run) => run.calls.filter((c) => c === "POST /v1/pc-invites/redeem").length;
  const leaves = (run: Run) => run.calls.filter((c) => c.endsWith("/leave")).length;

  it("handles lost redeem answers, 504s, Ctrl+C during redeem, wrong account listing, and auto admission retries", async () => {
    let lost = false;
    const recovered = await joining({ ...PINNED_JSON, pressAfter: 1, serviceAnswer: async (p, _r, _s, fwd) => {
      if (p !== "/v1/pc-invites/redeem" || lost) return undefined;
      lost = true;
      expect((await fwd()).status).toBe(200);
      throw new TypeError("connection reset");
    } });
    expect([recovered.code, redeems(recovered), leaves(recovered)]).toEqual([0, 2, 0]);
    expect(recovered.listed().map((e) => e.listed_by_device)).toEqual([false]);

    const timedOut = await joining({ ...PINNED_JSON, serviceAnswer: async (p, _r, _s, fwd) => p === "/v1/pc-invites/redeem" ? (await fwd(), new Response("upstream timed out", { status: 504 })) : undefined });
    expect([timedOut.code, redeems(timedOut), leaves(timedOut), timedOut.listed()]).toEqual([JOIN_EXIT.service_unreachable, 3, 1, []]);
    expect(JSON.parse(timedOut.out)).toMatchObject({ ok: false, error: "service_unreachable", listed: false });

    const aborted = await joining({ ...PINNED_JSON, serviceAnswer: async (p, _r, stop, fwd) => {
      if (p !== "/v1/pc-invites/redeem") return undefined;
      await fwd(); stop(); throw new DOMException("aborted", "AbortError");
    } });
    expect([aborted.code, leaves(aborted), aborted.listed()]).toEqual([JOIN_EXIT.stopped, 1, []]);
    expect(JSON.parse(aborted.out)).toMatchObject({ ok: false, error: "stopped", listed: false });

    const wrongAcct = await joining({ ...PINNED_JSON, serviceAnswer: (p) => p === "/v1/pc-invites/redeem" ? Response.json({ account: "acct_2", listing_id: "0".repeat(32), auto: false, card_until: null, admission_until: null }) : undefined });
    expect([wrongAcct.code, wrongAcct.pressed]).toEqual([JOIN_EXIT.not_added, []]);
    expect(JSON.parse(wrongAcct.out)).toMatchObject({ ok: false, error: "not_added", listed: false });
    expect((JSON.parse(wrongAcct.bodies[wrongAcct.calls.findIndex((c) => c.endsWith("/leave"))]!) as { account: string }).account).toBe("acct_2");

    let asks = 0;
    const lateAuto = await joining({ ...PINNED_JSON, auto: true, serviceAnswer: (p) => p === "/v1/pc/admission" && ++asks <= 2 ? jsonError("no_admission", 404, "none") : undefined });
    expect([lateAuto.code, lateAuto.pressed.length]).toEqual([0, 3]);
    const neverAuto = await joining({ ...PINNED_JSON, auto: true, serviceAnswer: (p) => p === "/v1/pc/admission" ? jsonError("no_admission", 404, "none") : undefined });
    expect([neverAuto.code, neverAuto.pressed.length, neverAuto.listed()]).toEqual([JOIN_EXIT.not_added, 3, []]);
    expect(JSON.parse(neverAuto.out)).toMatchObject({ ok: false, error: "not_added", listed: false });
  });

  it("restores relay/account state on failure, respects remaining card window, and handles late Add or malformed local replies", async () => {
    for (const namedBefore of [undefined, "acct_9"]) {
      const run = await joining({ ...PINNED_JSON, relayOff: true, ...namedBefore === undefined ? {} : { namedBefore } });
      expect([run.code, run.state.namings.at(-1), run.state.named, run.state.relayOn, run.state.stops]).toEqual([JOIN_EXIT.no_add, namedBefore ?? null, namedBefore ?? null, false, 1]);
      expect(run.local.at(-1)).not.toBe("POST /api/relay/link");
      expect(run.local).toContain("POST /api/relay/link/close");
    }
    const added = await joining({ ...PINNED_JSON, relayOff: true, pressAfter: 1 });
    expect([added.code, added.state.relayOn, added.state.stops, added.state.named]).toEqual([0, true, 0, "acct_1"]);
    const on = await joining(PINNED_JSON);
    expect([on.state.relayOn, on.state.stops]).toEqual([true, 0]);

    const lastSec = await joining({ ...PINNED_JSON, pressAfter: 102 });
    expect([lastSec.code, leaves(lastSec), lastSec.pressed.length]).toEqual([0, 0, 102]);

    const time = clock(), service = new FakeAccountService(time.now), stateDir = pool.make();
    let line = "";
    await joining({ ...PINNED_JSON, service, time, stateDir, stopAt: 1, line: (m) => { line = m; return m; }, serviceAnswer: (p) => p.endsWith("/leave") ? Response.json({}, { status: 503 }) : undefined });
    time.pass(4 * 60_000);
    const again = await joining({ ...PINNED_JSON, service, time, stateDir, line: () => line });
    const [, minutes] = /Waiting… \(up to (\d+):\d\d, Ctrl\+C to stop\)/.exec(again.err) ?? [];
    expect([Number(minutes), again.code], again.err).toEqual([6, JOIN_EXIT.no_add]);

    for (const localAnswer of [
      (p: string) => p === "/api/relay/link" ? new Response("not json", { status: 200 }) : undefined,
      (p: string) => p === "/api/relay/link" ? Response.json({ url: 42 }) : undefined,
    ]) {
      const run = await joining({ ...PINNED_JSON, localAnswer });
      expect([run.code, run.out.split("\n").length, run.calls], run.err).toEqual([JOIN_EXIT.internal, 2, []]);
      expect(JSON.parse(run.out)).toMatchObject({ ok: false, error: "internal" });
    }
  });
});

describe("ovis join: the invite file", () => {
  it("reads regular files up to cap+1, rejects FIFO/dir/device, and resolves relative --invite-file", () => {
    const dir = pool.make("ovis-join-file-");
    const file = joinPath(dir, "invite");
    writeFileSync(file, "ovis-join:1:x\n");
    expect(readInviteFile(file)).toBe("ovis-join:1:x\n");
    writeFileSync(file, "x".repeat(10_000));
    expect(readInviteFile(file)).toHaveLength(4097);
    const fifo = joinPath(dir, "fifo");
    if (process.platform !== "win32" && spawnSync("mkfifo", [fifo]).status === 0) {
      const started = Date.now();
      expect(() => readInviteFile(fifo)).toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
    }
    expect(() => readInviteFile(dir)).toThrow();
    if (process.platform !== "win32") expect(() => readInviteFile("/dev/zero")).toThrow();

    expect(absoluteInviteFile(["--invite-file", "inv.txt", "--account", "a"], "/home/me")).toEqual(["--invite-file", "/home/me/inv.txt", "--account", "a"]);
    expect(absoluteInviteFile(["--invite-file=sub/inv", "--json"], "/w")).toEqual(["--invite-file=/w/sub/inv", "--json"]);
    expect(absoluteInviteFile(["--invite-file", "/abs/inv", "-"], "/w")).toEqual(["--invite-file", "/abs/inv", "-"]);
  });
});
