import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { FakeAccountService } from "../shared/account-service-fake.ts";
import { accountOsOfPlatform } from "../shared/account-asker.ts";
import { generateKeyPair, importPublicKey } from "../shared/relay-e2ee.ts";
import { deriveServerId } from "../shared/relay-server-proof.ts";
import { DEFAULT_ACCOUNT_SERVICE } from "../shared/web-policy.ts";
import { loadRelayIdentity } from "../server/relay/identity.ts";
import { mergeEnvLayers } from "../server/legacy-env.ts";
import { approveJoins, approveWaiting, link, linkSettings, type JoinOutcome, type OwnJoin, type WaitingDevice } from "./plugin-link.ts";
import { COMMAND_ALIASES } from "./plugin-runtime.ts";
import {
  answers, APP_HEALTH, approveDeviceFromText, createKeyboard, createScratchPool, encodeTestOffer, expectQrCode,
  installTestRelease, jsonError, localPcFetch, readAll, readUntil, ROOT, silentLines, spawnText, TEST_ORIGIN,
  TEST_RELAY, TEST_SERVICE, withServer, writeFile, type Keyboard,
} from "./plugin.test-helpers.ts";

const CLOSING = "The sign-in was only for this and ends with it; nothing of it is kept on this PC.\nCheck: ovis status      Undo: ovis logout\n";
const FIRST_JOIN_HINT = "If your phone asks for six digits when you open old-desktop, run ovis approve on this PC and type them.\n";
const ADDED_HERE = "Added. Open old-desktop from My PCs on your phone. If the phone shows six digits, type them here (Enter to finish without): ";
const FINISHED = `${ADDED_HERE}Finished without letting a device in. ${FIRST_JOIN_HINT}${CLOSING}`;

const pool = createScratchPool("ovis-link-");
afterEach(() => pool.cleanup());

const identity = () => loadRelayIdentity(pool.make());
const localPc = (route: Parameters<typeof localPcFetch>[1]) => localPcFetch(TEST_ORIGIN, route);
const acctStatus = (extra: Record<string, unknown> = {}) => Response.json({ account: null, enrolling: false, unlinked: [], removals: [], adds: [], blocked: [], ...extra });

function clock() {
  let now = Date.parse("2026-11-06T12:00:00Z");
  const waits: number[] = [];
  const due: (() => void)[] = [];
  return {
    now: () => now, waits,
    pass: (ms: number) => { now += ms; },
    after: (act: () => void) => { due.push(act); },
    wait: async (ms: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      waits.push(ms);
      await new Promise((resolve) => setTimeout(resolve, 0));
      now += ms;
      const acts = due.splice(0);
      for (const act of acts) act();
      if (acts.length > 0) await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    },
  };
}
type Clock = ReturnType<typeof clock>;

const promptsOf = (out: string[]) => out.filter((s) => s.includes("Enter to decline"));
const promptHeads = (out: string[]) => promptsOf(out).map((s) => s.slice(0, 8));
const nothingOf = (out: string[]) => out.filter((s) => s.includes("That line answered nothing"));

describe("ovis link: non-loopback and --code", () => {
  it("refuses non-loopback origins before asking anything", async () => {
    const pc = localPc(() => Response.json({}));
    const out: string[] = [];
    for (const origin of ["http://192.168.0.10:7317", "http://100.64.0.2:7317", "https://pc.example.ts.net"]) {
      expect(await link(["--code"], { origin, headers: {}, fetch: pc.fetch, out: (t) => out.push(t), signal: new AbortController().signal, lines: answers(), accountService: TEST_SERVICE })).toBe(1);
    }
    expect(pc.calls).toEqual([]);
    expect(out.join("")).toContain("not on a loopback address");
  });

  async function runCode(route: (req: Request, path: string, ctx: { pc: ReturnType<typeof identity>; time: Clock; stop: AbortController }) => Response | Promise<Response | undefined> | undefined, headers: Record<string, string> = {}) {
    const pc = identity(), time = clock(), stop = new AbortController(), out: string[] = [];
    const local = localPc((req, p) => route(req, p, { pc, time, stop }));
    const code = await link(["--code"], { origin: TEST_ORIGIN, headers, fetch: local.fetch, out: (t) => out.push(t), signal: stop.signal, now: time.now, wait: time.wait, lines: answers(), accountService: TEST_SERVICE });
    return { code, text: out.join(""), calls: local.calls, pc, time };
  }

  it("shows typed code, PC ID, QR, renews after 600s, cancels last code, and handles relay start & code failures", async () => {
    const codes = ["ABCD-EFGH-JK", "MNPQ-RSTV-WX"], cancels: unknown[] = [];
    let minted = 0, offers = 0;
    const r = await runCode(async (req, p, { pc, time, stop }) => {
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/relay/code") return Response.json({ code: codes[minted++]!, expires_at: new Date(time.now() + 600_000).toISOString(), server_id: pc.server_id, ...minted === 2 ? { app: "https://app.example.test" } : {} });
      if (p === "/api/relay/offer") { expect(offers).toBe(minted - 1); if (++offers === 2) stop.abort(); return Response.json({ url: encodeTestOffer(pc, { code: String(100000 + offers) }), expires_at: new Date(time.now() + 600_000).toISOString() }); }
      if (p === "/api/devices/pair/cancel") { cancels.push(await req.json()); return Response.json({ ok: true }); }
      return undefined;
    }, { authorization: "Bearer t0k3n" });
    expect([r.code, r.time.waits, cancels]).toEqual([0, [600_000], [{ code: "100002" }]]);
    for (const s of ["ABCD-EFGH-JK", "MNPQ-RSTV-WX", "On the other device, open app.ovis.sh, choose Pair with a code", "On the other device, open app.example.test, choose Pair with a code", r.pc.server_id.match(/.{4}/g)!.join(" ")]) expect(r.text).toContain(s);
    expectQrCode(r.text);
    for (const call of r.calls.filter((e) => e.method === "POST")) {
      expect([call.headers.get("x-herdr-update"), call.headers.get("origin"), call.headers.get("authorization")]).toEqual(["1", TEST_ORIGIN, "Bearer t0k3n"]);
    }

    // cancel on bad offer & on renewal offer 500
    const badCancels: unknown[] = [];
    expect((await runCode(async (req, p, { pc }) => {
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/relay/code") return Response.json({ code: "ABCD-EFGH-JK", expires_at: new Date(Date.now() + 600_000).toISOString(), server_id: pc.server_id, pairing: { id: "p1" } });
      if (p === "/api/relay/offer") return Response.json({ url: "https://app.ovis.sh/s/x/#offer=garbage" });
      if (p === "/api/devices/pair/cancel") { badCancels.push(await req.json()); return Response.json({ ok: true }); }
      return undefined;
    })).code).toBe(1);
    expect(badCancels).toEqual([{ id: "p1" }]);

    const renCancels: unknown[] = [];
    let renOffers = 0;
    expect((await runCode(async (req, p, { pc, time }) => {
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/relay/code") return Response.json({ code: "ABCD-EFGH-JK", expires_at: new Date(time.now() + 600_000).toISOString(), server_id: pc.server_id, pairing: { id: `p${renOffers + 1}` } });
      if (p === "/api/relay/offer") return ++renOffers === 2 ? jsonError("internal_error", 500, "internal error (x)") : Response.json({ url: encodeTestOffer(pc, { code: "111111" }), expires_at: new Date(time.now() + 600_000).toISOString(), pairing: { id: req.headers.get("x-ovis-pairing") } });
      if (p === "/api/devices/pair/cancel") { renCancels.push(await req.json()); return Response.json({ ok: true }); }
      return undefined;
    })).code).toBe(1);
    expect(renCancels).toEqual([{ id: "p2" }]);

    // turns relay on when off
    let phase = "off";
    const started = await runCode((req, p, { pc, stop }) => {
      if (p === "/api/relay" && req.method === "GET") { const cur = phase; if (phase === "connecting") phase = "online"; return Response.json({ phase: cur, blocked: null }); }
      if (p === "/api/relay/start") { phase = "connecting"; return Response.json({ phase, blocked: null }); }
      if (p === "/api/relay/code") return Response.json({ code: "ABCD-EFGH-JK", expires_at: new Date(Date.now() + 600_000).toISOString(), server_id: pc.server_id });
      if (p === "/api/relay/offer") { stop.abort(); return Response.json({ url: encodeTestOffer(pc, { code: "123456" }), expires_at: new Date(Date.now() + 600_000).toISOString() }); }
      if (p === "/api/relay/code/cancel") return Response.json({ ok: true });
      return undefined;
    });
    expect([started.code, started.calls.map((c) => `${c.method} ${c.path}`).slice(0, 5), started.text.includes("ABCD-EFGH-JK")]).toEqual([0, ["GET /api/relay", "POST /api/relay/start", "GET /api/relay", "GET /api/relay", "POST /api/relay/code"], true]);

    // shows QR when /api/relay/code 500s
    let qrCancel = 0;
    const qrOnly = await runCode((req, p, { pc, stop }) => {
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/relay/code") return jsonError("internal_error", 500, "internal error (x)");
      if (p === "/api/relay/offer") { stop.abort(); return Response.json({ url: encodeTestOffer(pc, { code: "123456" }), expires_at: new Date(Date.now() + 600_000).toISOString() }); }
      if (p === "/api/devices/pair/cancel") { qrCancel++; return Response.json({ ok: true }); }
      return undefined;
    });
    expect([qrOnly.code, qrCancel, qrOnly.text.includes("No code to type this time (internal error (x))."), qrOnly.text.includes("/api/relay/code"), qrOnly.text.includes(qrOnly.pc.server_id.match(/.{4}/g)!.join(" "))]).toEqual([0, 1, true, false, true]);
    expectQrCode(qrOnly.text);

    // machine_profile & relay_offline refusals
    for (const refusing of ["/api/relay/code", "/api/relay/offer"]) {
      const m = await runCode((req, p, { pc }) => {
        if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
        if (p === refusing) return jsonError("machine_profile", 409, "A machine takes devices through its account.");
        if (p === "/api/relay/code") return jsonError("code_unavailable", 409, "no typed code");
        if (p === "/api/relay/offer") return Response.json({ url: encodeTestOffer(pc, { code: "123456" }), expires_at: new Date(Date.now() + 600_000).toISOString() });
        if (p === "/api/devices/pair/cancel") return Response.json({ ok: true });
        return undefined;
      });
      expect([refusing, m.code, m.text, m.calls.filter((c) => c.method === "POST").map((c) => c.path)]).toEqual([refusing, 1, "This PC runs the machine profile, which takes devices through its Ovis account, not with a code. Run ovis add to add this machine to your Ovis account; every device of that account can then use it.\n", refusing === "/api/relay/code" ? ["/api/relay/code"] : ["/api/relay/code", "/api/relay/offer"]]);
    }
    for (const refusal of [{ code: "machine_profile", message: "A machine takes devices through its account." }, { code: "relay_offline", message: "The relay is not reachable." }]) {
      const r2 = await runCode((req, p) => {
        if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
        if (p === "/api/relay/code" || p === "/api/relay/offer") return jsonError(refusal.code, 409, refusal.message);
        if (p === "/api/devices/pair/cancel" || p === "/api/relay/code/cancel") return Response.json({ ok: true });
        return undefined;
      });
      expect([refusal.code, r2.code, r2.text.includes("Stopped"), r2.calls.filter((c) => c.method === "POST").map((c) => c.path)]).toEqual([refusal.code, 1, false, refusal.code === "machine_profile" ? ["/api/relay/code"] : ["/api/relay/code", "/api/relay/offer"]]);
    }
  });
});

describe("ovis link: --approve, sign-in pages, and waiting", () => {
  async function linkToAccount(opts: { args?: string[]; prepare?: (s: FakeAccountService) => void; approve: (s: FakeAccountService, code: string) => void; enforcing?: boolean; service?: string; openBrowser?: (url: string) => boolean }) {
    const pc = identity(), time = clock(), service = new FakeAccountService(time.now);
    opts.prepare?.(service);
    let account: string | null = null, linkAsked = 0, named: string | null = null;
    const decisions: unknown[] = [];
    const local = localPc(async (req, p) => {
      if (p === "/api/account/status") return acctStatus({ account });
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: opts.enforcing && named === null ? "error" : "online", blocked: null });
      if (p === "/api/account/relay-account") { named = (await req.json() as { account: string }).account; return new Response(null, { status: 204 }); }
      if (p === "/api/relay/link") { expect(req.headers.get("x-ovis-local-only")).toBe("1"); linkAsked++; return Response.json({ url: encodeTestOffer(pc, { name: "old-desktop" }) }); }
      if (p === "/api/relay/pairings") return Response.json({ pairings: linkAsked > 0 && decisions.length === 0 ? [{ id: "p1", label: "Hako's iPhone", digits: "123456", intent: "account", expires_at: new Date(time.now() + 60_000).toISOString() }] : [] });
      if (p === "/api/relay/pairing") { decisions.push(await req.json()); account = "acct_1"; return Response.json({ ok: true }); }
      return undefined;
    });
    const out: string[] = [], keys = createKeyboard();
    const code = await link([...opts.args ?? [], "--approve"], {
      origin: TEST_ORIGIN, headers: {}, fetch: local.fetch, now: time.now, wait: time.wait, signal: new AbortController().signal,
      accountService: opts.service ?? TEST_SERVICE, serviceFetch: (i, init) => service.fetch(new Request(i, init)), lines: keys.lines, terminal: true, discard: keys.discard,
      ...opts.openBrowser === undefined ? {} : { openBrowser: opts.openBrowser },
      out: (text) => {
        out.push(text);
        const shown = /code:? ([A-Z0-9-]{4,16})\b/.exec(text);
        if (shown) opts.approve(service, shown[1]!);
        if (text.includes("Enter to decline")) time.after(() => keys.type("456"));
      },
    });
    return { code, text: out.join(""), service, pc, decisions, named, calls: local.calls };
  }

  async function waiting(
    status: (polls: number, elapsed: number) => { account: string | null; enrolling?: boolean },
    down: (elapsed: number) => boolean = () => false,
    latency: number | ((polls: number, elapsed: number) => number) = 0,
    extra: { service?: FakeAccountService; pc?: ReturnType<typeof identity>; time?: Clock; onPoll?: (polls: number, svc: FakeAccountService) => void; serviceWrap?: (req: Request, pass: () => Promise<Response>) => Promise<Response> } = {},
  ) {
    const pc = extra.pc ?? identity(), time = extra.time ?? clock(), service = extra.service ?? new FakeAccountService(time.now);
    let began: number | null = null, polls = 0;
    const elapsed = () => began === null ? -1 : time.now() - began;
    const writes: string[] = [], linkAt: number[] = [], putAt: number[] = [], named: string[] = [];
    const local = localPc(async (req, p) => {
      if (down(elapsed())) throw new TypeError("connection refused");
      if (p === "/api/account/status") return acctStatus(status(polls, elapsed()));
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/account/relay-account") { named.push((await req.json() as { account: string }).account); return new Response(null, { status: 204 }); }
      if (p === "/api/relay/link") { began ??= time.now(); linkAt.push(elapsed()); return Response.json({ url: encodeTestOffer(pc, { name: "old-desktop" }) }); }
      if (p === "/api/relay/pairings") { polls++; extra.onPoll?.(polls, service); time.pass(typeof latency === "number" ? latency : latency(polls, elapsed())); return Response.json({ pairings: [] }); }
      return undefined;
    });
    const out: string[] = [];
    const code = await link(["--approve"], {
      origin: TEST_ORIGIN, headers: {}, fetch: local.fetch, now: time.now, wait: time.wait, signal: new AbortController().signal, lines: silentLines(), terminal: true, accountService: TEST_SERVICE,
      serviceFetch: (i, init) => {
        const req = new Request(i, init);
        if (req.method === "PUT" || req.method === "DELETE") writes.push(`${req.method} ${new URL(req.url).pathname} at poll ${polls}`);
        if (req.method === "PUT") putAt.push(elapsed());
        return extra.serviceWrap ? extra.serviceWrap(req, () => service.fetch(req)) : service.fetch(req);
      },
      out: (text) => { out.push(text); approveDeviceFromText(service, text, "acct_1"); },
    });
    return { code, out, text: out.join(""), calls: local.calls, writes, time, pc, polls: () => polls, linkAt, putAt, named, service };
  }

  it("signs in via device/link/provider pages, enforces relay pass, and checks pre-existing account states", async () => {
    const base = await linkToAccount({ approve: (s, c) => s.approveDevice(c, "acct_1") });
    expect([base.code, base.decisions, base.calls.filter((c) => ["/api/relay/offer", "/api/relay/code", "/api/relay/link/close", "/api/devices"].includes(c.path))]).toEqual([0, [{ id: "p1", decision: "approve" }], []]);
    expect(base.text).not.toContain("Scan this QR code");
    for (const s of ["https://github.com/login/device", "Hako's iPhone wants to join your account", "123 456", "This PC is in your account (acct_1): every device of your account can use it."]) expect(base.text).toContain(s);
    expect(base.service.pcs("acct_1").map((e) => [e.server_id, e.label])).toEqual([[base.pc.server_id, "old-desktop"]]);

    const enf = await linkToAccount({ enforcing: true, approve: (s, c) => s.approveDevice(c, "acct_1") });
    expect([enf.code, enf.named, enf.decisions, enf.text.includes("This PC is in your account")]).toEqual([0, "acct_1", [{ id: "p1", decision: "approve" }], true]);

    const linkPg = await linkToAccount({ prepare: (s) => s.offerLinkPage(["github", "google"]), approve: (s, c) => s.approveOnLinkPage(c, "acct_1", "google") });
    expect([linkPg.code, linkPg.text.includes(`${TEST_SERVICE}/link`), linkPg.text.includes("github.com/login/device"), linkPg.service.pcs("acct_1").length]).toEqual([0, true, false, 1]);
    expectQrCode(linkPg.text);

    const opened: string[] = [];
    const desk = await linkToAccount({ prepare: (s) => s.offerLinkPage(["github", "google"]), approve: (s, c) => s.approveOnLinkPage(c, "acct_1", "google"), openBrowser: (u) => { opened.push(u); return true; } });
    expect([desk.code, opened.length, desk.text.includes(`  ${opened[0]}`), desk.text.includes("Or scan this")]).toEqual([0, 1, true, false]);
    expect(`${new URL(opened[0]!).origin}${new URL(opened[0]!).pathname}`).toBe(`${TEST_SERVICE}/link`);

    const headless = await linkToAccount({ prepare: (s) => s.offerLinkPage(["github", "google"]), approve: (s, c) => s.approveOnLinkPage(c, "acct_1", "google"), openBrowser: () => false });
    expect([headless.code, headless.text.includes(`1. On any device, open: ${TEST_SERVICE}/link`)]).toEqual([0, true]);
    expectQrCode(headless.text);

    for (const [service, named] of [[TEST_SERVICE, false], [DEFAULT_ACCOUNT_SERVICE, true]] as const) {
      const r = await linkToAccount({ service, prepare: (f) => f.offerLinkPage(["github", "google"]), approve: (f, c) => f.approveOnLinkPage(c, "acct_1", "google") });
      expect([r.code, r.text.includes(`${service}/link`), r.text.includes("GitHub"), r.text.includes("Google")]).toEqual([0, true, named, named]);
    }

    const r429 = await linkToAccount({
      prepare: (s) => {
        s.offerLinkPage(["github", "google"]);
        const orig = s.fetch;
        Object.defineProperty(s, "fetch", { value: async (i: Request | string | URL, init?: RequestInit) => { const req = i instanceof Request ? i : new Request(i, init); return new URL(req.url).pathname === "/v1/signin/ovis/device" ? jsonError("rate_limited", 429, "") : orig(req); } });
      },
      approve: (s, c) => s.approveDevice(c, "acct_1"),
    });
    expect([r429.code, r429.text.includes("https://github.com/login/device")]).toEqual([0, true]);

    const goog = await linkToAccount({ args: ["--google"], prepare: (s) => s.offerLinkPage(["github", "google"]), approve: (s, c) => s.approveDevice(c, "acct_1") });
    expect([goog.code, goog.text.includes("https://www.google.com/device")]).toEqual([0, true]);
    const noLink = await linkToAccount({ prepare: (s) => s.offerSignIns(["google"], ["google"]), approve: (s, c) => s.approveDevice(c, "acct_1") });
    expect([noLink.code, noLink.text.includes("https://www.google.com/device")]).toEqual([0, true]);

    // already in account, --account matching/mismatch, accountService: null, and 404 old Ovis
    const account = "acct_0123456789abcdef";
    const localA = localPc((_r, p) => p === "/api/account/status" ? acctStatus({ account }) : undefined);
    const runA = async (args: string[]) => { const out: string[] = []; const code = await link(args, { origin: TEST_ORIGIN, headers: {}, fetch: localA.fetch, out: (t) => out.push(t), signal: new AbortController().signal, lines: answers(), accountService: TEST_SERVICE, terminal: false, isTty: false }); return { code, text: out.join("") }; };
    for (const other of ["acct_2", "acct_0123456789abcdeX", "acct_0123456789ab_"]) expect(await runA(["--account", other])).toEqual({ code: 1, text: "This PC is in another Ovis account (acct_0123456). Run ovis logout to take it out of that one first, then run ovis add again.\n" });
    for (const same of [account, account.slice(0, 12)]) expect(await runA(["--account", same])).toEqual({ code: 0, text: "This PC is already in an Ovis account (acct_0123456).\n" });
    expect(localA.calls.every((c) => c.path === "/api/account/status")).toBe(true);

    let acctB: string | null = "acct_1";
    const localB = localPc((_r, p) => p === "/api/account/status" ? acctStatus({ account: acctB }) : undefined);
    const outB: string[] = [];
    const baseB = { origin: TEST_ORIGIN, headers: {}, fetch: localB.fetch, out: (t: string) => outB.push(t), signal: new AbortController().signal, lines: answers() };
    expect([await link([], { ...baseB, accountService: TEST_SERVICE }), outB.join("")]).toEqual([0, "This PC is already in an Ovis account (acct_1).\n"]);
    outB.length = 0; acctB = null;
    expect([await link([], { ...baseB, accountService: null }), outB.join("").includes("--code")]).toEqual([1, true]);

    const oldLocal = localPc((_r, p) => p === "/api/account/status" ? jsonError("not_found", 404, "unknown endpoint /api/account/status") : undefined);
    const outOld: string[] = [];
    expect([await link([], { origin: TEST_ORIGIN, headers: {}, fetch: oldLocal.fetch, out: (t) => outOld.push(t), signal: new AbortController().signal, lines: answers(), accountService: TEST_SERVICE }), outOld.join("").includes("Settings → Updates")]).toEqual([1, true]);
  });

  it("handles 30s window renewal, 30m cap, second run ownership, server restarts, enrolling, and listing failures", async () => {
    const r30 = await waiting((polls) => ({ account: polls >= 40 ? "acct_1" : null }));
    expect(r30.code).toBe(0);
    expect(r30.calls.filter((c) => c.path === "/api/relay/link" || c.path === "/api/relay/pairings").map((c) => c.path === "/api/relay/link" ? "link" : "poll").join(" "))
      .toBe(["link", ...Array(16).fill("poll"), "link", ...Array(15).fill("poll"), "link", ...Array(9).fill("poll")].join(" "));
    for (const call of r30.calls.filter((e) => e.path === "/api/relay/link")) expect([call.method, call.headers.get("x-ovis-local-only"), call.body]).toEqual(["POST", "1", "{}"]);
    expect(r30.writes).toEqual([`PUT /v1/pcs/${r30.pc.server_id} at poll 0`]);

    // 30m stop & window/listing cutoff + second run after stop
    const sharedPc = identity(), sharedTime = clock(), sharedSvc = new FakeAccountService(sharedTime.now);
    const stop30 = await waiting(() => ({ account: null }), () => false, 0, { pc: sharedPc, time: sharedTime, service: sharedSvc });
    expect([stop30.code, stop30.out.at(-1), stop30.time.waits.filter((m) => m === 2_000).length, stop30.polls(), Math.max(...stop30.linkAt)]).toEqual([1, "Stopped waiting after 30 minutes. Run this again to keep waiting.\n", 900, 901, 20 * 60_000]);
    expect(stop30.linkAt.filter((at) => at > 19 * 60_000)).toEqual(Array.from({ length: 16 }, (_, i) => 19 * 60_000 + 30_000 + i * 2_000));
    const entry = `/v1/pcs/${sharedPc.server_id}`;
    expect(stop30.writes).toEqual([`PUT ${entry} at poll 0`, ...[271, 541, 586].flatMap((p) => [`DELETE ${entry} at poll ${p}`, `PUT ${entry} at poll ${p}`])]);

    const second = await waiting((polls) => ({ account: polls >= 3 ? "acct_1" : null }), () => false, 0, { pc: sharedPc, time: sharedTime, service: sharedSvc });
    expect([second.code, second.text.includes("Could not link this PC"), second.text.includes("This PC stays listed, but an earlier run listed it, so your other devices may no longer show it as new.\n"), sharedSvc.pcs("acct_1").map((e) => e.server_id)]).toEqual([0, false, true, [sharedPc.server_id]]);

    // late unanswered + other account; restart mid-wait; down past 25m; single blip at 25m when already in acct_1
    const otherLate = await waiting((_p, e) => ({ account: e >= 25 * 60_000 ? "acct_other" : null }), (e) => e >= 25 * 60_000 && e < 25 * 60_000 + 1_000);
    expect([otherLate.code, otherLate.out.at(-1)?.includes("This PC joined another Ovis account (acct_other)"), otherLate.text.includes("this PC is in your account")]).toEqual([1, true, false]);
    expect(otherLate.writes.at(-1)).toMatch(new RegExp(`^DELETE /v1/pcs/${otherLate.pc.server_id} `));

    const restart = await waiting((_p, e) => ({ account: e >= 60_000 ? "acct_1" : null }), (e) => e >= 40_000 && e < 50_000);
    expect([restart.code, restart.linkAt, restart.out.at(-1)]).toEqual([0, [0, 30_000, 50_000], "This PC is in your account (acct_1): every device of your account can use it.\n" + CLOSING]);
    expect(restart.out.filter((t) => t.includes("not answering"))).toEqual(["The Ovis on this PC is not answering (is it restarting?). Waiting for it…\n"]);
    expect(restart.out.filter((t) => t.includes("answers again"))).toHaveLength(1);
    const paths = restart.calls.map((c) => c.path);
    const lost = paths.indexOf("/api/relay/pairings", paths.lastIndexOf("/api/relay/link") - 6);
    expect(paths.slice(lost, lost + 7)).toEqual(["/api/relay/pairings", ...Array(5).fill("/api/relay/link"), "/api/relay/pairings"]);

    const lateDown = await waiting(() => ({ account: null }), (e) => e >= 25 * 60_000);
    expect([lateDown.code, lateDown.out.at(-1), Math.max(...lateDown.linkAt)]).toEqual([1, "The Ovis on this PC stopped answering, too close to this run's 30 minutes to open its approval window again. Run this again once it is back.\n", 20 * 60_000]);

    let failed = 0;
    const oneBlip = await waiting((_p, e) => ({ account: e >= 25 * 60_000 ? "acct_1" : null }), (e) => e >= 25 * 60_000 && failed++ === 0);
    expect([oneBlip.code, oneBlip.out.at(-1), oneBlip.text.includes("too close to this run's 30 minutes"), Math.max(...oneBlip.linkAt)]).toEqual([0, "This PC is in your account (acct_1): every device of your account can use it.\n" + CLOSING, false, 20 * 60_000]);

    // enrolling over restart, enrolling completion, enrolling 30m timeout, re-run while enrolling, wrong account
    const enrRestart = await waiting((p, e) => ({ account: p >= 2 ? "acct_1" : null, enrolling: e < 60_000 }), (e) => e >= 20_000 && e < 40_000);
    expect([enrRestart.code, enrRestart.linkAt]).toEqual([0, [0]]);

    const enrDone = await waiting((p) => ({ account: p >= 3 ? "acct_1" : null, enrolling: p >= 3 && p < 8 }));
    expect([enrDone.code, enrDone.polls(), enrDone.out.filter((t) => t.includes("Bringing in")), enrDone.out.at(-1)]).toEqual([0, 8, ["Added. Bringing in your account's other devices…\n"], "This PC is in your account (acct_1): every device of your account can use it.\n" + CLOSING]);

    const enrStop = await waiting((p) => ({ account: p >= 1 ? "acct_1" : null, enrolling: true }));
    expect([enrStop.code, enrStop.text.includes("This PC is in your account ("), enrStop.out.at(-1)]).toEqual([1, false, "Stopped waiting after 30 minutes: this PC is in your account, but its other devices are not in yet. Open the Ovis app on the phone that added it, then run this again.\n"]);

    const enrTime = clock();
    let looks = 0, until = 4;
    const enrLocal = localPc((_r, p) => p === "/api/account/status" ? acctStatus({ account: "acct_1", enrolling: ++looks < until }) : undefined);
    const enrOut: string[] = [];
    const enrBase = { origin: TEST_ORIGIN, headers: {}, fetch: enrLocal.fetch, out: (t: string) => enrOut.push(t), signal: new AbortController().signal, lines: answers(), now: enrTime.now, wait: enrTime.wait, accountService: TEST_SERVICE, serviceFetch: () => { throw new Error("no sign-in"); } };
    expect([await link([], enrBase), looks, enrOut[0]?.includes("its account's other devices are not in yet"), enrOut.at(-1)]).toEqual([0, 4, true, "This PC is in an Ovis account (acct_1): every device of that account can use it.\n"]);
    enrOut.length = 0; until = Infinity;
    expect([await link([], enrBase), enrOut.at(-1), enrLocal.calls.every((c) => c.path === "/api/account/status")]).toEqual([1, "Stopped waiting after 30 minutes: this PC is in the account, but its other devices are not in yet. Open the Ovis app on the phone that added it, then run this again.\n", true]);

    const wrongAcct = await waiting((p) => ({ account: p >= 2 ? "acct_someone_else_entirely" : null, enrolling: true }));
    expect([wrongAcct.code, wrongAcct.out.at(-1), wrongAcct.writes, wrongAcct.service.pcs("acct_1"), wrongAcct.named, wrongAcct.text.includes("This PC is in your account"), wrongAcct.text.includes("Bringing in")]).toEqual([
      1, "This PC joined another Ovis account (acct_someone), not the one you signed in to (acct_1). It was taken off the list of the account you signed in to. If that was not you, open Settings → PCs & devices on this PC and choose Revoke all.\n",
      [`PUT /v1/pcs/${wrongAcct.pc.server_id} at poll 0`, `DELETE /v1/pcs/${wrongAcct.pc.server_id} at poll 2`], [], ["acct_1", "acct_someone_else_entirely"], false, false,
    ]);

    // re-listing resilience during enrolling, renewal PUT failure, and renewal lost DELETE answer
    let failPuts = false;
    const listed1: [number, boolean][] = [];
    const relist1 = await waiting((p) => ({ account: p >= 272 ? "acct_1" : null, enrolling: p >= 272 && p < 278 }), () => false, 0, {
      onPoll: (p, s) => { if (p === 271) failPuts = true; if (p === 274) failPuts = false; if (p === 274 || p === 276) listed1.push([p, s.pcs("acct_1").length === 1]); },
      serviceWrap: async (req, pass) => { if (req.method === "PUT" && failPuts) throw new TypeError("offline"); return pass(); },
    });
    expect([relist1.code, listed1, relist1.text.includes("Added. Bringing in your account's other devices")]).toEqual([0, [[274, false], [276, true]], true]);

    let failCount = 0, listedDuring: boolean | null = null;
    const relist2 = await waiting((p) => ({ account: p >= 275 ? "acct_1" : null }), () => false, 0, {
      onPoll: (p, s) => { if (p === 271) failCount = 1; if (p === 273) listedDuring = s.pcs("acct_1").length === 1; },
      serviceWrap: async (req, pass) => { if (req.method === "PUT" && failCount > 0) { failCount--; throw new TypeError("offline"); } return pass(); },
    });
    expect([relist2.code, listedDuring, relist2.service.pcs("acct_1").map((e) => e.server_id)]).toEqual([0, true, [relist2.pc.server_id]]);

    let loseDel = false, listedAfter: boolean | null = null;
    const relist3 = await waiting((p) => ({ account: p >= 273 ? "acct_1" : null }), () => false, 0, {
      onPoll: (p, s) => { if (p === 271) loseDel = true; if (p === 273) listedAfter = s.pcs("acct_1").length === 1; },
      serviceWrap: async (req, pass) => { const ans = await pass(); if (req.method === "DELETE" && loseDel) { loseDel = false; throw new TypeError("reset"); } return ans; },
    });
    expect([relist3.code, listedAfter, relist3.service.pcs("acct_1").map((e) => e.server_id), relist3.text.includes("dropped out of your account's list")]).toEqual([0, true, [relist3.pc.server_id], false]);
  }, 60_000);

  it("asks for its last window before the last ten minutes across fixed and variable latencies", async () => {
    const cutoff = 20 * 60_000;
    for (const latency of [300, 500, 700, 900, 1_300, 1_900, 2_500]) {
      const { code, linkAt, writes } = await waiting(() => ({ account: null }), () => false, latency);
      expect([code, Math.max(...linkAt) <= cutoff, Math.max(...linkAt) > cutoff - 2 * (2_000 + latency), writes.filter((w) => w.startsWith("PUT")).length]).toEqual([1, true, true, 4]);
    }
    for (const [name, latency, slowest] of [
      ["one slow look at the end", (_p: number, e: number) => e >= cutoff ? 3_000 : 0, 3_000],
      ["slow from just before the end", (_p: number, e: number) => e >= cutoff - 10_000 ? 4_000 : 100, 4_000],
      ["uneven all the way", (p: number) => [0, 2_700, 400, 5_100, 900, 50, 3_300][p % 7]!, 5_100],
      ["slower and slower", (_p: number, e: number) => Math.floor(e / 60_000) * 250, 5_000],
    ] as const) {
      const { code, linkAt, putAt } = await waiting(() => ({ account: null }), () => false, latency);
      expect([name, code, Math.max(...linkAt) <= cutoff, Math.max(...linkAt) > cutoff - (2_000 + slowest), Math.max(...putAt) >= cutoff - 30_000 && Math.max(...putAt) <= cutoff]).toEqual([name, 1, true, true, true]);
    }
  }, 90_000);
});

describe("ovis link: --approve terminal prompting", () => {
  const PROMPT = "Phone p1 wants to join your account. Approve it only if its screen shows 111 222. Type 222 to approve, or press Enter to decline: ";
  const NOT_AN_ANSWER = "That line answered nothing: only the digits shown approve a request, and only Enter by itself declines it. Answer again.\n";
  const LOST = "That line answered nothing: the answer before it may not have reached the Ovis on this PC, and it may have been typed meanwhile. Answer again for the request shown now.\n";
  const otherDigits = (typed: string, label: string, digits: string) => `That line answered nothing: ${typed} are not this request's digits: ${label} shows ${digits.slice(0, 3)} ${digits.slice(3)}. If the device you are adding shows other digits than those, this request is not that device's: press Enter by itself to decline it, and do not type the digits below.\n`;

  async function prompting(opts: {
    pending: (polls: number, decisions: { id: string; decision: string }[]) => string[];
    said: (text: string, type: (line: string) => void, answer: (line: string) => void, stop: AbortController) => void;
    terminal?: boolean; decide?: (attempt: number) => void; joined?: (decisions: { id: string; decision: string }[]) => boolean;
    refuse?: (waits: number) => boolean; called?: (path: string, type: (line: string) => void, polls: number) => void;
    lines?: AsyncIterator<string>; request?: (id: string) => { label?: string; digits?: string; local_only?: true; intent?: string };
    discard?: (() => boolean) | null; keys?: Keyboard;
  }) {
    const pc = identity(), time = clock(), service = new FakeAccountService(time.now), keys = opts.keys ?? createKeyboard(), stop = new AbortController();
    let refused = 0, polls = 0, attempts = 0, token = "";
    const decisions: { id: string; decision: string }[] = [];
    const local = localPc(async (req, p) => {
      if (opts.refuse?.(time.waits.length)) { if (++refused > 200) throw new Error("the loop spins without waiting"); throw new TypeError("connection refused"); }
      opts.called?.(p, keys.type, polls);
      if (p === "/api/account/status") return acctStatus({ account: opts.joined?.(decisions) ? "acct_1" : null });
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/relay/link") return Response.json({ url: encodeTestOffer(pc, { name: "old-desktop" }) });
      if (p === "/api/relay/pairings") return Response.json({ pairings: opts.pending(++polls, decisions).map((id) => ({ id, label: `Phone ${id}`, digits: "111222", intent: "account", ...opts.request?.(id), expires_at: new Date(time.now() + 60_000).toISOString() })) });
      if (p === "/api/relay/pairing") { opts.decide?.(++attempts); decisions.push(await req.json() as { id: string; decision: string }); return Response.json({ ok: true }); }
      return undefined;
    });
    const out: string[] = [];
    const code = await link(["--approve"], {
      origin: TEST_ORIGIN, headers: {}, fetch: local.fetch, now: time.now, wait: time.wait, signal: stop.signal,
      accountService: TEST_SERVICE, lines: opts.lines ?? keys.lines, terminal: opts.terminal ?? true,
      serviceFetch: async (i, init) => {
        const req = new Request(i, init);
        const ans = await service.fetch(req);
        if (new URL(req.url).pathname === "/v1/token" && ans.ok) token = (await ans.clone().json() as { access_token: string }).access_token;
        return ans;
      },
      ...opts.discard === null ? {} : { discard: opts.discard ?? keys.discard },
      out: (text) => {
        out.push(text);
        approveDeviceFromText(service, text, "acct_1");
        opts.said(text, keys.type, (line) => time.after(() => keys.type(line)), stop);
      },
    });
    return { code, out, text: out.join(""), calls: local.calls, decisions, polls: () => polls, refused: () => refused, service, token };
  }

  const onePending = (_p: number, d: { id: string }[]) => d.length > 0 ? [] : ["p1"];
  const twoSequential = (_p: number, d: { id: string }[]) => d.length === 0 ? ["p1"] : d.length === 1 ? ["p2"] : [];
  const joined1 = (d: unknown[]) => d.length > 0;
  const joined2 = (d: unknown[]) => d.length > 1;

  it("strips control chars from labels, aborts cleanly on Ctrl+C, and times out after 30m", async () => {
    const ctrl = await prompting({
      pending: onePending, joined: joined1,
      request: () => ({ label: "\x1b[2J\x1b[HPress y\x1b[8m\u009b31m", digits: "654321", intent: "pc" }),
      said: (t, _ty, answer) => { if (t.includes("Enter to decline")) answer(""); },
    });
    expect(ctrl.text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect([ctrl.text.includes("[2J[HPress y[8m31m wants to pair with this PC"), ctrl.text.includes("654 321")]).toEqual([true, true]);

    const aborted = await prompting({
      pending: () => ["p1"], lines: silentLines(),
      said: (t, _ty, _a, stop) => { if (t.includes("Enter to decline")) stop.abort(); },
    });
    expect([aborted.code, aborted.calls.some((c) => c.path === "/api/relay/pairing")]).toEqual([1, false]);
    expect((await aborted.service.fetch(new Request(`${TEST_SERVICE}/v1/pcs`, { headers: { authorization: `Bearer ${aborted.token}` } }))).status).toBe(401);

    const t30 = await prompting({ pending: () => ["p1"], said: () => {} });
    expect([t30.code, promptsOf(t30.out).length, t30.out.at(-1), t30.decisions, t30.polls(), t30.calls.filter((c) => c.path === "/api/relay/link").length]).toEqual([1, 1, "\nStopped waiting after 30 minutes. Run this again to keep waiting.\n", [], 901, 55]);
  });

  it("handles gone requests, held lines across gone requests, and double/early lines", async () => {
    for (const gap of [true, false]) {
      const r = await prompting({
        pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : gap && p <= 5 ? [] : ["p2"],
        said: (t, type, answer) => { if (t.includes("Phone p1 is no longer waiting")) type("222"); if (t.includes("Phone p2 wants")) answer(""); },
        joined: joined1,
      });
      expect([r.code, promptHeads(r.out), r.decisions]).toEqual([0, ["Phone p1", "Phone p2"], [{ id: "p2", decision: "decline" }]]);
      if (gap) expect(r.out).toContain("\nPhone p1 is no longer waiting.\n");
    }

    let shown = 0;
    const immediate = await prompting({
      pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : ["p2"],
      said: (t, type, answer) => { if (t.includes("Phone p2 wants")) { if (++shown === 1) type("222"); else answer(""); } },
      joined: joined1,
    });
    expect([immediate.code, immediate.text.includes("That line answered nothing: a request went away while it may have been typed."), promptHeads(immediate.out), immediate.decisions]).toEqual([0, true, ["Phone p1", "Phone p2", "Phone p2"], [{ id: "p2", decision: "decline" }]]);

    for (const gap of [false, true]) {
      for (const held of ["y", "222", "111 222", ""]) {
        let s = 0;
        const r = await prompting({
          pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : gap && p <= 5 ? [] : ["p2"],
          said: (t, _ty, answer) => { if (t.includes("Phone p2 wants")) answer(++s === 1 ? held : ""); },
          joined: joined1,
        });
        expect([r.code, r.out.filter((x) => x.includes("That line answered nothing: a request went away while it may have been typed. Answer again for the request shown now.")).length, promptHeads(r.out), r.decisions, r.text.includes("Approved")]).toEqual([0, 1, ["Phone p1", "Phone p2", "Phone p2"], [{ id: "p2", decision: "decline" }], false]);
      }
    }

    const idleDrop = await prompting({
      pending: (p, d) => p <= 3 ? ["p1"] : p <= 6 || d.length > 0 ? [] : ["p2"],
      said: (t, _ty, answer) => { if (t.includes("Phone p1 is no longer waiting")) answer("222"); if (t.includes("Phone p2 wants")) answer("111222"); },
      joined: joined1,
    });
    expect([idleDrop.code, idleDrop.out.filter((x) => x.includes("That line answered nothing: a request went away while it may have been typed.\n")).length, promptHeads(idleDrop.out), idleDrop.decisions]).toEqual([0, 1, ["Phone p1", "Phone p2"], [{ id: "p2", decision: "approve" }]]);

    let p1s = 0, p2s = 0;
    const earlyGone = await prompting({
      pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : ["p2"],
      said: (t, type, answer) => { if (t.includes("Phone p1 wants") && ++p1s === 1) type(""); if (t.includes("Phone p2 wants")) answer(++p2s === 1 ? "222" : ""); },
      joined: joined1,
    });
    expect([earlyGone.code, earlyGone.text.includes("too soon to have compared its digits"), earlyGone.text.includes("That line answered nothing: a request went away while it may have been typed."), earlyGone.decisions]).toEqual([0, true, true, [{ id: "p2", decision: "decline" }]]);

    let typed = false, s2 = 0;
    const race = await prompting({
      pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : ["p2"],
      called: (path, type, polls) => { if (path === "/api/relay/pairings" && polls === 3 && !typed) { typed = true; type("222"); } },
      said: (t, _ty, answer) => { if (t.includes("Phone p2 wants") && ++s2 <= 2) answer(s2 === 1 ? "222" : ""); },
      joined: joined1,
    });
    expect([typed, race.code, nothingOf(race.out).map((x) => x.trim()), race.decisions]).toEqual([true, 0, [
      "That line answered nothing: no request is waiting for an answer.",
      "That line answered nothing: a request went away while it may have been typed. Answer again for the request shown now.",
    ], [{ id: "p2", decision: "decline" }]]);

    // unanswered held/double lines & long gap
    let once = false;
    const noFollow1 = await prompting({ pending: (p) => p <= 3 ? ["p1"] : ["p2"], said: (t, type) => { if (t.includes("Phone p2 wants") && !once) { once = true; type("222"); } } });
    const noFollow2 = await prompting({ pending: (p) => p <= 3 ? ["p1"] : ["p2"], said: (t, type) => { if (t.includes("Phone p1 is no longer waiting")) type("222"); } });
    expect([noFollow1.code, noFollow1.decisions, noFollow2.code, noFollow2.decisions]).toEqual([1, [], 1, []]);

    const dblGap = await prompting({ pending: (p, d) => p <= 3 ? ["p1"] : p <= 5 || d.length > 0 ? [] : ["p2"], said: (t, type) => { if (t.includes("Phone p1 is no longer waiting")) { type("222"); type("222"); } } });
    expect([dblGap.code, promptHeads(dblGap.out), dblGap.decisions, dblGap.text.includes("That line answered nothing: no request is waiting for an answer.")]).toEqual([1, ["Phone p1", "Phone p2"], [], true]);

    const dblSame = await prompting({ pending: (p) => p <= 3 ? ["p1"] : ["p2"], said: (t, type) => { if (t.includes("Phone p1 is no longer waiting")) { type("222"); type("222"); } } });
    expect([dblSame.code, promptHeads(dblSame.out), dblSame.decisions]).toEqual([1, ["Phone p1", "Phone p2"], []]);
    expect(dblSame.out.findIndex((x) => x.includes("That line answered nothing"))).toBeLessThan(dblSame.out.findIndex((x) => x.includes("Phone p2 wants")));

    const longGap = await prompting({ pending: (p, d) => p <= 3 ? ["p1"] : p <= 200 || d.length > 0 ? [] : ["p2"], said: (t, _ty, answer) => { if (t.includes("Phone p2 wants")) answer("111222"); }, joined: joined1 });
    expect([longGap.code, nothingOf(longGap.out).length, promptHeads(longGap.out), longGap.decisions]).toEqual([0, 1, ["Phone p1", "Phone p2", "Phone p2"], [{ id: "p2", decision: "approve" }]]);
  }, 60_000);

  it("validates digit formats, full-width input, local_only prompts, non-answers, invalid digits, and another request's digits", async () => {
    for (const [line, decision] of [["111 222", "approve"], ["111222", "approve"], ["222", "approve"], ["  222 ", "approve"], [" 111  222\t", "approve"], ["", "decline"], ["  ", "decline"], ["２２２", "approve"], ["１１１２２２", "approve"], ["１１１　２２２", "approve"], ["１１１ ２２２", "approve"], ["2２2", "approve"], ["　222　", "approve"], ["　", "decline"]] as const) {
      const r = await prompting({ pending: onePending, joined: joined1, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer(line); } });
      expect([line, r.code, r.decisions, promptsOf(r.out), r.out.includes(NOT_AN_ANSWER)]).toEqual([line, 0, [{ id: "p1", decision }], [PROMPT], false]);
      expect([r.out.includes("Approved.\n"), r.out.includes("Declined.\n")]).toEqual([decision === "approve", decision === "decline"]);
    }
    for (const line of ["２２３", "１１１"]) {
      let asked = 0;
      const r = await prompting({ pending: onePending, joined: joined1, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants") && ++asked === 1) answer(line); } });
      expect([line, r.decisions]).toEqual([line, []]);
    }

    const localOnly = await prompting({ pending: onePending, joined: joined1, request: () => ({ local_only: true }), said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer("222"); } });
    expect([localOnly.code, promptsOf(localOnly.out), localOnly.decisions]).toEqual([0, ["Phone p1 wants to add this PC to your account. Type 111 222 on that device, or check that it shows the same number, then type 222 here to approve, or press Enter to decline: "], [{ id: "p1", decision: "approve" }]]);
    const localColl: string[] = [];
    await prompting({ pending: (_p, d) => d.length > 0 ? [] : ["p1", "p2"], joined: joined2, request: (id) => ({ digits: id === "p1" ? "111456" : "222456", local_only: true }), said: (t, _ty, answer) => { if (t.includes("Enter to decline")) { localColl.push(t); answer(""); } } });
    expect(localColl[0]).toBe("Phone p1 wants to add this PC to your account. Type 111 456 on that device, or check that it shows the same number. Another request's digits end in 456 too, so type all six (111456) here to approve, or press Enter to decline: ");

    for (const then of ["222", ""]) {
      for (const line of ["n", "no", "y", "Y", "yes", "111", "223", "333444", "22", "2222", "1112222", "111222 222", "y222", "222y", "٢٢٢"]) {
        let asked = 0;
        const r = await prompting({ pending: onePending, joined: joined1, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer(++asked === 1 ? line : then); } });
        const told = /^(\d{3}|\d{6})$/.test(line) ? otherDigits(line, "Phone p1", "111222") : NOT_AN_ANSWER;
        expect([line, r.code, r.out.filter((x) => x.startsWith("That line answered nothing") || x.includes("Enter to decline")), r.decisions]).toEqual([line, 0, [PROMPT, told, PROMPT], [{ id: "p1", decision: then === "" ? "decline" : "approve" }]]);
      }
    }

    const onlyBad = await prompting({ pending: () => ["p1"], said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer("y"); } });
    expect([onlyBad.code, onlyBad.decisions, onlyBad.out.filter((x) => x === NOT_AN_ANSWER).length > 1]).toEqual([1, [], true]);

    // another request's digits
    const req2 = (id: string) => ({ label: "Phone", digits: id === "p1" ? "111222" : "333444" });
    let sec = 0;
    const prev = await prompting({ request: req2, pending: twoSequential, joined: joined2, said: (t, _ty, answer) => { if (t.includes("111 222")) answer("222"); if (t.includes("333 444")) answer(++sec === 1 ? "222" : ""); } });
    expect([prev.code, prev.out.filter((x) => x.startsWith("That line answered nothing")), prev.decisions]).toEqual([0, [otherDigits("222", "Phone", "333444")], [{ id: "p1", decision: "approve" }, { id: "p2", decision: "decline" }]]);
    let s3 = 0;
    const gonePrev = await prompting({ request: req2, pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : ["p2"], joined: joined1, said: (t, _ty, answer) => { if (t.includes("333 444")) answer(++s3 <= 2 ? "222" : ""); } });
    const p2Prompt = "Phone wants to join your account. Approve it only if its screen shows 333 444. Type 444 to approve, or press Enter to decline: ";
    expect([gonePrev.code, promptsOf(gonePrev.out), gonePrev.decisions]).toEqual([0, ["Phone wants to join your account. Approve it only if its screen shows 111 222. Type 222 to approve, or press Enter to decline: ", p2Prompt, p2Prompt, p2Prompt], [{ id: "p2", decision: "decline" }]]);
    expect(gonePrev.out.filter((x) => x.startsWith("\nThat line answered nothing") || x.startsWith("That line answered nothing")).map((x) => x.trim().slice(0, 60))).toEqual(["That line answered nothing: a request went away while it may", "That line answered nothing: 222 are not this request's digit"]);

    // invalid / missing digits
    const noDigPrompt = "Phone p1 wants to join your account, but its request came without six digits to compare, so it cannot be approved here. Press Enter to decline: ";
    for (const digits of ["", "12", "123", "abcdef", "12345", "1234567"]) {
      for (const line of ["", digits, digits.slice(3)]) {
        let asked = 0;
        const r = await prompting({ request: () => ({ digits }), pending: onePending, joined: joined1, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer(++asked === 1 ? line : ""); } });
        expect([digits, line, r.code, r.decisions]).toEqual([digits, line, 0, [{ id: "p1", decision: "decline" }]]);
        expect(r.out.filter((x) => x.includes("Enter to decline") || x.includes("That line answered nothing"))).toEqual(line === "" ? [noDigPrompt] : [noDigPrompt, "That line answered nothing: this request cannot be approved here, and only Enter by itself declines it. Answer again.\n", noDigPrompt]);
      }
    }
  }, 90_000);

  it("requires all six digits whenever another request shares the last three", async () => {
    const request = (id: string) => ({ digits: id === "p1" ? "111456" : id === "p2" ? "222456" : "333789" });
    const short = (id: string, d: string) => `Phone ${id} wants to join your account. Approve it only if its screen shows ${d.slice(0, 3)} ${d.slice(3)}. Type ${d.slice(3)} to approve, or press Enter to decline: `;
    const whole = (id: string, d: string) => `Phone ${id} wants to join your account. Approve it only if its screen shows ${d.slice(0, 3)} ${d.slice(3)}. Another request's digits end in ${d.slice(3)} too, so type all six (${d}) to approve, or press Enter to decline: `;
    const SIX_ONLY = "That line answered nothing: only all six digits shown approve this request, and only Enter by itself declines it. Answer again.\n";

    for (const [then, decision] of [["222456", "approve"], ["222 456", "approve"], ["111456", null], ["", "decline"]] as const) {
      let asked = 0;
      const r = await prompting({ request, pending: twoSequential, joined: joined2, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer("456"); if (t.includes("Phone p2 wants") && ++asked <= 2) answer(asked === 1 ? "456" : then); } });
      expect(promptsOf(r.out).slice(0, 3)).toEqual([short("p1", "111456"), whole("p2", "222456"), whole("p2", "222456")]);
      expect(r.out.filter((x) => x.startsWith("That line answered nothing")).slice(0, 2)).toEqual([SIX_ONLY, ...decision === null ? [otherDigits("111456", "Phone p2", "222456")] : []]);
      expect([then, r.decisions]).toEqual([then, [{ id: "p1", decision: "approve" }, ...decision === null ? [] : [{ id: "p2", decision }]]]);
    }

    let a1 = 0;
    const gone = await prompting({ request, pending: (p, d) => d.length > 0 ? [] : p <= 3 ? ["p1"] : ["p2"], joined: joined1, said: (t, _ty, answer) => { if (t.includes("Phone p2 wants") && ++a1 <= 3) answer(a1 <= 2 ? "456" : "222456"); } });
    expect([gone.code, promptsOf(gone.out), nothingOf(gone.out).map((x) => x.trim()), gone.decisions]).toEqual([0, [short("p1", "111456"), whole("p2", "222456"), whole("p2", "222456"), whole("p2", "222456")], ["That line answered nothing: a request went away while it may have been typed. Answer again for the request shown now.", SIX_ONLY.trim()], [{ id: "p2", decision: "approve" }]]);

    const beside = await prompting({ request, pending: (_p, d) => ["p1", "p2"].filter((id) => !d.some((x) => x.id === id)), joined: joined2, said: (t, _ty, answer) => { if (t === whole("p1", "111456")) answer("111 456"); if (t === whole("p2", "222456")) answer("222456"); } });
    expect([beside.code, promptsOf(beside.out), beside.decisions]).toEqual([0, [whole("p1", "111456"), whole("p2", "222456")], [{ id: "p1", decision: "approve" }, { id: "p2", decision: "approve" }]]);

    let a2 = 0;
    const arrives = await prompting({ request, pending: (p, d) => d.length > 0 ? [] : p <= 2 ? ["p2"] : ["p2", "p1"], joined: joined1, said: (t, _ty, answer) => { if (t === whole("p2", "222456") && ++a2 <= 2) answer(a2 === 1 ? "456" : "222456"); } });
    expect([arrives.code, promptsOf(arrives.out), arrives.out.includes("\nAnother request's digits end in 456 too: only all six digits approve Phone p2 now.\n"), arrives.out.filter((x) => x === SIX_ONLY).length, arrives.decisions]).toEqual([0, [short("p2", "222456"), whole("p2", "222456"), whole("p2", "222456")], true, 1, [{ id: "p2", decision: "approve" }]]);

    let a3 = 0;
    const recheck = await prompting({ request, pending: (p, d) => d.length > 0 ? [] : p <= 1 ? ["p2"] : ["p2", "p1"], joined: joined1, said: (t, _ty, answer) => { if (t === short("p2", "222456")) answer("456"); if (t === whole("p2", "222456") && ++a3 === 1) answer("222 456"); } });
    expect([recheck.code, promptsOf(recheck.out), recheck.out.includes("That line answered nothing: another request's digits end in 456 too, so only all six digits approve Phone p2 now.\n"), recheck.decisions]).toEqual([0, [short("p2", "222456"), whole("p2", "222456")], true, [{ id: "p2", decision: "approve" }]]);

    for (const [line, decision] of [["222456", "approve"], ["", "decline"]] as const) {
      const r = await prompting({ request, pending: (p, d) => d.length > 0 ? [] : p <= 1 ? ["p2"] : ["p2", "p1"], joined: joined1, said: (t, _ty, answer) => { if (t === short("p2", "222456")) answer(line); } });
      expect([promptsOf(r.out), r.decisions]).toEqual([[short("p2", "222456")], [{ id: "p2", decision }]]);
    }

    let a4 = 0;
    const unique = await prompting({ request, pending: (_p, d) => d.length === 0 ? ["p3"] : d.length === 1 ? ["p1"] : [], joined: joined2, decide: (n) => { if (n === 2) throw new TypeError("timed out"); }, said: (t, _ty, answer) => { if (t.includes("Phone p3 wants")) answer("789"); if (t.includes("Phone p1 wants") && ++a4 <= 3) answer("456"); } });
    expect([unique.code, new Set(promptsOf(unique.out)), unique.decisions]).toEqual([0, new Set([short("p3", "333789"), short("p1", "111456")]), [{ id: "p3", decision: "approve" }, { id: "p1", decision: "approve" }]]);
  }, 60_000);

  it("handles server hiccups, lost answers, pre-typed/begun input, non-terminal, EOF, and read errors", async () => {
    let downAt: number | null = null;
    const down = await prompting({ pending: onePending, joined: joined1, said: (t, type) => { if (t.includes("not answering")) type("222"); }, refuse: (w) => { if (w >= 3) downAt ??= w; return downAt !== null && w < downAt + 10; } });
    expect([down.code, down.text.includes("The Ovis on this PC answers again."), down.refused() <= 11, down.decisions]).toEqual([0, true, true, [{ id: "p1", decision: "approve" }]]);

    let pCount = 0;
    const lostAns = await prompting({ pending: onePending, joined: joined1, decide: (n) => { if (n === 1) throw new TypeError("timed out"); }, said: (t, _ty, answer) => { if (t.includes("Enter to decline")) answer(++pCount === 1 ? "222" : ""); } });
    expect([lostAns.code, promptsOf(lostAns.out).length, lostAns.out.filter((x) => x === LOST).length, lostAns.text.includes("Your answer may not have reached the Ovis on this PC. Phone p1 is asked about again if it is still waiting."), lostAns.decisions]).toEqual([0, 3, 1, true, [{ id: "p1", decision: "decline" }]]);
    expect(lostAns.calls.filter((c) => c.path === "/api/relay/pairing").map((c) => JSON.parse(c.body))).toEqual([{ id: "p1", decision: "approve" }, { id: "p1", decision: "decline" }]);

    for (const typed of ["", "456", "111456", "789"]) {
      let lost = false, asked = 0;
      const r = await prompting({ request: (id) => ({ digits: id === "p1" ? "111456" : "222789" }), pending: (_p, d) => !lost ? ["p1"] : d.length > 0 ? [] : ["p2"], decide: (n) => { if (n === 1) { lost = true; throw new TypeError("timed out"); } }, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer("456"); if (t.includes("Phone p2 wants") && ++asked <= 2) answer(asked === 1 ? typed : "789"); }, joined: joined1 });
      expect([typed, r.code, r.out.filter((x) => x === LOST).length, promptHeads(r.out), r.decisions]).toEqual([typed, 0, 1, ["Phone p1", "Phone p2", "Phone p2"], [{ id: "p2", decision: "approve" }]]);
    }

    for (const when of ["Waiting for the sign-in", "Its request shows here to approve"]) {
      let ans = false;
      const r = await prompting({ pending: (p, d) => p <= 2 || d.length > 0 ? [] : ["p1"], joined: joined1, said: (t, type, answer) => { if (t.includes(when)) { type("222"); type("222"); type(""); } if (t.includes("Phone p1 wants") && !ans) { ans = true; answer(""); } } });
      expect([r.code, r.text.includes("That line answered nothing"), promptsOf(r.out).length, r.decisions]).toEqual([0, true, 1, [{ id: "p1", decision: "decline" }]]);
    }

    // begun-not-sent before prompt, between prompts, discarded once, not on non-terminal, and no-discard fallback
    for (const [begun, rest] of [["222", ""], ["111222", ""], ["111 222", ""], ["22", "2"], ["1112", "22"]] as const) {
      const keys = createKeyboard();
      let asked = 0;
      const r = await prompting({ keys, pending: (p, d) => p <= 2 || d.length > 0 ? [] : ["p1"], joined: joined1, said: (t, _ty, answer) => { if (t.includes("Its request shows here to approve")) keys.begin(begun); if (t.includes("Phone p1 wants")) answer(++asked === 1 ? rest : ""); } });
      expect([begun, r.code, r.text.includes("Approved"), promptsOf(r.out).length, r.decisions]).toEqual([begun, 0, false, rest === "" ? 1 : 2, [{ id: "p1", decision: "decline" }]]);
    }

    const keysBetween = createKeyboard();
    const rBetween = await prompting({ keys: keysBetween, request: (id) => ({ digits: id === "p1" ? "111222" : "333444" }), pending: (p, d) => d.length === 0 ? ["p1"] : d.length === 1 && p > 6 ? ["p2"] : [], joined: joined2, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer("222"); if (t === "Approved.\n") keysBetween.begin("444"); if (t.includes("Phone p2 wants")) answer(""); } });
    expect([rBetween.code, rBetween.decisions]).toEqual([0, [{ id: "p1", decision: "approve" }, { id: "p2", decision: "decline" }]]);

    const keysOnce = createKeyboard();
    let aOnce = 0;
    const rOnce = await prompting({ keys: keysOnce, pending: onePending, joined: joined1, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) answer(++aOnce === 1 ? "y" : "2"); if (t.includes("That line answered nothing")) keysOnce.begin("22"); } });
    expect([rOnce.code, keysOnce.discards(), rOnce.decisions]).toEqual([0, 1, [{ id: "p1", decision: "approve" }]]);

    const keysNoTty = createKeyboard();
    await prompting({ keys: keysNoTty, terminal: false, pending: onePending, joined: joined1, said: () => {} });
    expect(keysNoTty.discards()).toBe(0);

    for (const discard of [null, () => false, () => { throw new Error("no tcflush here"); }]) {
      for (const [begun, rest] of [["222", ""], ["", ""], ["", "222"]] as const) {
        const keys = createKeyboard();
        let asked = 0;
        const r = await prompting({ keys, discard, pending: (p, d) => p <= 2 || d.length > 0 ? [] : ["p1"], joined: joined1, said: (t, _ty, answer) => { if (t.includes("Its request shows here to approve")) keys.begin(begun); if (t.includes("Phone p1 wants")) answer(++asked === 1 ? rest : "222"); } });
        expect([r.code, r.decisions, r.out.filter((x) => x.includes("Enter to decline") || x.includes("That line answered nothing"))]).toEqual([0, [{ id: "p1", decision: "approve" }], [PROMPT, "That line answered nothing: this terminal's input could not be emptied as the request showed, so it may have been begun before that. Answer again for the request shown now.\n", PROMPT]]);
      }
    }

    // between arrival & prompt; two lines at one prompt; immediate second line; non-terminal; EOF; EIO; lazy read
    let typedAhead = false;
    const arr = await prompting({ pending: () => ["p1"], called: (path, type, polls) => { if (path === "/api/account/status" && polls === 1 && !typedAhead) { typedAhead = true; type("222"); } }, said: () => {} });
    expect([typedAhead, arr.code, arr.decisions, arr.text.includes("That line answered nothing: it was typed before the request shown now was asked about."), promptsOf(arr.out).length]).toEqual([true, 1, [], true, 1]);

    const onePer = await prompting({ pending: twoSequential, joined: joined2, said: (t, _ty, answer) => { if (t.includes("Phone p1 wants")) { answer("222"); answer(""); } if (t.includes("Phone p2 wants")) answer("111 222"); } });
    expect([onePer.code, promptHeads(onePer.out), onePer.decisions]).toEqual([0, ["Phone p1", "Phone p2"], [{ id: "p1", decision: "approve" }, { id: "p2", decision: "approve" }]]);

    let imm = false;
    const tooSoon = await prompting({ pending: (_p, d) => d.length === 0 ? ["p1", "p2"] : ["p2"], said: (t, type, answer) => { if (t.includes("Phone p1 wants")) answer("111222"); if (t.includes("Phone p2 wants") && !imm) { imm = true; type("111222"); } } });
    expect([tooSoon.code, tooSoon.decisions, tooSoon.text.includes("That line answered nothing: it came as the request showed, too soon to have compared its digits."), promptHeads(tooSoon.out)]).toEqual([1, [{ id: "p1", decision: "approve" }], true, ["Phone p1", "Phone p2", "Phone p2"]]);

    for (const piped of [[], ["222"], ["222", "222", "222"]]) {
      let reads = 0;
      const lines = answers(...piped);
      const r = await prompting({ lines: { next: () => { reads++; return lines.next(); } }, terminal: false, pending: twoSequential, joined: joined2, said: () => {} });
      expect([r.code, reads, r.text.includes("That line answered nothing"), r.text.includes("The terminal's input ended"), promptHeads(r.out), r.out.filter((x) => x === "Declined.\n").length, r.decisions]).toEqual([0, 0, false, false, ["Phone p1", "Phone p2"], 2, [{ id: "p1", decision: "decline" }, { id: "p2", decision: "decline" }]]);
      expect(r.out.filter((x) => x.includes("This is not run in a terminal"))).toEqual(["This is not run in a terminal, so no request can be answered here: each is declined as it shows. Run this in a terminal to approve one (over ssh, run ssh -t).\n"]);
    }
    const delayedPipe = await prompting({ terminal: false, pending: twoSequential, joined: joined2, said: (t, _ty, answer) => { if (t.includes("wants")) { answer("222"); answer("222"); } } });
    expect([delayedPipe.code, delayedPipe.decisions, delayedPipe.out.filter((x) => x.includes("This is not run in a terminal")).length]).toEqual([0, [{ id: "p1", decision: "decline" }, { id: "p2", decision: "decline" }], 1]);
    expect(delayedPipe.text.indexOf("This is not run in a terminal")).toBeLessThan(delayedPipe.text.indexOf("Phone p1 wants"));

    const kIdle = createKeyboard();
    const eofIdle = await prompting({ lines: kIdle.lines, pending: (p, d) => p <= 5 || d.length > 0 ? [] : ["p1"], called: (path, _ty, polls) => { if (path === "/api/relay/pairings" && polls === 2) kIdle.end(); }, said: () => {}, joined: joined1 });
    expect([eofIdle.code, eofIdle.decisions, eofIdle.out.filter((x) => x.includes("The terminal's input ended")).length]).toEqual([0, [{ id: "p1", decision: "decline" }], 1]);
    expect(eofIdle.text.indexOf("The terminal's input ended")).toBeLessThan(eofIdle.text.indexOf("Phone p1 wants"));

    const kPrompt = createKeyboard();
    const eofPrompt = await prompting({ lines: kPrompt.lines, pending: twoSequential, joined: joined2, said: (t) => { if (t.includes("Phone p1 wants")) kPrompt.end(); } });
    expect([eofPrompt.code, eofPrompt.decisions]).toEqual([0, [{ id: "p1", decision: "decline" }, { id: "p2", decision: "decline" }]]);

    const eio = await prompting({ lines: { next: () => Promise.reject(new Error("EIO: read failed")) }, pending: () => [], said: () => {} });
    expect([eio.code, eio.text.includes("Could not link this PC: EIO: read failed"), eio.polls() < 3]).toEqual([1, true, true]);

    let listed = false, readWhenListed: boolean | null = null;
    const kLazy = createKeyboard();
    const lazy = await prompting({ lines: { next: () => { readWhenListed ??= listed; return kLazy.lines.next(); } }, pending: () => [], said: (t) => { if (t.includes("Its request shows here to approve")) listed = true; }, joined: () => listed });
    expect([lazy.code, readWhenListed]).toEqual([0, true]);
  }, 90_000);
});

describe("ovis link: one-press add and first-join watch", () => {
  async function pressing(opts: {
    pressAfter?: number; stopAt?: number; args?: string[]; terminal?: boolean; isTty?: boolean;
    settings?: Record<string, string | undefined>; confirm?: string | false; stopWhenBound?: "take" | "relay";
    stopWhenNamed?: boolean; noAfter?: number; answer?: (asks: number, state: { account: string | null }) => Response | undefined;
    prepare?: (service: FakeAccountService, pc: ReturnType<typeof identity>, time: Clock) => Promise<void> | void;
    relay?: () => string; joins?: (reads: number) => OwnJoin[] | Response;
    join?: (typed: { id: string; digits: string }, count: number) => Response | undefined;
    devices?: (reads: number) => unknown[];
    watch?: (said: string, answer: (line: string, after?: number) => void, stop: () => void) => void;
  } = {}) {
    const pc = identity(), time = clock(), service = new FakeAccountService(time.now);
    service.opensAll = true;
    await opts.prepare?.(service, pc, time);
    const stop = new AbortController(), state = { account: null as string | null };
    const askedAt: number[] = [], pressed: unknown[] = [], named: unknown[] = [], typed: { id: string; digits: string }[] = [];
    let joinReads = 0, deviceReads = 0, added = false, signedOutBeforeAdded: boolean | undefined, token = "";
    const local = localPc(async (req, p) => {
      if (p === "/api/account/status") return acctStatus({ account: state.account });
      if (p === "/api/relay" && req.method === "GET") { if (opts.stopWhenBound === "relay" && state.account !== null) stop.abort(); return Response.json({ phase: opts.relay?.() ?? (state.account === null ? "connecting" : "online"), blocked: null }); }
      if (p === "/api/account/relay-account") { named.push((await req.json() as { account?: unknown }).account); if (opts.stopWhenNamed) stop.abort(); return new Response(null, { status: 204 }); }
      if (p === "/api/relay/link") return Response.json({ url: encodeTestOffer(pc, { name: "old-desktop" }) });
      if (p === "/api/relay/link/close") return Response.json({ ok: true });
      if (p === "/api/relay/joins") { const l = opts.joins?.(++joinReads) ?? []; return l instanceof Response ? l : Response.json({ joins: l }); }
      if (p === "/api/relay/join") { const b = await req.json() as { id: string; digits: string }; typed.push(b); return opts.join?.(b, typed.length) ?? Response.json({ ok: true }); }
      if (p === "/api/devices" && opts.devices !== undefined) return Response.json({ devices: opts.devices(++deviceReads) });
      if (p === "/api/account/one-press") {
        const body = await req.json() as { account?: unknown };
        if (typeof body.account !== "string") return jsonError("invalid_account", 400, "Name the account");
        askedAt.push(time.now()); pressed.push(body.account);
        const asks = askedAt.length;
        if (asks === opts.stopAt) { stop.abort(); return jsonError("no_admission", 404, "The account service did not admit this PC in one press"); }
        const ans = opts.answer?.(asks, state) ?? (() => {
          if (state.account !== null) return jsonError("in_account", 409, "This PC is already in an account");
          if (service.pcs(body.account as string).find((e) => e.server_id === pc.server_id)?.admitted_at == null) return jsonError("no_admission", 404, "The account service did not admit this PC in one press");
          state.account = body.account as string;
          return Response.json({ account: state.account });
        })();
        if (asks === opts.pressAfter) expect((await service.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${pc.server_id}/admit`, { method: "POST", headers: { authorization: `Bearer ${service.issueToken("acct_1")}`, "content-type": "application/json" }, body: "{}" }))).ok).toBe(true);
        if (opts.stopWhenBound === "take" && state.account !== null) stop.abort();
        if (asks === opts.noAfter) expect((await service.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${pc.server_id}`, { method: "DELETE", headers: { authorization: `Bearer ${service.issueToken("acct_1")}` } }))).status).toBe(204);
        return ans;
      }
      return undefined;
    });
    const out: string[] = [], keys = createKeyboard();
    const code = await link(opts.args ?? [], {
      origin: TEST_ORIGIN, headers: {}, fetch: local.fetch, now: time.now, wait: time.wait, signal: stop.signal,
      accountService: TEST_SERVICE, lines: keys.lines, discard: keys.discard, terminal: opts.terminal ?? true, isTty: opts.isTty ?? true,
      ...linkSettings(opts.settings ?? {}),
      serviceFetch: async (i, init) => {
        const req = new Request(i, init), ans = await service.fetch(req);
        if (new URL(req.url).pathname === "/v1/token" && ans.ok) token = (await ans.clone().json() as { access_token: string }).access_token;
        if (new URL(req.url).pathname === "/v1/signout") signedOutBeforeAdded ??= !added;
        return ans;
      },
      out: (text) => {
        out.push(text);
        approveDeviceFromText(service, text, "acct_1");
        if (text.includes("Is this your account? Type yes") && opts.confirm !== false) { time.pass(2_000); keys.type(opts.confirm ?? "yes"); }
        if (text.startsWith("Added")) added = true;
        if (added) {
          const answer = (line: string, after = 2_000) => { setTimeout(() => { time.pass(after); keys.type(line); }, 0); };
          if (opts.watch !== undefined) opts.watch(text, answer, () => stop.abort());
          else if (text.endsWith("type them here (Enter to finish without): ")) answer("");
        }
      },
    });
    const listed = () => service.pcs("acct_1").filter((e) => e.server_id === pc.server_id);
    const signedOut = (await service.fetch(new Request(`${TEST_SERVICE}/v1/session`, { headers: { authorization: `Bearer ${token}` } }))).status === 401;
    return { code, text: out.join(""), askedAt, pressed, named, typed, service, pc, listed, signedOut, signedOutBeforeAdded, paths: local.calls.map((c) => `${c.method} ${c.path}`) };
  }

  const ASKED = ["     Ovis account acct_1 (signed in with GitHub).", "     Compare this ID with Settings → Manage account → Account ID in your", "     Ovis app, or with ovis status on a PC you already use.", "     That account lists no PCs yet.", "     Is this your account? Type yes to add this PC to it: "].join("\n");
  const LISTED_AND_NAMED = "     This PC is listed in your account as old-desktop.\n\n2/2  Press Add on a device of your account\n     Open Ovis on your phone or another PC and press Add for old-desktop.\n";
  const NO_TERMINAL = "Not run in a terminal, so nobody here can confirm the account that signs in. Run ovis add --account <your account id> (ovis status on a PC already in your account shows the id, and so does Manage account in Settings), or run ovis add in a terminal.\n";

  const listedEarlier = (ago: number, device = true) => async (service: FakeAccountService, pc: ReturnType<typeof identity>, time: Clock) => {
    const put = await service.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${pc.server_id}`, {
      method: "PUT", headers: { authorization: `Bearer ${service.issueToken("acct_1", device ? { device: true } : undefined)}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "old-desktop", public_key: Buffer.from(importPublicKey(pc.public_key)).toString("hex"), relay: TEST_RELAY }),
    }));
    expect(put.ok).toBe(true);
    time.pass(ago);
  };

  it("confirms account, lists with OS, polls every 6s, handles --account, fleet preview, and non-terminal", async () => {
    const seenOs: unknown[] = [];
    let fakeSvc: FakeAccountService | undefined;
    const run = await pressing({ pressAfter: 2, prepare: (s) => { fakeSvc = s; }, answer: (a) => { if (a === 1) seenOs.push(...fakeSvc!.pcs("acct_1").map((e) => e.asking?.os)); return undefined; } });
    expect([run.code, run.pressed, run.askedAt.map((t) => t - run.askedAt[0]!), run.named, run.signedOut, seenOs]).toEqual([0, ["acct_1", "acct_1", "acct_1"], [0, 6_000, 12_000], ["acct_1", "acct_1"], true, [accountOsOfPlatform(process.platform)]]);
    expect(run.text).toContain(ASKED);
    expect(run.text).toContain(`${LISTED_AND_NAMED}     Waiting… (up to 10:00, Ctrl+C to stop)\n`);
    expect(run.text.endsWith(FINISHED)).toBe(true);
    expect(run.paths.filter((p) => ["POST /api/relay/offer", "POST /api/relay/code", "GET /api/relay/pairings"].includes(p))).toEqual([]);
    expect(run.paths).toContain("POST /api/relay/link/close");
    expect(run.text).not.toContain("QR code");
    expect(run.paths.lastIndexOf("POST /api/account/relay-account")).toBeGreaterThan(run.paths.lastIndexOf("POST /api/account/one-press"));
    expect(run.listed().map((e) => e.listed_by_device)).toEqual([false]);

    for (const answer of ["y", "", "no", "yes please"]) {
      const r = await pressing({ confirm: answer });
      expect([answer, r.code, r.listed(), r.pressed, r.paths.includes("POST /api/account/relay-account"), r.signedOut]).toEqual([answer, 1, [], [], false, true]);
      expect(r.text.endsWith("This PC was not listed in that account. Run ovis add again and sign in with your own account.\n")).toBe(true);
    }
    const named = await pressing({ confirm: "ＹＥＳ", pressAfter: 1, prepare: async (s) => {
      const other = generateKeyPair().publicKey;
      expect((await s.fetch(new Request(`${TEST_SERVICE}/v1/pcs/${deriveServerId(other)}`, { method: "PUT", headers: { authorization: `Bearer ${s.issueToken("acct_1")}`, "content-type": "application/json" }, body: JSON.stringify({ label: "Desk", public_key: Buffer.from(other).toString("hex"), relay: TEST_RELAY }) }))).ok).toBe(true);
    } });
    expect(named.code).toBe(0);
    expect(named.text).toContain("     Ovis app, or with ovis status on a PC you already use.\n     That account lists:\n       - Desk (added 2026-11-06)\n     Is this your account?");
    const q = named.text.slice(named.text.indexOf("     Ovis account acct_1"), named.text.indexOf("Type yes to add this PC to it: ") + 31);
    expect(q.split("\n").every((l) => l.length <= 80)).toBe(true);

    for (const [terminal, isTty] of [[false, false], [true, false], [false, true]] as const) {
      const r = await pressing({ terminal, isTty });
      expect([terminal, isTty, r.code, r.text, r.paths]).toEqual([terminal, isTty, 1, NO_TERMINAL, ["GET /api/account/status", "POST /api/account/one-press"]]);
      expect(r.service.requests.filter((l) => l.includes("/signin/") || l.includes("/v1/token"))).toEqual([]);
    }
    for (const args of [["--account", "acct_1"], ["--account=acct_1"]]) {
      const r = await pressing({ args, terminal: false, isTty: false, pressAfter: 1 });
      expect([args, r.code, r.text.includes("Is this your account?"), r.text.includes("\x1b"), r.paths.includes("GET /api/relay/joins")]).toEqual([args, 0, false, false, false]);
      expect(r.text).toContain("     Ovis account acct_1 (signed in with GitHub) is the one --account names.\n");
      expect(r.text.endsWith(`Added. Open old-desktop from My PCs.\n${FIRST_JOIN_HINT}${CLOSING}`)).toBe(true);
    }
    const mis = await pressing({ args: ["--account", "acct_someone_else"], terminal: false, isTty: false, pressAfter: 1 });
    expect([mis.code, mis.listed(), mis.pressed, mis.signedOut]).toEqual([1, [], [], true]);
    expect(mis.text.endsWith("Signed in to Ovis account acct_1, not the one --account names (acct_someone), so this PC was not listed in it. Run ovis add again and sign in with that account.\n")).toBe(true);
    const shortA = await pressing({ args: ["--account", "acct"], terminal: false, isTty: false });
    expect([shortA.code, shortA.listed()]).toEqual([1, []]);

    const flRef = await pressing({ settings: { OVIS_PREVIEW: "fleet" }, args: ["--account", "acct_1"], terminal: false, isTty: false });
    expect([flRef.code, flRef.text, flRef.paths]).toEqual([1, "Adding this PC needs a terminal: there it asks whether the account that signed in is yours. Run ovis add in a terminal (over ssh, run ssh -t).\n", ["GET /api/account/status", "POST /api/account/one-press"]]);
    const flAsk = await pressing({ settings: { OVIS_PREVIEW: "fleet" }, args: ["--account", "acct_1"], pressAfter: 1 });
    expect([flAsk.code, flAsk.text.includes(ASKED)]).toEqual([0, true]);
    const flDec = await pressing({ settings: { OVIS_PREVIEW: "fleet" }, args: ["--account", "acct_1"], confirm: "" });
    expect([flDec.code, flDec.listed()]).toEqual([1, []]);
  });

  it("handles Ctrl+C, timeouts, earlier listings, No, other account, 503 backoff, refusal, and slow relay", async () => {
    for (const when of ["take", "relay"] as const) {
      const r = await pressing({ pressAfter: 1, stopWhenBound: when, relay: () => "connecting" });
      expect([when, r.code, r.text.includes("in no account"), r.listed().map((e) => e.listed_by_device)]).toEqual([when, 0, false, [false]]);
      expect(r.text.endsWith("Stopped. This PC is in Ovis account acct_1 all the same: your devices can open old-desktop from My PCs once its relay is online. If that is not your account, run ovis logout now.\n")).toBe(true);
    }

    const lost = await pressing({ pressAfter: 100, answer: (a, s) => a === 101 ? ((s.account = "acct_1"), jsonError("account_unavailable", 503, "fetch failed")) : undefined });
    expect([lost.code, lost.text.includes("Nobody pressed Add"), lost.text.endsWith(FINISHED)]).toEqual([0, false, true]);

    const lateJoined = await pressing({ pressAfter: 101, prepare: (s) => { s.pcAddProofs = false; }, answer: (a, s) => a === 102 ? ((s.account = "acct_1"), jsonError("in_account", 409, "This PC is already in an account")) : undefined });
    expect([lateJoined.code, lateJoined.text.endsWith(FINISHED)]).toEqual([0, true]);

    const lastTick = await pressing({ pressAfter: 101, prepare: (s) => { s.pcAddProofs = false; } });
    expect([lastTick.code, lastTick.pressed.length, lastTick.text.includes("Nobody pressed Add"), lastTick.text.endsWith(FINISHED)]).toEqual([0, 102, false, true]);

    const t10 = await pressing();
    expect([t10.code, t10.askedAt.at(-1)! - t10.askedAt[0]!, t10.listed(), t10.signedOut]).toEqual([1, 600_000, [], true]);
    expect(t10.text).toContain("Nobody pressed Add for old-desktop within 10 minutes of its listing. This PC was taken off your account's list; it is in no account. Run ovis add to try again.\n");

    const stopWait = await pressing({ stopAt: 2 });
    expect([stopWait.code, stopWait.listed(), stopWait.signedOut, stopWait.text.endsWith("Stopped. This PC was taken off your account's list; it is in no account. Run ovis add to try again.\n")]).toEqual([1, [], true, true]);
    const stopNamed = await pressing({ stopWhenNamed: true });
    expect([stopNamed.code, stopNamed.paths.includes("POST /api/relay/link/close"), stopNamed.pressed, stopNamed.listed(), stopNamed.signedOut, stopNamed.text.endsWith("Stopped. This PC was taken off your account's list; it is in no account. Run ovis add to try again.\n")]).toEqual([1, false, [], [], true, true]);
    const stopAdmitted = await pressing({ pressAfter: 1, stopAt: 2 });
    expect([stopAdmitted.code, stopAdmitted.listed().map((e) => e.admitted_at !== null), stopAdmitted.text.endsWith("Stopped. This PC is in no account yet, but your account still lists it. A device may have pressed Add just now. Run ovis add again to finish adding it.\n")]).toEqual([1, [true], true]);

    const rem = await pressing({ prepare: listedEarlier(4 * 60_000) });
    const [, mins, secs] = /Waiting… \(up to (\d+):(\d\d), Ctrl\+C to stop\)/.exec(rem.text) ?? [];
    expect([rem.code, Number(mins), rem.askedAt.at(-1)! - rem.askedAt[0]!, rem.listed().length]).toEqual([1, 5, (5 * 60 + Number(secs)) * 1000, 1]);
    expect(rem.text).toContain("Nobody pressed Add for old-desktop within 10 minutes of its listing. This PC is in no account yet, but your account still lists it. On a device of your account, choose No or Remove from my account on its card, then run ovis add again.\n");

    const past = await pressing({ prepare: listedEarlier(11 * 60_000) });
    expect([past.code, past.pressed, past.text.includes("2/2")]).toEqual([1, [], false]);
    expect(past.text).toContain("more than 10 minutes ago, so your devices no longer offer Add for it. On a device of your account, choose No or Remove from my account on its card, then run ovis add again.\n");

    const ownListed = await pressing({ prepare: listedEarlier(5 * 60_000, false) });
    expect([ownListed.code, ownListed.pressed, ownListed.listed().length]).toEqual([1, ["acct_1"], 1]);
    expect(ownListed.text).toContain("Your account lists this PC already, so your devices offer no Add for it, and no Add pressed in the last 10 minutes waits for it. Run ovis add --approve, then choose Add on this PC in Ovis on a device of your account and compare its number here.\n");

    const choseNo = await pressing({ noAfter: 2 });
    expect([choseNo.code, choseNo.text.includes("Nobody pressed Add for old-desktop within 10 minutes of its listing. Your account no longer lists this PC (a device chose No); it is in no account. Run ovis add to try again.\n")]).toEqual([1, true]);

    const otherA = await pressing({ answer: (a, s) => { if (a === 2) s.account = "acct_other0000"; return undefined; } });
    expect([otherA.code, otherA.listed(), otherA.text.includes("This PC joined another Ovis account (acct_other00), not the one you signed in to (acct_1). It is not on the list of the account you signed in to. If that was not you, open Settings → PCs & devices on this PC and choose Revoke all.\n")]).toEqual([1, [], true]);

    const backoff = await pressing({ pressAfter: 2, answer: (a) => a <= 2 ? jsonError("account_unavailable", 503, "fetch failed") : undefined });
    expect([backoff.code, backoff.text.split("The account service did not answer this PC just now. Still waiting…").length, backoff.askedAt.map((t) => t - backoff.askedAt[0]!)]).toEqual([0, 2, [0, 15_000, 30_000]]);

    const refused = await pressing({ answer: () => jsonError("identity_changed", 409, "This PC's relay identity was reset while it was being added. Add it again.") });
    expect([refused.code, refused.listed(), refused.text.endsWith("Could not add this PC: This PC's relay identity was reset while it was being added. Add it again. This PC was taken off your account's list; it is in no account. Run ovis add to try again.\n")]).toEqual([1, [], true]);

    const slowRelay = await pressing({ pressAfter: 1, relay: () => "connecting" });
    expect([slowRelay.code, slowRelay.paths.includes("GET /api/relay/joins"), slowRelay.text.includes(`Added: this PC is in your account (acct_1), but its Ovis relay did not come online within 30 seconds. Your devices can open old-desktop from My PCs once it does (ovis status says when).\n${FIRST_JOIN_HINT}${CLOSING}`)]).toEqual([0, false, true]);
  }, 60_000);

  describe("after Added, at a terminal: the first device that opens this PC", () => {
    const ASKED_AT = "2026-11-06T12:00:30.000Z";
    const at = new Date(ASKED_AT).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const first = (id: string, label: string, digits: string): OwnJoin => ({ id, label, asked_at: ASKED_AT, digits });
    const asks = (label: string) => `${label} asks to open this PC (from Ovis account acct_1, asked at ${at}). Type the six digits ${label} shows (one wrong entry ends this request), or press Enter to finish without: `;
    const after = (text: string) => text.slice(text.indexOf(ADDED_HERE));

    it("handles first join approval, wrong digits retry, Enter skip, early/invalid input, account-list sign-in, timeouts, Ctrl+C, and 404", async () => {
      const ok = await pressing({ pressAfter: 2, joins: (r) => r < 3 ? [] : [first("f1", "Pixel", "482913")], watch: (s, answer) => { if (s.endsWith(asks("Pixel"))) answer("482 913"); } });
      expect([ok.code, after(ok.text), ok.typed, ok.signedOut, ok.signedOutBeforeAdded]).toEqual([0, `${ADDED_HERE}\n${asks("Pixel")}Pixel is let in; it opens this PC in a moment.\n${CLOSING}`, [{ id: "f1", digits: "482913" }], true, true]);

      const dev = { wrong: false };
      const retry = await pressing({
        pressAfter: 1, joins: () => [first(dev.wrong ? "f2" : "f1", "Pixel", dev.wrong ? "555666" : "482913")],
        join: (t) => t.id === "f1" ? ((dev.wrong = true), jsonError("wrong_digits", 409, "Those are not the digits the new device shows; it was not let in.")) : undefined,
        watch: (s, answer) => { if (s.endsWith(asks("Pixel"))) answer(dev.wrong ? "555666" : "111111"); },
      });
      expect([retry.code, retry.typed]).toEqual([0, [{ id: "f1", digits: "111111" }, { id: "f2", digits: "555666" }]]);
      expect(after(retry.text)).toContain(`${asks("Pixel")}That is not the number Pixel shows, so it was not let in. Have Pixel ask again: its request shows here.\n${asks("Pixel")}Pixel is let in; it opens this PC in a moment.\n`);

      const skip = await pressing({ pressAfter: 1, joins: () => [first("f1", "Pixel", "482913")], watch: (s, answer) => { if (s.endsWith(asks("Pixel"))) answer(""); } });
      expect([skip.code, skip.typed, skip.text.endsWith(`${asks("Pixel")}Finished without letting a device in. ${FIRST_JOIN_HINT}${CLOSING}`)]).toEqual([0, [], true]);

      let shown = 0;
      const bad = await pressing({ pressAfter: 1, joins: () => [first("f1", "Pixel", "482913")], watch: (s, answer) => { if (!s.endsWith(asks("Pixel"))) return; shown++; answer(shown === 2 ? "yes" : "482913", shown === 1 ? 0 : 2_000); } });
      expect([bad.code, bad.typed]).toEqual([0, [{ id: "f1", digits: "482913" }]]);
      expect(after(bad.text)).toContain("That line answered nothing: it came before the question could be read. Answer again.\n");
      expect(after(bad.text)).toContain("That line answered nothing: type all six digits Pixel shows, or press Enter by itself to finish without. Answer again.\n");

      const row = { id: "00000000000000c3", label: "Pixel", role: "drive", created_at: ASKED_AT, last_seen_at: null, current: false, via_relay: true, through_account: true };
      for (const used of [{ connection: { route: "relay", relay: TEST_RELAY, rtt_ms: null, since: "2026-11-06T12:01:00.000Z" } }, { last_seen_at: "2026-11-06T00:00:00.000Z" }]) {
        const r = await pressing({ pressAfter: 1, devices: (n) => [n < 3 ? row : { ...row, ...used }], watch: () => {} });
        expect([r.code, after(r.text)]).toEqual([0, `${ADDED_HERE}\nPixel can open this PC now: it got in through your account. ${FIRST_JOIN_HINT}${CLOSING}`]);
      }

      const oldRow = { ...row, last_seen_at: "2026-11-05T00:00:00.000Z" };
      const member = { id: "00000000000000d4", label: "Desk", role: "drive", created_at: ASKED_AT, last_seen_at: ASKED_AT, current: false, via_relay: true, account: "acct_1" };
      const ignored = await pressing({ pressAfter: 1, watch: () => {}, devices: (n) => n < 3 ? [{ ...oldRow, connection: { route: "relay", rtt_ms: 40, since: "2026-11-06T11:00:00.000Z" } }, member] : [oldRow, { ...member, last_seen_at: "2026-11-06T12:05:00.000Z" }] });
      expect([ignored.code, after(ignored.text)]).toEqual([0, `${ADDED_HERE}\nStopped watching after 10 minutes. ${FIRST_JOIN_HINT}${CLOSING}`]);

      const arrived = await pressing({ pressAfter: 1, devices: (n) => n < 3 ? [] : [row], watch: () => {} });
      expect([arrived.code, after(arrived.text)]).toEqual([0, `${ADDED_HERE}\nPixel can open this PC now: it got in through your account. ${FIRST_JOIN_HINT}${CLOSING}`]);

      const quiet = await pressing({ pressAfter: 1, watch: () => {} });
      expect([quiet.code, after(quiet.text)]).toEqual([0, `${ADDED_HERE}\nStopped watching after 10 minutes. ${FIRST_JOIN_HINT}${CLOSING}`]);

      const stopped = await pressing({ pressAfter: 1, joins: () => [first("f1", "Pixel", "482913")], watch: (s, _a, stop) => { if (s.endsWith(asks("Pixel"))) setTimeout(stop, 0); } });
      expect([stopped.code, stopped.typed, stopped.signedOut, stopped.text.endsWith(`${asks("Pixel")}\nStopped. ${FIRST_JOIN_HINT}${CLOSING}`)]).toEqual([0, [], true, true]);

      const noRoute = await pressing({ pressAfter: 1, joins: () => jsonError("not_found", 404), watch: () => {} });
      expect([noRoute.code, noRoute.text.endsWith(`Added. Open old-desktop from My PCs.\n${FIRST_JOIN_HINT}${CLOSING}`)]).toEqual([0, true]);
    });
  });
});

describe("ovis link: --qr scanning and tied codes", () => {
  const PHONE = { id: "00000000000000a1", label: "Hako's iPhone", role: "drive", created_at: "2026-11-06T12:00:30.000Z", last_seen_at: null, current: false, via_relay: true };
  const OLD = { id: "00000000000000b2", label: "Old tablet", role: "drive", created_at: "2026-10-01T09:00:00.000Z", last_seen_at: null, current: false, via_relay: true };
  type Row = Omit<typeof PHONE, "via_relay"> & { via_relay?: true; account?: string; added_by?: string };
  const MEMBER: Row = { ...PHONE, via_relay: true, account: "acct_1" };
  const DIRECT: Row = { id: "00000000000000c3", label: "Tailnet laptop", role: "drive", created_at: "2026-11-06T12:00:40.000Z", last_seen_at: null, current: false };
  const ON = "\x1b[?1049h", OFF = "\x1b[?1049l";
  const FLEET = { OVIS_PREVIEW: "fleet" };
  const NEEDS_TERMINAL = "Adding this PC needs a terminal: the QR code and the code to type are a key to this PC, so they are never written to a pipe, a file or a log. Run ovis add in a terminal (over ssh, run ssh -t).\n";
  const NAMED = "Signed in as Ovis account acct_1 (signed in with GitHub). Press Enter to show the QR code for this account's phone, or press Ctrl+C if that is not your account: ";
  const NOT_SHOWN = "The QR code was not shown, and this PC was not listed in that account. Run ovis add again and sign in with your own account.\n";
  const OUT = "This PC is in no account again. Run ovis add again, and scan the code with a device signed in to the account you signed in to here.\n";
  const OLDER = "The Ovis on this PC is older than this command. Update it in Settings → Updates on this PC before you pair a new device.";
  const UNKNOWN = "The Ovis on this PC no longer knows the code shown (it restarted), so that code does not work. A new one comes when it would have run out.\n";
  const RELAY_DOWN = "This PC's Ovis relay is off or not online just now, so it gave no code. Asking again…\n";
  const joins = (state: { account: string | null; devices: Row[] }, looks: number) => { if (looks === 1) { state.account = "acct_1"; state.devices = [OLD, MEMBER]; } };
  const joinsAt3 = (state: { account: string | null; devices: Row[] }, looks: number) => { if (looks === 3) { state.account = "acct_1"; state.devices = [OLD, MEMBER]; } };
  const phoneAt2 = (state: { devices: Row[] }, looks: number) => { if (looks === 2) state.devices = [OLD, PHONE]; };
  const answerKeep = (line: string, waits = 1) => (text: string, _ty: unknown, answer: (l: string, w?: number) => void) => { if (text.includes("Keep that device?")) answer(line, waits); };

  async function scanning(opts: {
    args?: string[]; isTty?: boolean; terminal?: boolean; size?: () => { rows: number; columns: number };
    plain?: boolean; step?: (pc: { account: string | null; enrolling: boolean; devices: Row[] }, looks: number, elapsed: number, stop: AbortController) => void;
    said?: (text: string, type: (line: string) => void, answer: (line: string, waits?: number) => void, stop: AbortController, begin: (text: string) => void) => void;
    discard?: boolean; cancel?: () => Response; revoke?: (pc: { account: string | null; enrolling: boolean; devices: Row[] }, id: string) => Response | undefined;
    refuse?: (path: string, codes: number) => Response | undefined;
    service?: (req: Request, pass: () => Promise<Response>, at: { pc: ReturnType<typeof identity>; stop: AbortController; now: () => number }) => Promise<Response>;
    settings?: Record<string, string | undefined>; codeApp?: string; confirm?: string | false; ends?: boolean; soon?: boolean;
    tied?: { expect?: { code?: string; offer?: string }; typedId?: string; read?: (id: string, looks: number) => Record<string, unknown> | undefined };
  } = {}) {
    const pc = identity(), time = clock(), service = new FakeAccountService(time.now), keys = createKeyboard(), stop = new AbortController();
    const state = { account: null as string | null, enrolling: false, devices: [OLD] as Row[] };
    let looks = 0, began: number | null = null, approved = false;
    const listedAtName: number[] = [], offers: string[] = [], renewedAt: number[] = [], cancels: unknown[] = [], cancelledAt: number[] = [], reads: unknown[] = [], revoked: string[] = [], named: unknown[] = [];
    const until = new Map<string, number>(), tied = opts.tied;
    const forAccount = (req: Request, expectAcct: string | undefined, id: string) => tied === undefined ? {} : { expect_account: expectAcct ?? req.headers.get("x-ovis-expect-account"), pairing: { id } };
    const local = localPc(async (req, p) => {
      const refusal = opts.refuse?.(p, offers.length);
      if (refusal !== undefined) return refusal;
      if (p === "/api/account/status") { if (began !== null) opts.step?.(state, looks++, time.now() - began, stop); stop.signal.throwIfAborted(); return acctStatus({ account: state.account, enrolling: state.enrolling }); }
      if (p === "/api/relay" && req.method === "GET") return Response.json({ phase: "online", blocked: null });
      if (p === "/api/account/relay-account") { named.push((await req.json() as { account?: unknown }).account); return new Response(null, { status: 204 }); }
      if (p === "/api/relay/link") return Response.json({ url: encodeTestOffer(pc, { name: "old-desktop" }) });
      if (p === "/api/relay/link/close") return Response.json({ ok: true });
      if (p === "/api/devices" && req.method === "GET") return Response.json({ devices: state.devices });
      if (p === "/api/relay/code") return Response.json({ code: `ABCD-EFGH-J${offers.length + 1}`, expires_at: new Date(time.now() + 600_000).toISOString(), server_id: pc.server_id, ...opts.codeApp === undefined ? {} : { app: opts.codeApp }, ...forAccount(req, tied?.expect?.code, tied?.typedId ?? `p${offers.length + 1}`) });
      if (p === "/api/relay/offer") {
        began ??= time.now();
        offers.push(String(100001 + offers.length));
        renewedAt.push(time.now() - began);
        until.set(`p${offers.length}`, time.now() + 600_000);
        return Response.json({ url: encodeTestOffer(pc, { code: offers.at(-1)!, appUrl: opts.settings?.["OVIS_RELAY_APP_URL"] ?? "https://app.ovis.sh" }), expires_at: new Date(time.now() + 600_000).toISOString(), ...forAccount(req, tied?.expect?.offer, `p${offers.length}`) });
      }
      if (p === "/api/relay/offer/keep" && tied !== undefined) {
        const { id } = await req.json() as { id: string };
        reads.push(id);
        return Response.json(tied.read?.(id, looks) ?? (time.now() <= (until.get(id) ?? Infinity) ? { state: "live", id, expect_account: "acct_1", expires_at: new Date(until.get(id) ?? time.now()).toISOString() } : { state: "ended", id, expect_account: "acct_1", ended: { why: "expired", at: new Date(time.now()).toISOString() } }));
      }
      if (p === "/api/devices/pair/cancel") { cancels.push(await req.json()); cancelledAt.push(looks); return opts.cancel?.() ?? Response.json({ ok: true, cancelled: true }); }
      if (p.startsWith("/api/devices/") && req.method === "DELETE") {
        expect([req.headers.get("x-herdr-machine"), req.headers.get("origin")]).toEqual(["1", TEST_ORIGIN]);
        const id = p.slice("/api/devices/".length);
        const revRef = opts.revoke?.(state, id);
        if (revRef !== undefined) return revRef;
        const row = state.devices.find((d) => d.id === id);
        if (!row) return jsonError("not_found", 404, "no such device");
        const unless = req.headers.get("x-ovis-unless-account");
        if (unless !== null && row.account === unless) return jsonError("account_member", 409, "that device is a member of the account by now");
        state.devices = state.devices.filter((d) => d !== row);
        if (row.account !== undefined && !state.devices.some((d) => d.account === row.account)) state.account = null;
        revoked.push(id);
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const out: string[] = [];
    const code = await link([...opts.plain ? [] : ["--qr"], ...opts.args ?? []], {
      origin: TEST_ORIGIN, headers: {}, fetch: local.fetch, now: time.now, wait: time.wait, signal: stop.signal,
      accountService: TEST_SERVICE, lines: keys.lines, terminal: opts.terminal ?? true, isTty: opts.isTty ?? true,
      ...opts.size ? { size: opts.size } : {}, ...opts.discard ? { discard: keys.discard } : {}, ...linkSettings(opts.settings ?? {}),
      serviceFetch: (i, init) => { const req = new Request(i, init); return opts.service ? opts.service(req, () => service.fetch(req), { pc, stop, now: time.now }) : service.fetch(req); },
      out: (text) => {
        out.push(text);
        if (!approved && approveDeviceFromText(service, text, "acct_1")) approved = true;
        if (text.includes("Press Enter to show the QR code")) {
          listedAtName.push(service.pcs("acct_1").length);
          const early = opts.soon === true && listedAtName.length === 1;
          if (!early) time.pass(2_000);
          if (opts.confirm !== false) keys.type(early ? "" : opts.confirm ?? "");
          if (opts.ends) keys.end();
        }
        const later = (line: string, w: number): void => time.after(() => { if (w <= 1) keys.type(line); else later(line, w - 1); });
        opts.said?.(text, keys.type, (line, w = 1) => later(line, w), stop, keys.begin);
      },
    });
    return { code, out, text: out.join(""), offers, renewedAt, cancels, cancelledAt, reads, revoked, named, service, pc, time, paths: local.calls.map((c) => `${c.method} ${c.path}`), calls: local.calls, listedAtName, looks: () => looks, discards: keys.discards };
  }

  it("handles --qr, fallback from one-press, through_account devices, non-TTY/--print, and fleet preview", async () => {
    const r = await scanning({ step: joinsAt3 });
    expect([r.code, r.offers, r.cancels, r.paths.includes("POST /api/account/one-press"), r.paths.includes("GET /api/relay/pairings"), r.service.pcs("acct_1").map((e) => e.server_id)]).toEqual([0, ["100001"], [{ code: "100001" }], false, false, [r.pc.server_id]]);
    const order = ["POST /api/relay/link", "POST /api/relay/link/close", "GET /api/devices", "POST /api/relay/code", "POST /api/relay/offer"].map((c) => r.paths.indexOf(c));
    expect([order, order[0]! > -1, r.paths.lastIndexOf("GET /api/relay") < order[3]!]).toEqual([[...order].sort((a, b) => a - b), true, true]);
    for (const s of ["Scan this QR code with a device that is signed in to this Ovis account. It adds this PC to the account; there is no number to type.", "Code to type: ABCD-EFGH-J1   (works once, expires in 10:00)", r.pc.server_id.match(/.{4}/g)!.join(" "), "Anyone who can read this screen can pair with this PC while the code is shown."]) expect(r.text).toContain(s);
    const drawn = r.out.find((l) => l.includes("Scan this QR code"))!;
    expectQrCode(drawn);
    expect([drawn.startsWith(`${ON}\x1b[2J\x1b[H`), r.out.slice(r.out.indexOf(drawn) + 1)]).toEqual([true, [OFF, "This PC is in your account (acct_1), added by Hako's iPhone: every device of your account can use it.\n" + CLOSING]]);

    // fallback from plain without one-press and owner_only
    const fb = await scanning({ plain: true, step: joinsAt3 });
    expect([fb.code, fb.calls.filter((c) => c.path === "/api/account/one-press").map((c) => c.body), fb.text.includes("The Ovis on this PC cannot take an Add pressed on your phone (its Step 2 is off, or it is older), so a device of your account adds it by scanning a QR code.\n")]).toEqual([0, ["{}"], true]);
    const ownerOnly = await scanning({ plain: true, refuse: (p) => p === "/api/account/one-press" ? jsonError("owner_only", 403, "Add this PC to your account on this PC itself.") : undefined, step: joinsAt3 });
    expect([ownerOnly.code, ownerOnly.text.includes("The Ovis on this PC does not count this terminal as the PC itself, so it cannot take an Add pressed on your phone from here: a device of your account adds it by scanning a QR code.\n")]).toEqual([0, true]);

    // through_account left alone
    const joined = await scanning({ step: (s, l) => { if (l === 3) { s.account = "acct_1"; s.devices = [OLD, MEMBER, { id: "00000000000000d4", label: "Pixel", role: "drive", created_at: "2026-11-06T12:00:50.000Z", last_seen_at: null, current: false, via_relay: true, through_account: true } as Row]; } } });
    expect([joined.code, joined.revoked, joined.paths.some((p) => p.startsWith("DELETE /api/devices/"))]).toEqual([0, [], false]);

    // non-TTY / --print
    const refTty = await scanning({ isTty: false });
    expect([refTty.code, refTty.text, refTty.paths]).toEqual([1, "The QR code is a key to this PC. Run this in a terminal, or pass --print to write it anyway.\n", ["GET /api/account/status"]]);
    for (const isTty of [false, true]) {
      const p = await scanning({ isTty, args: ["--print"], step: joins });
      expect([p.code, p.text.includes("\x1b"), p.cancels]).toEqual([0, false, [{ code: "100001" }]]);
      expectQrCode(p.text);
    }

    // fleet preview: non-TTY refused, Enter confirm, declined, EOF, no discard / soon, wrapper names, mergeEnvLayers
    for (const [args, isTty, terminal] of [[[], false, true], [["--print"], false, true], [[], true, false], [["--print"], true, false], [["--print"], false, false]] as const) {
      const ref = await scanning({ settings: FLEET, args: [...args], isTty, terminal, discard: true, step: joins });
      expect([args, ref.code, ref.text, ref.paths, ref.offers, ref.service.pcs("acct_1")]).toEqual([args, 1, NEEDS_TERMINAL, ["GET /api/account/status"], [], []]);
    }
    expect(await scanning({ settings: { OVIS_PREVIEW: "other, fleet" }, args: ["--print"], isTty: false, discard: true, step: joins })).toMatchObject({ code: 1, text: NEEDS_TERMINAL });

    const shown = await scanning({ settings: FLEET, discard: true, step: joins });
    const at = shown.out.indexOf(NAMED);
    expect([shown.code, at > -1, shown.listedAtName, shown.offers, shown.out.slice(0, at).some((t) => t.includes("Scan this QR code"))]).toEqual([0, true, [0], ["100001"], false]);
    expect(shown.out.slice(at + 1)).toContain(`     This PC is listed in that account as ${shown.service.pcs("acct_1")[0]?.label}.\n`);
    expectQrCode(shown.out.find((t) => t.includes("Scan this QR code"))!);

    const flPrint = await scanning({ settings: FLEET, args: ["--print"], discard: true, step: joins });
    expect([flPrint.code, flPrint.out.includes(NAMED), flPrint.text.includes("\x1b")]).toEqual([0, true, false]);
    for (const line of ["no", "y", " x "]) {
      const d = await scanning({ settings: FLEET, discard: true, confirm: line, step: joins });
      expect([line, d.code, d.out.at(-1), d.offers, d.paths.filter((p) => p.includes("/api/relay/")), d.service.pcs("acct_1")]).toEqual([line, 1, NOT_SHOWN, [], [], []]);
    }
    const eof = await scanning({ settings: FLEET, discard: true, confirm: false, ends: true, step: joins });
    expect([eof.code, eof.out.slice(-2), eof.offers, eof.service.pcs("acct_1")]).toEqual([1, ["\n", NOT_SHOWN], [], []]);

    const again = (why: string) => `That line answered nothing: ${why} Answer again.\n${NAMED}`;
    const held = await scanning({ settings: FLEET, step: joins });
    expect([held.code, held.offers, held.out.filter((t) => t.includes("answered nothing"))]).toEqual([0, ["100001"], [again("this terminal's input could not be emptied as the question showed, so it may have been typed before it.")]]);
    const soon = await scanning({ settings: FLEET, discard: true, soon: true, step: joins });
    expect([soon.code, soon.offers, soon.out.filter((t) => t.includes("answered nothing"))]).toEqual([0, ["100001"], [again("it came before the question could be read.")]]);

    const ownApp = await scanning({ isTty: false, args: ["--print"], discard: true, confirm: "no", step: joins, codeApp: "https://app.example.test" });
    expect([ownApp.code, ownApp.text.includes("Or, on that device, open app.example.test, choose Pair with a code and type it.\n")]).toEqual([0, true]);

    const WRAPPER_NAMES = { OVIS_RELAY_APP_URL: "https://app.example.test:17541", OVIS_CLI_NAME: "/opt/wrapper/bin/ovis-wrapper" };
    const approving = (settings: Record<string, string | undefined>) => scanning({ args: ["--approve"], settings, said: (t, _ty, _a, stop) => { if (t.includes("choose Add on")) stop.abort(); } });
    for (const names of [{}, WRAPPER_NAMES]) {
      for (const v of [undefined, "", "fleets", "no-fleet"]) {
        const p = await scanning({ settings: { ...names, OVIS_PREVIEW: v }, isTty: false, args: ["--print"], discard: true, confirm: "no", step: joins });
        expect([v, p.code, p.text.includes("\x1b"), p.text.includes("Press Enter"), p.text.includes("Or, on that device, open app.ovis.sh, choose Pair with a code and type it.\n"), p.offers]).toEqual([v, 0, false, false, true, ["100001"]]);
      }
      expect((await scanning({ settings: names, isTty: false, terminal: false, args: ["--print"], step: joins })).code).toBe(0);
      const plain = await scanning({ settings: names, discard: true, confirm: "no", step: joins });
      expect([plain.code, plain.text.includes("Press Enter"), plain.listedAtName]).toEqual([0, false, []]);
      expect((await scanning({ settings: names, isTty: false, step: joins })).code).toBe(1);
      expect((await scanning({ settings: names })).out.slice(-2)).toEqual(["The code and the QR code no longer work.\n", "Stopped after 30 minutes. Run ovis add again.\n"]);
      const appr = await approving(names);
      expect([appr.text.includes("(the Ovis app or app.ovis.sh), choose Add on"), appr.text.includes("If it shows Join there instead, choose Join, then Ask to join or Type the number.")]).toEqual([true, true]);
    }
    const flWrap = await scanning({ settings: { ...WRAPPER_NAMES, ...FLEET } });
    expect([/open (\S+), choose Pair with a code/.exec(flWrap.text)?.[1], flWrap.text.includes("/opt/wrapper/bin/ovis-wrapper add again"), flWrap.text.includes("app.ovis.sh")]).toEqual(["app.example.test:17541", true, false]);
    expect(flWrap.text).not.toMatch(/(^|[\s(`])ovis (add|link|pair|status|login)\b/m);
    expect((await scanning({ settings: { ...WRAPPER_NAMES, ...FLEET }, isTty: false })).text).toContain("Run /opt/wrapper/bin/ovis-wrapper add in a terminal");
    expect((await approving({ ...WRAPPER_NAMES, ...FLEET })).text).toContain("(the Ovis app or app.example.test:17541), choose Add on");

    for (const env of [{}, { OVIS_PREVIEW: "other" }]) {
      const n = await scanning({ settings: mergeEnvLayers([env, FLEET]), discard: true, confirm: "no", step: joins });
      expect([n.out.includes(NAMED), n.code, n.out.at(-1), n.offers]).toEqual([true, 1, NOT_SHOWN, []]);
      expect(await scanning({ settings: mergeEnvLayers([env, FLEET]), args: ["--print"], isTty: false, step: joins })).toMatchObject({ code: 1, text: NEEDS_TERMINAL });
    }
    expect(await scanning({ settings: mergeEnvLayers([FLEET, { OVIS_PREVIEW: "" }]), discard: true, confirm: "no", step: joins })).toMatchObject({ code: 0, listedAtName: [], offers: ["100001"] });
  }, 60_000);

  it("handles 3-code limit, Ctrl+C, errors, directory_full, enrolling, and another account's takeover/cleanup", async () => {
    const max3 = await scanning();
    expect([max3.code, max3.offers, max3.text.includes("ABCD-EFGH-J3"), max3.out.filter((l) => l.includes(ON)).length, max3.out.filter((l) => l.startsWith("\x1b[2J\x1b[H")).length, max3.out.slice(-3), max3.cancels, max3.time.waits.filter((m) => m === 2_000).length]).toEqual([1, ["100001", "100002", "100003"], true, 1, 2, [OFF, "The code and the QR code no longer work.\n", "Stopped after 30 minutes. Run ovis add again.\n"], [{ code: "100003" }], 900]);

    const quietC = await scanning({ step: (_s, l, _e, stop) => { if (l === 2) stop.abort(); } });
    expect([quietC.code, quietC.out.slice(-3), quietC.cancels]).toEqual([1, [OFF, "The code and the QR code no longer work.\n", "Stopped. Run ovis add again to add this PC.\n"], [{ code: "100001" }]]);
    const lateC = await scanning({ step: (s, l, _e, stop) => { if (l === 2) { s.devices = [OLD, PHONE]; stop.abort(); } } });
    expect([lateC.revoked, lateC.out.at(-1), lateC.paths.lastIndexOf("POST /api/devices/pair/cancel") < lateC.paths.indexOf(`DELETE /api/devices/${PHONE.id}`)]).toEqual([[PHONE.id], "Stopped. Run ovis add again to add this PC. Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.\n", true]);
    const stuckC = await scanning({ step: (s, l, _e, stop) => { if (l === 2) { s.devices = [OLD, PHONE]; stop.abort(); } }, revoke: () => jsonError("read_only", 403, "this device can only watch") });
    expect(stuckC.out.at(-1)).toBe("Stopped. Run ovis add again to add this PC. Hako's iPhone could not be removed (/api/devices/00000000000000a1: this device can only watch): revoke it in Settings → PCs & devices on this PC.\n");

    const cancelFail = await scanning({ refuse: (p, c) => p === "/api/account/status" && c > 0 ? jsonError("internal_error", 500, "internal error (y)") : undefined, cancel: () => jsonError("internal_error", 500, "internal error (x)") });
    expect([cancelFail.code, cancelFail.cancels, cancelFail.out.slice(-3, -1), cancelFail.out.at(-1)?.includes("Could not link this PC")]).toEqual([1, [{ code: "100001" }], [OFF, "Taking the code back was not confirmed (/api/devices/pair/cancel: internal error (x)): it may work until it runs out.\n"], true]);

    const put409 = (code: string) => scanning({ service: async (req, pass) => new URL(req.url).pathname.startsWith("/v1/pcs/") && req.method === "PUT" ? jsonError(code, 409, "no room") : pass() });
    const full = await put409("directory_full");
    expect([full.code, full.out.at(-1)?.startsWith("Could not link this PC: "), full.out.at(-1)?.includes("ovis add again"), full.text.includes("directory_full")]).toEqual([1, true, true, false]);
    const conf = await put409("conflict");
    expect([conf.code, conf.out.at(-1)]).toEqual([1, "Could not link this PC: The account service answered 409 (conflict)\n"]);

    const enr = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 4) { s.account = "acct_1"; s.enrolling = true; s.devices = [OLD, MEMBER]; } if (l === 400) s.enrolling = false; } });
    expect([enr.code, enr.offers, enr.cancels, enr.out.slice(-4)]).toEqual([0, ["100001"], [{ code: "100001" }], [OFF, "Hako's iPhone paired with this PC. Waiting for it to add this PC to your account…\n", "Added by Hako's iPhone. Bringing in your account's other devices…\n", "This PC is in your account (acct_1), added by Hako's iPhone: every device of your account can use it.\n" + CLOSING]]);

    // another account takeover: immediate, during prompt, cascade, before-run/stuck/unread/blind, stray cap, switches to acct_1
    const mallory = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, label: "\x1b[2JMallory", account: "acct_2" }]; } } });
    expect([mallory.code, mallory.revoked, mallory.out.at(-1), mallory.text.includes("Keep"), mallory.cancels, mallory.named.filter((a) => a !== "acct_1"), mallory.service.pcs("acct_1").map((e) => e.server_id)]).toEqual([1, [PHONE.id], `This PC joined another Ovis account (acct_2), added by [2JMallory, not the one you signed in to (acct_1). [2JMallory paired with this PC since the code was shown and was removed. ${OUT}`, false, [{ code: "100001" }], [], [mallory.pc.server_id]]);

    const afterPrompt = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 14) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; } } });
    expect([afterPrompt.code, afterPrompt.revoked, afterPrompt.named.filter((a) => a !== "acct_1"), afterPrompt.out.slice(-2)]).toEqual([1, [PHONE.id], [], ["Hako's iPhone paired with this PC but has not added this PC to an account yet, so this PC is in no account. Keep that device? Type keep to keep it, or press Enter to remove it: ", `\nThis PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone paired with this PC since the code was shown and was removed. ${OUT}`]]);

    const TABLET: Row = { id: "00000000000000e5", label: "Mallory's tablet", role: "drive", created_at: "2026-11-06T12:00:45.000Z", last_seen_at: null, current: false, via_relay: true, account: "acct_2", added_by: PHONE.id };
    const LAPTOP: Row = { ...TABLET, id: "00000000000000f6", label: "Mallory's laptop", created_at: "2026-11-06T12:00:50.000Z" };
    const cascade = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }, TABLET]; } }, revoke: (s, id) => { if (id === PHONE.id) s.devices = [...s.devices, LAPTOP]; return undefined; } });
    expect([cascade.code, cascade.revoked, cascade.out.at(-1)]).toEqual([1, [PHONE.id, TABLET.id, LAPTOP.id], `This PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone, Mallory's tablet, Mallory's laptop paired with this PC since the code was shown and were removed. ${OUT}`]);

    const before = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [{ ...OLD, account: "acct_2" }, { ...PHONE, account: "acct_2", added_by: OLD.id }]; } } });
    expect([before.code, before.revoked, before.service.pcs("acct_1"), before.named.filter((a) => a !== "acct_1"), before.out.at(-1)]).toEqual([1, [PHONE.id], [], [], "This PC joined another Ovis account (acct_2), added by Old tablet, not the one you signed in to (acct_1). Hako's iPhone paired with this PC since the code was shown and was removed. This PC is still in that account, by Old tablet, paired before this run. It was taken off the list of the account you signed in to. If that account is not yours, open Settings → PCs & devices on this PC and choose Revoke all.\n"]);

    const stuck2 = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; } }, revoke: () => jsonError("read_only", 403, "this device can only watch") });
    expect([stuck2.code, stuck2.out.at(-1)]).toEqual([1, "This PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone could not be removed (/api/devices/00000000000000a1: this device can only watch): revoke it in Settings → PCs & devices on this PC. This PC is still in that account. It was taken off the list of the account you signed in to. If that account is not yours, open Settings → PCs & devices on this PC and choose Revoke all.\n"]);

    let gone = false, cut = false, again = 0, came = 0;
    const unread = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; } }, revoke: () => { gone = true; return undefined; }, refuse: (p) => gone && p === "/api/account/status" ? jsonError("internal_error", 500, "internal error (y)") : undefined });
    expect([unread.code, unread.revoked, unread.service.pcs("acct_1").length, unread.out.at(-1)]).toEqual([1, [PHONE.id], 1, "This PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone paired with this PC since the code was shown and was removed. What is paired with this PC now could not be read (/api/account/status: internal error (y)): devices of that account may still be paired. Open Settings → PCs & devices on this PC and choose Revoke all if that account is not yours.\n"]);

    const blind = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; } }, revoke: () => { cut = true; return undefined; }, refuse: (p) => { if (cut && p === "/api/devices") { again++; throw new TypeError("connection refused"); } return undefined; } });
    expect([blind.code, blind.revoked, again, blind.out.at(-1)]).toEqual([1, [PHONE.id], 3, "This PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone paired with this PC since the code was shown and was removed. What is paired with this PC now could not be read (/api/devices: the Ovis on this PC did not answer (connection refused)): devices of that account may still be paired. Open Settings → PCs & devices on this PC and choose Revoke all if that account is not yours.\n"]);

    const stray = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; } }, revoke: (s) => { came++; s.devices = [...s.devices, { ...DIRECT, id: `00000000000000d${came}`, label: `Stray ${came}` }]; return undefined; } });
    expect([stray.code, stray.revoked, stray.named.filter((a) => a !== "acct_1"), stray.out.at(-1)]).toEqual([1, [PHONE.id, "00000000000000d1", "00000000000000d2", "00000000000000d3"], [], "This PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone, Stray 1, Stray 2, Stray 3 paired with this PC since the code was shown and were removed. This PC is in no account again, but more devices paired with it while these were removed, and one may still be paired. Open Settings → PCs & devices on this PC and revoke any device there that is not yours, then run ovis add again.\n"]);

    const switched = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; } if (l === 3) { s.account = "acct_1"; s.devices = [{ ...OLD, account: "acct_1" }]; } } });
    expect([switched.code, switched.revoked, switched.out.slice(-2)]).toEqual([0, [PHONE.id], ["This PC joined another Ovis account (acct_2), added by Hako's iPhone, not the one you signed in to (acct_1). Hako's iPhone paired with this PC since the code was shown and was removed.\n", "This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING]]);
  }, 60_000);

  it("handles unlinked device keep/remove prompts, dwell, question changes, adder attribution, and removals", async () => {
    const rem = await scanning({ step: phoneAt2, said: answerKeep("n") });
    expect([rem.code, rem.revoked, rem.offers, rem.time.waits.length >= 11 && rem.time.waits.length < 15, rem.out.slice(-5)]).toEqual([1, [PHONE.id], ["100001"], true, [OFF, "Hako's iPhone paired with this PC. Waiting for it to add this PC to your account…\n", "Hako's iPhone paired with this PC but has not added this PC to an account yet, so this PC is in no account. Keep that device? Type keep to keep it, or press Enter to remove it: ", "Removed.\n", "Sign in on that device, then run ovis add again.\n"]]);

    for (const typed of ["keep", " KEEP ", "ｋｅｅｐ\u3000"]) {
      const k = await scanning({ step: phoneAt2, said: answerKeep(typed) });
      expect([typed, k.code, k.revoked, k.out.includes("Kept.\n")]).toEqual([typed, 1, [], true]);
    }
    for (const typed of ["y", "Y", "yes", "kee", "keep it", "k", "ｙ"]) {
      const r = await scanning({ step: phoneAt2, said: answerKeep(typed, 2) });
      expect([typed, r.code, r.out.includes("Kept.\n"), r.revoked, r.out.includes("Only the word keep keeps it, not y.\n")]).toEqual([typed, 1, false, [PHONE.id], /^y(es)?$|^ｙ$/i.test(typed)]);
    }

    const ahead = await scanning({ discard: true, step: phoneAt2, said: (t, _ty, answer, _s, begin) => { if (t.includes("Signed in.")) begin("keep"); if (t.includes("Keep that device?")) answer("", 2); } });
    expect([ahead.out.includes("Kept.\n"), ahead.revoked, ahead.discards()]).toEqual([false, [PHONE.id], 1]);
    const under = await scanning({ discard: true, step: phoneAt2, said: answerKeep("keep", 2) });
    expect([under.out.includes("Kept.\n"), under.revoked]).toEqual([true, []]);

    let asked = false;
    const dwell = await scanning({ step: phoneAt2, said: (t, type, answer) => { if (t.includes("Signed in.")) type("y"); if (t.includes("Keep that device?") && !asked) { asked = true; type("y"); } if (t.includes("answered nothing")) answer("n"); } });
    expect([dwell.out.filter((l) => l.includes("answered nothing")), dwell.out.slice(-2), dwell.revoked]).toEqual([["That line answered nothing: it came before the question could be read. Answer again.\n"], ["Removed.\n", "Sign in on that device, then run ovis add again.\n"], [PHONE.id]]);

    // question changed while waiting
    const owner: Row = { ...OLD, account: "acct_1" };
    const HELD = "That line answered nothing: the question changed while it may have been typed. Answer again for the question shown now.\n";
    const NEXT = "Hako's iPhone paired with this PC while the code was shown and is not in your account. Keep that device? Type keep to keep it, or press Enter to remove it: ";
    const changeStep = (s: { account: string | null; devices: Row[] }, l: number) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 14) { s.account = "acct_1"; s.devices = [owner, PHONE]; } };
    for (const looksLater of [1, 2]) {
      let shows = 0;
      const r = await scanning({ step: changeStep, said: (t, _ty, answer) => { if (t === NEXT) answer(++shows === 1 ? "keep" : "", looksLater); } });
      expect([r.code, r.revoked, r.out.includes("Kept.\n"), r.out.slice(-6)]).toEqual([0, [PHONE.id], false, ["\n", NEXT, HELD, NEXT, "Removed.\n", "This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING]]);
    }
    let sKeep = 0;
    const keptAfter = await scanning({ step: changeStep, said: (t, _ty, answer) => { if (t === NEXT) answer(++sKeep === 1 ? "" : "keep"); } });
    expect([keptAfter.revoked, keptAfter.out.slice(-4)]).toEqual([[], [HELD, NEXT, "Kept.\n", "This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING]]);

    let sOther = 0;
    const otherDev = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 14) { s.account = "acct_1"; s.enrolling = true; s.devices = [OLD, MEMBER]; } if (l === 16) s.devices = [OLD, MEMBER, DIRECT]; if (l === 30) s.enrolling = false; }, said: (t, _ty, answer) => { if (t.includes("Tailnet laptop paired with this PC while the code was shown")) answer(++sOther === 1 ? "keep" : ""); } });
    expect([otherDev.code, otherDev.revoked, otherDev.out.includes("Kept.\n"), otherDev.out.filter((l) => l.includes("answered nothing"))]).toEqual([0, [DIRECT.id], false, [HELD]]);

    let typeNow: (l: string) => void = () => {}, sRace = 0;
    const goneLine = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 14) { typeNow("y"); s.account = "acct_1"; s.devices = [owner, PHONE]; } }, said: (t, type, answer) => { typeNow = type; if (t === NEXT) answer(++sRace === 1 ? "keep" : "n"); } });
    expect([goneLine.revoked, goneLine.out.includes("Kept.\n"), goneLine.out.filter((l) => l.includes("answered nothing"))]).toEqual([[PHONE.id], false, ["That line answered nothing: its question is no longer asked.\n", HELD]]);

    let typeNow2: (l: string) => void = () => {}, ans2 = false, j2 = false, sRace2 = 0;
    const sameLook = await scanning({
      step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (ans2 && !j2) { j2 = true; typeNow2(""); s.account = "acct_1"; s.devices = [owner, PHONE]; } },
      said: (t, type, answer) => { typeNow2 = type; if (t.includes("so this PC is in no account. Keep that device?")) { ans2 = true; answer("keep"); } if (t === NEXT && ++sRace2 === 1) answer("keep", 2); if (t === HELD) answer("", 3); },
    });
    expect([sameLook.code, sameLook.revoked, sameLook.out.includes("Kept.\n"), sameLook.out.filter((l) => l.includes("answered nothing"))]).toEqual([0, [PHONE.id], false, ["That line answered nothing: its question is no longer asked.\n", HELD]]);

    // non-terminal removal, drops question when links itself, adder attribution, race on removal, post-removal re-look
    const piped = await scanning({ terminal: false, step: phoneAt2 });
    expect([piped.code, piped.revoked, piped.out.slice(-3)]).toEqual([1, [PHONE.id], ["\nNo answer can be typed here, so it is not kept.\n", "Removed.\n", "Sign in on that device, then run ovis add again.\n"]]);
    const pipedFail = await scanning({ terminal: false, step: phoneAt2, revoke: () => jsonError("read_only", 403, "this device can only watch") });
    expect(pipedFail.out.at(-2)).toBe("Hako's iPhone could not be removed (/api/devices/00000000000000a1: this device can only watch): revoke it in Settings → PCs & devices on this PC.\n");

    const selfLink = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 14) { s.account = "acct_1"; s.devices = [OLD, MEMBER]; } } });
    expect([selfLink.code, selfLink.revoked, selfLink.out.at(-1)]).toEqual([0, [], "\nThis PC is in your account (acct_1), added by Hako's iPhone: every device of your account can use it.\n" + CLOSING]);

    const soonAdd = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 4) { s.account = "acct_1"; s.devices = [owner, PHONE]; } }, said: answerKeep("") });
    expect([soonAdd.code, soonAdd.revoked, soonAdd.offers, soonAdd.out.slice(-5)]).toEqual([0, [PHONE.id], ["100001"], [OFF, "Hako's iPhone paired with this PC. Waiting for it to add this PC to your account…\n", NEXT, "Removed.\n", "This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING]]);
    const waitAdd = await scanning({ step: changeStep, said: (t, _ty, answer) => { if (t.includes("is not in your account. Keep that device?")) answer("n"); } });
    expect([waitAdd.revoked, waitAdd.out.slice(-7)]).toEqual([[PHONE.id], ["Hako's iPhone paired with this PC but has not added this PC to an account yet, so this PC is in no account. Keep that device? Type keep to keep it, or press Enter to remove it: ", "\n", NEXT, HELD, NEXT, "Removed.\n", "This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING]]);
    const stuckAdd = await scanning({ terminal: false, step: (s, l) => { if (l === 2) { s.account = "acct_1"; s.devices = [owner, PHONE]; } }, revoke: () => jsonError("read_only", 403, "this device can only watch") });
    expect([stuckAdd.code, stuckAdd.text.includes("Hako's iPhone could not be removed"), stuckAdd.text.includes("added by Hako's iPhone")]).toEqual([1, true, false]);
    const untoldAdd = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_1"; s.devices = [OLD, PHONE]; } }, said: answerKeep("keep") });
    expect(untoldAdd.out.slice(-2)).toEqual(["Kept.\n", "This PC is in your account (acct_1): every device of your account can use it.\n" + CLOSING]);

    const BARE: Row = { id: "00000000000000d4", label: "Hako's MacBook", role: "drive", created_at: "2026-11-06T12:00:50.000Z", last_seen_at: null, current: false, via_relay: true, account: "acct_1" };
    const brought = await scanning({ step: (s, l) => { if (l === 3) { s.account = "acct_1"; s.enrolling = true; s.devices = [OLD, MEMBER, { ...BARE, added_by: PHONE.id }]; } if (l === 5) s.enrolling = false; } });
    expect([brought.code, brought.out.slice(-2)]).toEqual([0, ["Added by Hako's iPhone. Bringing in your account's other devices…\n", "This PC is in your account (acct_1), added by Hako's iPhone: every device of your account can use it.\n" + CLOSING]]);
    expect((await scanning({ step: (s, l) => { if (l === 3) { s.account = "acct_1"; s.devices = [owner, { ...BARE, added_by: OLD.id }]; } } })).out.at(-1)).toBe("This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING);
    expect((await scanning({ step: (s, l) => { if (l === 3) { s.account = "acct_1"; s.devices = [OLD, MEMBER, BARE]; } } })).out.at(-1)).toBe("This PC is in your account (acct_1): every device of your account can use it.\n" + CLOSING);

    const raceKeep = await scanning({ step: phoneAt2, said: answerKeep(""), revoke: (s) => { s.account = "acct_1"; s.devices = [OLD, MEMBER]; return undefined; } });
    expect([raceKeep.code, raceKeep.revoked, raceKeep.out.slice(-2)]).toEqual([0, [], ["Hako's iPhone is in your account by now, so it stays.\n", "This PC is in your account (acct_1), added by Hako's iPhone: every device of your account can use it.\n" + CLOSING]]);
    let pcRef: { account: string | null; devices: Row[] } | null = null, asked2 = false;
    const sameLookKeep = await scanning({ step: (s, l) => { pcRef = s; if (l === 2) s.devices = [OLD, PHONE]; }, said: (t, _ty, answer) => { if (t.includes("Keep that device?")) { asked2 = true; answer(""); } }, refuse: (p) => { if (asked2 && p === "/api/devices") { pcRef!.account = "acct_1"; pcRef!.devices = [OLD, MEMBER]; } return undefined; } });
    expect([sameLookKeep.code, sameLookKeep.paths.filter((c) => c.startsWith("DELETE ")), sameLookKeep.out.slice(-2)]).toEqual([0, [], ["That line answered nothing: its question is no longer asked.\n", "This PC is in your account (acct_1), added by Hako's iPhone: every device of your account can use it.\n" + CLOSING]]);

    // post-removal re-look
    const LAP2: Row = { id: "00000000000000e5", label: "Mallory's laptop", role: "drive", created_at: "2026-11-06T12:00:50.000Z", last_seen_at: null, current: false, via_relay: true, account: "acct_2", added_by: PHONE.id };
    const rElse = await scanning({ step: phoneAt2, said: answerKeep(""), revoke: (s, id) => { if (id === PHONE.id) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }, LAP2]; } return undefined; } });
    expect([rElse.code, rElse.revoked, rElse.out.slice(-2)]).toEqual([1, [PHONE.id, LAP2.id], ["Removed.\n", `This PC joined another Ovis account (acct_2), not the one you signed in to (acct_1). Mallory's laptop paired with this PC since the code was shown and was removed. ${OUT}`]]);
    const rBet = await scanning({ step: (s, l) => { if (l === 2) { s.account = "acct_1"; s.devices = [owner, PHONE]; } }, said: answerKeep(""), revoke: (s, id) => { if (id === PHONE.id) s.devices = [...s.devices, DIRECT]; return undefined; } });
    expect([rBet.code, rBet.revoked, rBet.out.slice(-4)]).toEqual([0, [PHONE.id, DIRECT.id], ["Removed.\n", "Tailnet laptop paired with this PC while the code was shown and is not in your account. Keep that device? Type keep to keep it, or press Enter to remove it: ", "Removed.\n", "This PC is in your account (acct_1), added by Old tablet: every device of your account can use it.\n" + CLOSING]]);
    const rMore = await scanning({ step: phoneAt2, said: answerKeep(""), revoke: (s, id) => { if (id === PHONE.id) s.devices = [...s.devices, DIRECT]; return undefined; } });
    expect([rMore.code, rMore.revoked, rMore.out.slice(-5)]).toEqual([1, [PHONE.id, DIRECT.id], ["Removed.\n", "Tailnet laptop paired with this PC at its own address, not through the relay.\n", "Tailnet laptop paired with this PC while the code was shown and is not in your account. Keep that device? Type keep to keep it, or press Enter to remove it: ", "Removed.\n", "This PC is in no account yet. Run ovis add again.\n"]]);
  }, 90_000);

  it("handles code_unavailable, direct devices, abort/timeout/error cleanup, server hiccups, and terminal resize", async () => {
    const noCode = await scanning({ refuse: (p) => p === "/api/relay/code" ? jsonError("code_unavailable", 409, "Pairing with a typed code works through Ovis's relay only; scan the QR code instead.") : undefined, step: joins });
    expect([noCode.code, noCode.text.includes("No code to type this time (Pairing with a typed code works through Ovis's relay only; scan the QR code instead.)."), noCode.text.includes("/api/relay/code"), noCode.cancels, noCode.offers]).toEqual([0, true, false, [{ code: "100001" }], ["100001"]]);
    const ord = ["POST /api/relay/code", "POST /api/relay/offer", "POST /api/devices/pair/cancel"].map((c) => noCode.paths.indexOf(c));
    expect(ord).toEqual([...ord].sort((a, b) => a - b));

    const dirN = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, DIRECT]; }, said: answerKeep("n") });
    expect([dirN.code, dirN.offers, dirN.cancels, dirN.revoked, dirN.out.slice(-5)]).toEqual([1, ["100001"], [{ code: "100001" }], [DIRECT.id], [OFF, "Tailnet laptop paired with this PC at its own address, not through the relay.\n", "Tailnet laptop paired with this PC while the code was shown and is not in your account. Keep that device? Type keep to keep it, or press Enter to remove it: ", "Removed.\n", "This PC is in no account yet. Run ovis add again.\n"]]);
    const dirIgn = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, DIRECT]; } });
    expect([dirIgn.offers, dirIgn.revoked, dirIgn.time.waits.filter((m) => m === 2_000).length, dirIgn.out.slice(-3)]).toEqual([["100001"], [DIRECT.id], 900, ["\nNo answer came in time, so it is not kept.\n", "Removed.\n", "This PC is in no account yet. Run ovis add again.\n"]]);

    // server silent near renewal
    let stRef: { devices: Row[] } | null = null, late = false, silent = 0;
    const sil = await scanning({ step: (s, _l, e) => { stRef = s; late = e >= 598_000; }, refuse: (p) => { if (!late || p !== "/api/account/status") return undefined; stRef!.devices = [OLD, PHONE]; if (++silent <= 3) throw new TypeError("connection refused"); return undefined; }, said: answerKeep("n") });
    expect([sil.code, silent > 3, sil.offers, sil.revoked, sil.out.includes("Hako's iPhone paired with this PC. Waiting for it to add this PC to your account…\n")]).toEqual([1, true, ["100001"], [PHONE.id], true]);

    // Ctrl+C / abort at question, early wait, 2 devices, kept stays, /api/devices errors on abort, write EIO, PUT abort, 30m timeout, 500 error
    const abQ = await scanning({ step: phoneAt2, said: (t, _ty, _a, stop) => { if (t.includes("Keep that device?")) stop.abort(); } });
    expect([abQ.code, abQ.revoked, abQ.text.includes("not kept"), abQ.out.at(-1)]).toEqual([1, [PHONE.id], false, "\nStopped. Run ovis add again to add this PC. Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.\n"]);
    const abEarly = await scanning({ step: phoneAt2, said: (t, _ty, _a, stop) => { if (t.includes("Waiting for it to add this PC")) stop.abort(); } });
    expect([abEarly.text.includes("Keep"), abEarly.revoked]).toEqual([false, [PHONE.id]]);
    const abTwo = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE, DIRECT]; }, said: (t, _ty, _a, stop) => { if (t.includes("Keep those devices?")) stop.abort(); } });
    expect([abTwo.revoked, abTwo.out.at(-1)]).toEqual([[PHONE.id, DIRECT.id], "\nStopped. Run ovis add again to add this PC. Hako's iPhone, Tailnet laptop paired with this PC since the code was shown and were removed: nobody kept them.\n"]);
    const abKept = await scanning({ step: (s, l, _e, stop) => { if (l === 2) { s.account = "acct_1"; s.enrolling = true; s.devices = [{ ...OLD, account: "acct_1" }, MEMBER, DIRECT]; } if (l === 12) stop.abort(); }, said: answerKeep("keep") });
    expect([abKept.out.includes("Kept.\n"), abKept.out.at(-1), abKept.revoked]).toEqual([true, "Stopped. Run ovis add again to add this PC.\n", []]);

    const UNREAD = (why: string) => ` The devices paired with this PC could not be read as the run ended (${why}): one that paired since the code was shown may still be paired. Open Settings → PCs & devices on this PC and revoke any device there that is not yours.\n`;
    let h1: AbortController | null = null, r1 = 0;
    const un1 = await scanning({ step: (s, l, _e, stop) => { h1 = stop; if (l === 2) { s.devices = [OLD, PHONE]; stop.abort(); } }, refuse: (p) => { if (h1?.signal.aborted && p === "/api/devices") { r1++; throw new TypeError("connection refused"); } return undefined; } });
    expect([un1.code, un1.revoked, r1, un1.out.at(-1)]).toEqual([1, [], 3, `Stopped. Run ovis add again to add this PC.${UNREAD("connection refused")}`]);
    let h2: AbortController | null = null;
    const un2 = await scanning({ step: (s, l, _e, stop) => { h2 = stop; if (l === 2) s.devices = [OLD, PHONE]; }, said: (t, _ty, _a, stop) => { if (t.includes("Keep that device?")) stop.abort(); }, refuse: (p) => { if (h2?.signal.aborted && p === "/api/devices") throw new TypeError("connection refused"); return undefined; } });
    expect([un2.revoked, un2.out.at(-1)]).toEqual([[PHONE.id], `\nStopped. Run ovis add again to add this PC. Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.${UNREAD("connection refused")}`]);
    let h3: AbortController | null = null, t3 = 0;
    const un3 = await scanning({ step: (s, l, _e, stop) => { h3 = stop; if (l === 2) { s.devices = [OLD, PHONE]; stop.abort(); } }, refuse: (p) => { if (h3?.signal.aborted && p === "/api/devices" && ++t3 === 1) throw new TypeError("connection refused"); return undefined; } });
    expect([un3.revoked, un3.out.at(-1)]).toEqual([[PHONE.id], "Stopped. Run ovis add again to add this PC. Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.\n"]);
    let late30 = false;
    const un4 = await scanning({ step: (_s, _l, e) => { late30 = e >= 1_798_000; }, refuse: (p) => { if (late30 && p === "/api/devices") throw new TypeError("connection refused"); return undefined; } });
    expect(un4.out.at(-1)).toBe(`Stopped after 30 minutes. Run ovis add again.${UNREAD("/api/devices: the Ovis on this PC did not answer (connection refused)")}`);
    let earlyStop: AbortController | null = null;
    const un5 = await scanning({ said: (_t, _ty, _a, stop) => { earlyStop = stop; }, refuse: (p, c) => { if (c > 0) return undefined; if (p === "/api/account/status" && earlyStop) earlyStop.abort(); if (earlyStop?.signal.aborted && p === "/api/devices") throw new TypeError("connection refused"); return undefined; } });
    expect([un5.offers, un5.text.includes("could not be read")]).toEqual([[], false]);
    let brought = 0;
    const un6 = await scanning({ step: (s, l, _e, stop) => { if (l === 2) { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; stop.abort(); } }, revoke: (s) => { brought++; s.devices = [...s.devices, { ...PHONE, id: `00000000000000d${brought}`, label: `Mallory ${brought}`, account: "acct_2", added_by: OLD.id }]; return undefined; } });
    expect([un6.revoked, un6.out.at(-1)]).toEqual([[PHONE.id, "00000000000000d1", "00000000000000d2", "00000000000000d3"], "Stopped. Run ovis add again to add this PC. Hako's iPhone, Mallory 1, Mallory 2, Mallory 3 paired with this PC since the code was shown and were removed: nobody kept them. More devices paired with this PC while these were removed: one that paired since the code was shown may still be paired. Open Settings → PCs & devices on this PC and revoke any device there that is not yours.\n"]);

    const abOther = await scanning({ step: phoneAt2, said: (t, _ty, _a, stop) => { if (t.includes("Keep that device?")) stop.abort(); }, revoke: (s) => { s.account = "acct_2"; s.devices = [OLD, { ...PHONE, account: "acct_2" }]; return undefined; } });
    const abOwn = await scanning({ step: phoneAt2, said: (t, _ty, _a, stop) => { if (t.includes("Keep that device?")) stop.abort(); }, revoke: (s) => { s.account = "acct_1"; s.devices = [OLD, MEMBER]; return undefined; } });
    expect([abOther.revoked, abOwn.revoked, abOwn.out.at(-1)]).toEqual([[PHONE.id], [], "\nStopped. Run ovis add again to add this PC.\n"]);

    let cancelled = false, removed = false;
    const writes: boolean[][] = [];
    const eio = await scanning({ step: (s, l, _e, stop) => { if (l === 2) { s.devices = [OLD, PHONE]; stop.abort(); } }, cancel: () => { cancelled = true; return Response.json({ ok: true, cancelled: true }); }, revoke: () => { removed = true; return undefined; }, said: (_t, _ty, _a, stop) => { if (stop.signal.aborted) { writes.push([cancelled, removed]); throw new Error("write EIO"); } } });
    expect([eio.code, eio.cancels, eio.revoked, writes[0]]).toEqual([1, [{ code: "100001" }], [PHONE.id], [true, true]]);

    let askedPut = false;
    const putAb = await scanning({
      step: phoneAt2, said: (l) => { if (l.includes("Keep that device?")) askedPut = true; },
      service: async (req, pass, at) => {
        const p = new URL(req.url).pathname;
        if (p === "/v1/pcs" && req.method === "GET") return Response.json({ pcs: [{ server_id: at.pc.server_id, label: "old-desktop", public_key: "ab".repeat(32), relay: TEST_RELAY, added_at: new Date(at.now() - 3_600_000).toISOString(), last_seen_at: null }] });
        if (p.startsWith("/v1/pcs/") && req.method === "DELETE") return new Response(null, { status: 204 });
        if (p.startsWith("/v1/pcs/") && req.method === "PUT") { if (askedPut) at.stop.abort(); throw new TypeError("offline"); }
        return pass();
      },
    });
    expect([putAb.code, putAb.revoked, putAb.text.includes("not kept"), putAb.text.includes("Stopped. Run ovis add again to add this PC. Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.")]).toEqual([1, [PHONE.id], false, true]);

    const t30Dev = await scanning({ step: phoneAt2 });
    expect([t30Dev.code, t30Dev.revoked, t30Dev.time.waits.filter((m) => m === 2_000).length, t30Dev.out.slice(-3)]).toEqual([1, [PHONE.id], 900, ["\nNo answer came in time, so it is not kept.\n", "Removed.\n", "Sign in on that device, then run ovis add again.\n"]]);
    const t30Late = await scanning({ step: (s, _l, e) => { if (e >= 1_794_000) s.devices = [OLD, PHONE]; } });
    expect([t30Late.text.includes("Keep"), t30Late.revoked, t30Late.out.at(-1)]).toEqual([false, [PHONE.id], "Stopped after 30 minutes. Run ovis add again. Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.\n"]);

    let fail500 = false;
    const errDev = await scanning({ step: (s, l) => { if (l === 2) s.devices = [OLD, PHONE]; if (l === 4) fail500 = true; }, refuse: (p) => fail500 && p === "/api/account/status" ? jsonError("internal_error", 500, "internal error (y)") : undefined });
    expect([errDev.code, errDev.revoked, errDev.out.slice(-2)]).toEqual([1, [PHONE.id], ["Hako's iPhone paired with this PC since the code was shown and was removed: nobody kept it.\n", "Could not link this PC: /api/account/status: internal error (y)\n"]]);

    // server hiccups & window resize
    let sc = 0, cc = 0, oc = 0, away = false, firstDev = true;
    const h1r = await scanning({ refuse: (p, c) => { if (p === "/api/account/status" && c > 0 && ++sc >= 4 && sc <= 20) throw new TypeError("connection refused"); return undefined; } });
    expect([h1r.code, h1r.offers, h1r.time.waits.filter((m) => m === 2_000).length, h1r.out.at(-1)]).toEqual([1, ["100001", "100002", "100003"], 900, "Stopped after 30 minutes. Run ovis add again.\n"]);
    const h2r = await scanning({ refuse: (p, c) => { if (p === "/api/relay/code" && c === 1 && ++cc <= 2) throw new TypeError("connection refused"); if (p === "/api/relay/offer" && c === 1 && ++oc <= 2) return jsonError("relay_offline", 409, "The relay is not reachable; wait until it is online before pairing."); return undefined; } });
    expect([h2r.code, h2r.text.includes("Could not link this PC"), h2r.out.filter((l) => l.includes("gave no code just now")).length, h2r.offers, h2r.time.waits.filter((m) => m === 2_000).length]).toEqual([1, false, 1, ["100001", "100002", "100003"], 900]);
    const h3r = await scanning({ step: (_s, _l, e) => { away = e >= 598_000 && e < 660_000; }, refuse: (p) => { if (away && p === "/api/devices") throw new TypeError("connection refused"); return undefined; } });
    expect([h3r.offers.length, h3r.paths.filter((c) => c === "POST /api/relay/offer").length, h3r.renewedAt[1]! >= 660_000]).toEqual([3, 3, true]);
    const h4r = await scanning({ refuse: (p, c) => { if (c === 0 && firstDev && (p === "/api/devices" || p === "/api/relay/link/close")) { if (p === "/api/devices") firstDev = false; throw new TypeError("connection refused"); } return undefined; }, step: joins });
    expect([h4r.code, h4r.paths.slice(0, h4r.paths.indexOf("POST /api/relay/offer")).filter((c) => c === "GET /api/devices").length]).toEqual([0, 3]);

    let size = { rows: 24, columns: 80 };
    const resized = await scanning({ size: () => size, step: (s, l) => { if (l === 2) size = { rows: 60, columns: 120 }; if (l === 4) { s.account = "acct_1"; s.devices = [OLD, MEMBER]; } } });
    const cards = resized.out.filter((l) => l.includes("Scan this QR code"));
    expect([resized.code, cards.length, cards[0]?.includes("This window is too small for the QR code"), cards[0]?.includes("▀▀▀▀▀"), cards[0]?.includes("Code to type: ABCD-EFGH-J1")]).toEqual([0, 2, true, false, true]);
    expectQrCode(cards[1]!);
  }, 90_000);

  it("handles account-tied codes, ended reasons, refusals, live holds, and older-Ovis notices", async () => {
    const namedFor = (calls: readonly { path: string; headers: Headers }[], path: string) => calls.filter((c) => c.path === path).map((c) => c.headers.get("x-ovis-expect-account"));
    const times = (text: string, part: string) => text.split(part).length - 1;
    const live = (id: string) => ({ state: "live", id, expect_account: "acct_1", expires_at: "2026-11-06T12:10:00.000Z" });
    const endedBy = (why: string) => (id: string) => ({ state: "ended", id, expect_account: "acct_1", ended: { why, at: "2026-11-06T12:01:00.000Z" } });

    const ok = await scanning({ tied: {}, step: joinsAt3 });
    expect([ok.code, namedFor(ok.calls, "/api/relay/code"), namedFor(ok.calls, "/api/relay/offer"), ok.text.includes("Code to type: ABCD-EFGH-J1   (works once, expires in 10:00)"), ok.text.includes("older than this command"), ok.reads, ok.offers, ok.cancels]).toEqual([0, ["acct_1"], ["acct_1"], true, false, ["p1", "p1", "p1"], ["100001"], [{ code: "100001", id: "p1" }]]);

    for (const expect_account of [{ code: "acct_9", offer: "acct_9" }, { code: "acct_9" }, { offer: "acct_9" }]) {
      const r = await scanning({ tied: { expect: expect_account } });
      expect([expect_account, r.code, r.out.slice(-2), r.out.some((t) => t.includes("Scan this QR code")), r.cancels, r.offers]).toEqual([expect_account, 1, ["The code and the QR code no longer work.\n", "Could not link this PC: The Ovis on this PC made its code for another Ovis account (acct_9) than the one you signed in to (acct_1). Run ovis add again.\n"], false, [{ code: "100001", id: "p1" }], ["100001"]]);
    }

    const dirStep = (s: { devices: Row[] }, l: number) => { if (l === 2) s.devices = [OLD, DIRECT]; };
    const tiedD = await scanning({ tied: {}, terminal: false, step: dirStep });
    const oldD = await scanning({ terminal: false, step: dirStep });
    const remAt = (r: { paths: string[] }) => r.paths.indexOf(`DELETE /api/devices/${DIRECT.id}`);
    const endAt = (r: { paths: string[] }) => r.paths.indexOf("POST /api/devices/pair/cancel");
    expect([tiedD.code, oldD.code, tiedD.revoked, oldD.revoked, remAt(tiedD) > -1, endAt(tiedD) > remAt(tiedD), tiedD.reads.length > 1, endAt(oldD) > -1, endAt(oldD) < remAt(oldD), tiedD.cancels, oldD.cancels]).toEqual([1, 1, [DIRECT.id], [DIRECT.id], true, true, true, true, true, [{ code: "100001", id: "p1" }], [{ code: "100001" }]]);

    for (const [why, sentence] of Object.entries({
      replaced: "another pairing code was made on this PC, which replaced it.",
      cancelled: "it was taken back on this PC.",
      revoked: "a device that held it was revoked on this PC.",
      overused: "five devices paired with it, and none of them joined your account.",
      guessed: "a wrong code was typed for it five times.",
    })) {
      const r = await scanning({ tied: { read: (id, l) => l >= 2 ? endedBy(why)(id) : live(id) }, step: () => {} });
      expect([why, r.code, r.out.slice(-2), r.cancels, r.offers]).toEqual([why, 1, [OFF, `The code no longer works: ${sentence} Run ovis add again.\n`], [], ["100001"]]);
    }

    const exp = await scanning({ tied: { read: (id) => id === "p1" ? endedBy("expired")(id) : undefined } });
    expect([exp.offers, exp.text.includes("no longer works:")]).toEqual([["100001", "100002", "100003"], false]);
    const jnd = await scanning({ tied: { read: endedBy("joined") }, step: (s, l) => { if (l === 4) { s.account = "acct_1"; s.devices = [OLD, MEMBER]; } } });
    expect([jnd.code, jnd.text.includes("no longer works:")]).toEqual([0, false]);
    const unk = await scanning({ tied: { read: (id) => id === "p1" ? { state: "unknown" } : undefined } });
    expect([times(unk.text, UNKNOWN), unk.offers]).toEqual([1, ["100001", "100002", "100003"]]);

    let down = 2;
    const off = await scanning({ tied: {}, refuse: (p) => p === "/api/relay/code" && down-- > 0 ? jsonError("relay_offline", 409, "The relay is not reachable.") : undefined });
    expect([times(off.text, RELAY_DOWN), off.text.includes("is it restarting?"), off.paths.indexOf("POST /api/devices/pair/cancel") > off.paths.indexOf("POST /api/relay/offer"), off.offers]).toEqual([1, false, true, ["100001", "100002", "100003"]]);

    for (const [which, expectedCancels] of [["/api/relay/code", [{ code: "100001", id: "p1" }]], ["/api/relay/offer", [{ id: "p2" }]]] as const) {
      let st: { account: string | null; devices: Row[] } | null = null;
      const r = await scanning({ tied: {}, step: (s) => { st = s; }, refuse: (p, c) => { if (p !== which || c !== 1) return undefined; st!.account = "acct_1"; st!.devices = [OLD, MEMBER]; return jsonError("in_account", 409, "This PC is in an Ovis account."); } });
      expect([which, r.code, r.text.includes("Asking again"), r.offers, r.cancels]).toEqual([which, 0, false, ["100001"], [...expectedCancels]]);
    }

    const inv = await scanning({ tied: {}, refuse: (p) => p === "/api/relay/code" ? jsonError("invalid_account", 400, "x-ovis-expect-account names no account id.") : undefined });
    expect([inv.code, inv.out.at(-1), inv.cancels, inv.offers]).toEqual([1, "Could not link this PC: The Ovis on this PC did not take the id of the account you signed in to (acct_1) for its code (/api/relay/code: x-ovis-expect-account names no account id.)\n", [], []]);

    const misId = await scanning({ tied: { typedId: "p0" }, step: joins });
    expect([misId.code, misId.text.includes("This PC's QR code carries a code made elsewhere"), misId.text.includes("ABCD-EFGH-J1"), misId.text.includes("Scan this QR code"), misId.cancels]).toEqual([1, true, false, false, [{ id: "p0" }]]);

    const offRef = await scanning({ tied: {}, refuse: (p) => p === "/api/relay/offer" ? jsonError("relay_offline", 409, "The relay is not reachable.") : undefined });
    expect([offRef.code, offRef.offers, offRef.cancels]).toEqual([1, [], [{ id: "p1" }]]);

    const goneRef = await scanning({ tied: {}, refuse: (p) => p === "/api/relay/offer" ? jsonError("pairing_gone", 409, "The code this offer names is no longer the one pending on this PC; no new code was made.") : undefined });
    expect([goneRef.code, goneRef.offers, goneRef.paths.filter((c) => c === "POST /api/relay/code").length, goneRef.cancels, goneRef.text.includes("Another pairing code was made on this PC")]).toEqual([1, [], 1, [{ id: "p1" }], true]);

    let atMs = 0;
    const held = await scanning({ tied: { read: (id) => id === "p1" && atMs <= 640_000 ? live(id) : undefined }, step: (_s, _l, e) => { atMs = e; } });
    expect([held.offers, held.renewedAt[1]! > 640_000]).toEqual([["100001", "100002", "100003"], true]);

    const oldTty = await scanning();
    const oldCards = oldTty.out.filter((p) => p.includes("Scan this QR code"));
    expect([oldTty.offers, oldCards.length, oldCards.every((c) => c.includes(OLDER.trimEnd())), oldTty.out.filter((p) => p.includes(OLDER.trimEnd()) && !oldCards.includes(p))]).toEqual([["100001", "100002", "100003"], 3, true, []]);
    const oldPrint = await scanning({ args: ["--print"] });
    expect([oldPrint.offers, times(oldPrint.text, OLDER), oldPrint.out.indexOf(OLDER) < oldPrint.out.findIndex((p) => p.includes("Scan this QR code")), namedFor(oldPrint.calls, "/api/relay/offer"), oldPrint.paths.includes("POST /api/relay/offer/keep")]).toEqual([["100001", "100002", "100003"], 1, true, ["acct_1", "acct_1", "acct_1"], false]);
  }, 60_000);
});

describe("ovis link: subprocess CLI integration", () => {
  it("runs installed release, enforces fleet preview terminal check, and forwards signals", async () => {
    expect(COMMAND_ALIASES).toEqual({ add: "link", login: "link" });
    const dir = pool.make("ovis-link-cli-");
    const envFor = (port: number, extra: Record<string, string | undefined> = {}) => {
      const e: Record<string, string | undefined> = { ...process.env, HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: ROOT, HERDR_PLUGIN_CONFIG_DIR: join(dir, "config"), HERDR_PLUGIN_STATE_DIR: join(dir, "plugin-state"), OVIS_STATE_DIR: join(dir, "app-state"), OVIS_TOKEN: "", ...extra };
      for (const [k, v] of Object.entries(extra)) if (v === undefined) delete e[k];
      writeFile(join(dir, "config", ".env"), `PORT=${port}\n`);
      return e;
    };

    // active release forwarding
    await withServer((req) => new URL(req.url).pathname === "/api/health" ? Response.json(APP_HEALTH) : new Response(null, { status: 404 }), async (s) => {
      installTestRelease(ROOT, s.port!, join(dir, "app-state"), 'console.log("active release", process.argv.slice(2).join(" "));');
      const r = await spawnText([process.execPath, "scripts/plugin.ts", "link", "--code"], { cwd: ROOT, windowsHide: true, env: envFor(s.port!) });
      expect([r.exitCode, r.out.includes("active release link --code")], r.err).toEqual([0, true]);
    });

    // fleet preview refusal via env & .env
    const paths: string[] = [];
    await withServer((req) => {
      const p = new URL(req.url).pathname;
      paths.push(`${req.method} ${p}`);
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (p === "/api/account/status") return acctStatus();
      return new Response(null, { status: 404 });
    }, async (s) => {
      const runP = async (preview: string | undefined, args: string[], settings = "") => {
        paths.length = 0;
        const env = envFor(s.port!, { OVIS_ACCOUNT_SERVICE_URL: TEST_SERVICE, OVIS_PREVIEW: preview, OVIS_CLI_NAME: "" });
        writeFileSync(join(dir, "config", ".env"), `PORT=${s.port}\n${settings}`);
        const r = await spawnText([process.execPath, "scripts/plugin.ts", ...args], { cwd: ROOT, windowsHide: true, env });
        expect(r.err).toBe("");
        return [r.out, r.exitCode] as const;
      };
      const ref = "Adding this PC needs a terminal: the QR code and the code to type are a key to this PC, so they are never written to a pipe, a file or a log. Run ovis add in a terminal (over ssh, run ssh -t).\n";
      const before = "The QR code is a key to this PC. Run this in a terminal, or pass --print to write it anyway.\n";
      for (const args of [["add", "--print"], ["add"], ["login", "--print"], ["add", "--qr"]]) {
        expect([args, ...await runP("fleet", args)]).toEqual([args, ref, 1]);
        expect(paths).toEqual(["GET /api/health", "GET /api/account/status", ...args.length === 1 ? ["POST /api/account/one-press"] : []]);
      }
      expect(await runP("", ["add"])).toEqual([before, 1]);
      expect(await runP(undefined, ["add"])).toEqual([before, 1]);
      expect(await runP(undefined, ["add", "--print"], "OVIS_PREVIEW=fleet\n")).toEqual([ref, 1]);
      expect(paths).toEqual(["GET /api/health", "GET /api/account/status"]);
      expect(await runP("other", ["add", "--print"], "OVIS_PREVIEW=fleet\n")).toEqual([ref, 1]);
      expect(await runP(undefined, ["add"], "OVIS_PREVIEW=fleet\nOVIS_CLI_NAME=/opt/wrapper/bin/ovis-wrapper\n")).toEqual([ref.replace("Run ovis add", "Run /opt/wrapper/bin/ovis-wrapper add"), 1]);
      expect(await runP("fleet", ["add"], "OVIS_PREVIEW=\n")).toEqual([before, 1]);
    });

    if (process.platform === "win32") return;
    // SIGTERM & SIGHUP cancel --code
    for (const signal of ["SIGTERM", "SIGHUP"] as const) {
      const pc = identity(), cancels: unknown[] = [];
      await withServer(async (req) => {
        const p = new URL(req.url).pathname;
        if (p === "/api/health") return Response.json(APP_HEALTH);
        if (p === "/api/relay") return Response.json({ phase: "online", blocked: null });
        if (p === "/api/relay/code") return Response.json({ code: "ABCD-EFGH-JK", expires_at: new Date(Date.now() + 600_000).toISOString(), server_id: pc.server_id });
        if (p === "/api/relay/offer") return Response.json({ url: encodeTestOffer(pc, { code: "123456" }), expires_at: new Date(Date.now() + 600_000).toISOString() });
        if (p === "/api/devices/pair/cancel") { cancels.push(await req.json()); return Response.json({ ok: true }); }
        return new Response(null, { status: 404 });
      }, async (s) => {
        const child = Bun.spawn([process.execPath, "scripts/plugin.ts", "link", "--code"], { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: envFor(s.port!) });
        await readUntil(child.stdout.getReader(), "Press Ctrl+C to stop", "link --code");
        child.kill(signal); child.kill(signal);
        const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
        expect([cancels, exit], stderr).toEqual([[{ code: "123456" }], 0]);
      });
    }

    // SIGTERM forwarded to installed release
    await withServer(() => new Response(null, { status: 404 }), async (s) => {
      installTestRelease(ROOT, s.port!, join(dir, "app-state"), 'process.on("SIGTERM", () => { console.log("release took its code back"); process.exit(0); }); console.log("release ready"); setTimeout(() => process.exit(3), 10_000);');
      const child = Bun.spawn([process.execPath, "scripts/plugin.ts", "link", "--code"], { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: envFor(s.port!) });
      const reader = child.stdout.getReader();
      const prefix = await readUntil(reader, "release ready", "release");
      child.kill("SIGTERM");
      const [out, code] = await Promise.all([readAll(reader, prefix), child.exited]);
      expect([out.includes("release took its code back"), code]).toEqual([true, 0]);
    });
  }, 60_000);
});

describe("pair --approve (approveWaiting) and ovis approve (approveJoins)", () => {
  const waiting = (id: string, digits: string): WaitingDevice => ({ id, label: `Phone ${id}`, digits });

  async function approving(opts: { pairings: WaitingDevice[]; said: (t: string, type: (l: string) => void, answer: (...l: string[]) => void) => void; terminal?: boolean; lines?: AsyncIterator<string>; decide?: (n: number) => "taken" | "gone" | "away"; list?: (n: number) => WaitingDevice[]; discard?: null; keys?: Keyboard }) {
    let at = Date.parse("2026-11-06T12:00:00Z"), attempts = 0, listed = 0;
    const keys = opts.keys ?? createKeyboard(), out: string[] = [], decisions: { id: string; decision: string }[] = [];
    const code = await approveWaiting(opts.pairings, {
      ...opts.list === undefined ? {} : { list: async () => opts.list!(++listed) },
      lines: opts.lines ?? keys.lines, terminal: opts.terminal ?? true, signal: new AbortController().signal, now: () => at,
      ...opts.discard === null ? {} : { discard: keys.discard },
      out: (text) => { out.push(text); opts.said(text, keys.type, (...lines) => { setTimeout(() => { at += 2_000; for (const l of lines) keys.type(l); }, 0); }); },
      decide: async (id, decision) => { const sent = opts.decide?.(++attempts) ?? "taken"; if (sent === "taken") decisions.push({ id, decision }); return sent; },
    });
    return { code, out, text: out.join(""), decisions };
  }

  it("approveWaiting handles digits, dwell, collisions, retries, discard, non-terminal, wrong digits, re-list, and gone", async () => {
    const ok = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "333444")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a("222"); if (s.includes("Phone p2 wants")) a(""); } });
    expect([ok.code, ok.decisions, ok.out]).toEqual([0, [{ id: "p1", decision: "approve" }, { id: "p2", decision: "decline" }], [
      "Phone p1 wants to pair with this PC. Approve it only if its screen shows 111 222. Type 222 to approve, or press Enter to decline: ", "Approved.\n",
      "Phone p2 wants to pair with this PC. Approve it only if its screen shows 333 444. Type 444 to approve, or press Enter to decline: ", "Declined.\n",
    ]]);

    let a1 = 0;
    const onePer = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "333444")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a("222", ""); if (s.includes("Phone p2 wants") && ++a1 === 1) a("444"); } });
    expect([onePer.code, onePer.decisions, onePer.out.includes("Declined.\n")]).toEqual([0, [{ id: "p1", decision: "approve" }, { id: "p2", decision: "approve" }], false]);

    let a2 = 0;
    const dwell = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "111222")], said: (s, ty, a) => { if (s.includes("Phone p1 wants")) a("111222"); if (s.includes("Phone p2 wants")) { if (++a2 === 1) ty("111222"); else a(""); } } });
    expect([dwell.code, dwell.text.includes("That line answered nothing: it came as the request showed, too soon to have compared its digits."), promptHeads(dwell.out), dwell.decisions]).toEqual([0, true, ["Phone p1", "Phone p2", "Phone p2"], [{ id: "p1", decision: "approve" }, { id: "p2", decision: "decline" }]]);

    let a3 = 0;
    const coll = await approving({ pairings: [waiting("p1", "111456"), waiting("p2", "222456"), waiting("p3", "333789")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a("111456"); if (s.includes("Phone p2 wants")) a(++a3 === 1 ? "456" : "222 456"); if (s.includes("Phone p3 wants")) a("789"); } });
    expect([coll.code, coll.decisions, coll.out.includes("That line answered nothing: only all six digits shown approve this request, and only Enter by itself declines it. Answer again.\n")]).toEqual([0, [{ id: "p1", decision: "approve" }, { id: "p2", decision: "approve" }, { id: "p3", decision: "approve" }], true]);
    expect(promptsOf(coll.out)).toHaveLength(4);

    let a4 = 0;
    const away = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "333444")], decide: (n) => n === 1 ? "away" : "taken", said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a4 === 2 ? "" : "222"); if (s.includes("Phone p2 wants")) a("444"); } });
    expect([away.code, away.decisions, away.out.filter((x) => !x.includes("Enter to decline"))]).toEqual([0, [{ id: "p1", decision: "approve" }, { id: "p2", decision: "approve" }], ["Your answer may not have reached the Ovis on this PC. Phone p1 is asked about again.\n", "That line answered nothing: the answer before it may not have reached the Ovis on this PC, and it may have been typed meanwhile. Answer again for the request shown now.\n", "Approved.\n", "Approved.\n"]]);

    const awayEof = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "333444")], lines: answers(), said: () => {}, decide: () => "away" });
    expect([awayEof.code, awayEof.out.at(-1), promptsOf(awayEof.out).length, awayEof.decisions]).toEqual([1, "Your answer may not have reached the Ovis on this PC. Run this again once it answers.\n", 1, []]);

    const kDisc = createKeyboard(); kDisc.begin("222"); let dec = 0;
    const rDisc = await approving({ keys: kDisc, pairings: [waiting("p1", "111222"), waiting("p2", "333444")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(""); if (s === "Declined.\n" && ++dec === 1) kDisc.begin("444"); if (s.includes("Phone p2 wants")) a(""); } });
    expect([rDisc.code, rDisc.out.includes("Approved.\n"), rDisc.decisions, kDisc.discards()]).toEqual([0, false, [{ id: "p1", decision: "decline" }, { id: "p2", decision: "decline" }], 2]);

    const kNoDisc = createKeyboard(); kNoDisc.begin("222"); let a5 = 0;
    const rNoDisc = await approving({ keys: kNoDisc, discard: null, pairings: [waiting("p1", "111222")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a5 === 1 ? "" : "222"); } });
    expect([rNoDisc.code, nothingOf(rNoDisc.out), promptsOf(rNoDisc.out).length, rNoDisc.decisions]).toEqual([0, ["That line answered nothing: this terminal's input could not be emptied as the request showed, so it may have been begun before that. Answer again for the request shown now.\n"], 2, [{ id: "p1", decision: "approve" }]]);

    let reads = 0, listed = 0;
    const sent: string[] = [], outNT: string[] = [], piped = answers("222", "444");
    const ntCode = await approveWaiting([waiting("p1", "111222"), waiting("p2", "333444")], { lines: { next: () => { reads++; return piped.next(); } }, terminal: false, signal: new AbortController().signal, out: (t) => outNT.push(t), list: async () => { listed++; return []; }, decide: async (id, d) => { sent.push(`${id} ${d}`); return "taken"; } });
    expect([ntCode, outNT, sent, reads, listed]).toEqual([1, ["This is not run in a terminal, so no request can be answered here. Nothing was declined: the requests keep waiting. Run this in a terminal to answer them (over ssh, run ssh -t).\n"], [], 0, 0]);

    let a6 = 0, a7 = 0, a8 = 0;
    const w1 = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "333444")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a6 === 1 ? "444" : ""); if (s.includes("Phone p2 wants")) a("444"); } });
    expect([w1.code, w1.decisions, w1.out[1]]).toEqual([0, [{ id: "p1", decision: "decline" }, { id: "p2", decision: "approve" }], "That line answered nothing: 444 are not this request's digits: Phone p1 shows 111 222. If the device you are adding shows other digits than those, this request is not that device's: press Enter by itself to decline it, and do not type the digits below.\n"]);
    const w2 = await approving({ pairings: [waiting("p1", "111222")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a7 === 1 ? "３３３ ４４４" : ""); } });
    expect([w2.decisions, w2.out[1]?.startsWith("That line answered nothing: 333444 are not this request's digits: Phone p1 shows 111 222.")]).toEqual([[{ id: "p1", decision: "decline" }], true]);
    const w3 = await approving({ pairings: [waiting("p1", "111222")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a8 === 1 ? "y" : ""); } });
    expect(w3.out[1]).toBe("That line answered nothing: only the digits shown approve a request, and only Enter by itself declines it. Answer again.\n");

    let a9 = 0, a10 = 0;
    const lists: number[] = [];
    const relist = await approving({ pairings: [waiting("p1", "111222")], list: (c) => { lists.push(c); return [waiting("p1", "111222"), waiting("p9", "999222")]; }, said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a9 === 1 ? "222" : "111222"); } });
    expect([relist.code, lists, relist.decisions, relist.out[1]]).toEqual([0, [1], [{ id: "p1", decision: "approve" }], "That line answered nothing: another request's digits end in 222 too, so only all six digits approve Phone p1 now.\n"]);
    expect((await approving({ pairings: [waiting("p1", "111222")], list: () => [waiting("p1", "111222"), waiting("p9", "999333")], said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a("222"); } })).decisions).toEqual([{ id: "p1", decision: "approve" }]);
    const listErr = await approving({ pairings: [waiting("p1", "111222")], list: () => { throw new Error("no answer"); }, said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a(++a10 === 1 ? "222" : "111 222"); } });
    expect([listErr.out[1], listErr.decisions]).toEqual(["The waiting requests could not be read again just now, so the last three digits approved nothing. Phone p1 is asked about again.\n", [{ id: "p1", decision: "approve" }]]);

    const gone = await approving({ pairings: [waiting("p1", "111222"), waiting("p2", "333444")], decide: (n) => n === 1 ? "gone" : "taken", said: (s, _t, a) => { if (s.includes("Phone p1 wants")) a("222"); if (s.includes("Phone p2 wants")) a("444"); } });
    expect([gone.code, gone.out.includes("Phone p1 is no longer waiting.\n"), gone.decisions]).toEqual([0, true, [{ id: "p2", decision: "approve" }]]);
  });

  const joinOf = (id: string) => ({ id, label: `Tablet ${id === "j1" ? "one" : "two"}` });
  const prompt = (said: string, id: string) => said.includes(joinOf(id).label) && said.endsWith(": ");
  async function joining(opts: { joins: OwnJoin[]; said: (t: string, answer: (...l: string[]) => void) => void; terminal?: boolean; approve?: (n: number) => JoinOutcome; account?: string | null }) {
    let at = Date.parse("2026-11-22T12:00:00Z"), reads = 0;
    const keys = createKeyboard(), out: string[] = [], sent: { id: string; digits: string }[] = [];
    const code = await approveJoins(opts.joins, {
      ...opts.account === undefined ? {} : { account: opts.account },
      lines: { next: () => { reads++; return keys.lines.next(); } }, terminal: opts.terminal ?? true, signal: new AbortController().signal, now: () => at, discard: keys.discard,
      out: (text) => { out.push(text); opts.said(text, (...lines) => { setTimeout(() => { at += 2_000; for (const l of lines) keys.type(l); }, 0); }); },
      approve: async (id, digits) => { sent.push({ id, digits }); return opts.approve?.(sent.length) ?? "approved"; },
    });
    return { code, out, text: out.join(""), sent, reads };
  }

  it("approveJoins handles members joins, refusals, held reasons, and first joins", async () => {
    let asked = 0;
    const ok = await joining({ joins: [joinOf("j1")], said: (s, a) => { if (prompt(s, "j1")) a(++asked === 1 ? "456" : "123 456"); } });
    expect([ok.code, asked, ok.sent, /[0-9]/.test(ok.out.filter((s) => prompt(s, "j1")).join(""))]).toEqual([0, 2, [{ id: "j1", digits: "123456" }], false]);

    const askedIds: string[] = [];
    const wrong = await joining({ joins: [joinOf("j1"), joinOf("j2")], approve: () => "wrong_digits", said: (s, a) => { if (prompt(s, "j1")) { askedIds.push("j1"); a("000000"); } if (prompt(s, "j2")) { askedIds.push("j2"); a(""); } } });
    expect([wrong.code, askedIds, wrong.sent]).toEqual([0, ["j1", "j2"], [{ id: "j1", digits: "000000" }]]);

    for (const refusal of ["locked", "strict"] as const) {
      const ids: string[] = [];
      const r = await joining({ joins: [joinOf("j1"), joinOf("j2")], approve: () => refusal, said: (s, a) => { if (prompt(s, "j1")) { ids.push("j1"); a("123456"); } if (prompt(s, "j2")) ids.push("j2"); } });
      expect([r.code, ids, r.sent.length, r.text.includes(refusal === "locked" ? "locked" : "safety log")]).toEqual([1, ["j1"], 1, true]);
    }

    const listHeld = await joining({ joins: [{ ...joinOf("j1"), list_held: true }], said: (s, a) => { if (s.includes("asks to join your account")) a("123456"); } });
    expect([listHeld.code, listHeld.out.at(-1)?.startsWith("Tablet one was not let in here: a device was blocked on this PC, and until that block is lifted this PC keeps out every device that came after it. Lift"), /Approved:|is let in;/.test(listHeld.text)]).toEqual([0, true, false]);

    const reasons = ["block", "freeze", "account_hold", "account_removed", "untrusted", "closed", "locked", "a_later_reason"];
    const saidSet = new Set<string>();
    for (const held_why of reasons) {
      for (const join of [{ ...joinOf("j1"), held_why }, { ...joinOf("j1"), digits: "482913", held_why }]) {
        const r = await joining({ joins: [join], said: (t, a) => { if (prompt(t, "j1")) a("482913"); } });
        expect([r.code, /Approved:|is let in;|was received/.test(r.text), r.out.at(-1)?.startsWith("Tablet one was not let in")]).toEqual([0, false, true]);
        saidSet.add(r.out.at(-1)!);
      }
    }
    expect(saidSet.size).toBe(reasons.length);

    for (const join of [joinOf("j1"), { ...joinOf("j1"), digits: "482913" }, { ...joinOf("j1"), list_held: true }]) {
      const r = await joining({ joins: [join], approve: () => ({ held_why: "account_hold" }), said: (t, a) => { if (prompt(t, "j1")) a("482913"); } });
      expect([r.code, /Approved:|is let in;|was received|blocked/.test(r.text), r.out.at(-1)?.startsWith("Tablet one was not let in here")]).toEqual([0, false, true]);
    }
    const lifted = async (join: OwnJoin) => (await joining({ joins: [join], approve: () => ({ held_why: null }), said: (t, a) => { if (prompt(t, "j1")) a("482913"); } })).out.at(-1);
    expect(await lifted({ ...joinOf("j1"), digits: "482913", held_why: "block", list_held: true })).toBe("Tablet one is let in; it opens this PC in a moment.\n");
    expect(await lifted({ ...joinOf("j1"), held_why: "freeze", list_held: true })).toStartWith("Approved: Tablet one");

    const nt = await joining({ joins: [joinOf("j1")], terminal: false, said: (_s, a) => a("123456") });
    expect([nt.code, nt.sent, nt.reads]).toEqual([1, [], 0]);

    // first join
    const ASKED_AT = "2026-11-22T11:58:00.000Z";
    const hhmm = new Date(ASKED_AT).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const firstOf = (id: string, digits: string) => ({ id, label: id === "f1" ? "Pixel" : "Galaxy", asked_at: ASKED_AT, digits });
    const firstPrompt = (label: string) => `${label} asks to open this PC (from Ovis account acct_1a2b3c4, asked at ${hhmm}). Type the six digits ${label} shows (one wrong entry ends this request), or press Enter to skip: `;

    let fAsked = 0;
    const f1 = await joining({ joins: [firstOf("f1", "482913")], account: "acct_1a2b3c4d5e6f", said: (s, a) => { if (s === firstPrompt("Pixel")) a(++fAsked === 1 ? "913" : "482 913"); } });
    expect([f1.code, fAsked, f1.out[0], f1.sent, f1.out.at(-1)]).toEqual([0, 2, firstPrompt("Pixel"), [{ id: "f1", digits: "482913" }], "Pixel is let in; it opens this PC in a moment.\n"]);
    for (const s of f1.out) expect(s).not.toMatch(/482|913/);

    const f2 = await joining({ joins: [firstOf("f1", "482913"), firstOf("f2", "111222")], account: "acct_1a2b3c4d5e6f", approve: () => "wrong_digits", said: (s, a) => { if (s === firstPrompt("Pixel")) a("000000"); if (s === firstPrompt("Galaxy")) a(""); } });
    expect([f2.code, f2.sent, f2.out.includes("That is not the number Pixel shows, so it was not let in. To try again, have Pixel ask again, then run ovis approve again.\n"), f2.out.includes("Galaxy is left waiting until its time runs out.\n")]).toEqual([0, [{ id: "f1", digits: "000000" }], true, true]);

    const f3 = await joining({ joins: [firstOf("f1", "482913"), joinOf("j1")], account: null, said: (s, a) => { if (s.startsWith("Pixel asks")) a("482913"); if (prompt(s, "j1")) a("123456"); } });
    expect([f3.out[0], f3.out.includes("Approved: Tablet one joins your account once it confirms.\n"), f3.sent]).toEqual([`Pixel asks to open this PC (asked at ${hhmm}). Type the six digits Pixel shows (one wrong entry ends this request), or press Enter to skip: `, true, [{ id: "f1", digits: "482913" }, { id: "j1", digits: "123456" }]]);

    const fNt = await joining({ joins: [firstOf("f1", "482913")], account: "acct_1a2b3c4d5e6f", terminal: false, said: (_s, a) => a("482913") });
    expect([fNt.code, fNt.sent, fNt.reads, fNt.out]).toEqual([1, [], 0, [`Pixel asks to open this PC (from Ovis account acct_1a2b3c4, asked at ${hhmm}). Run ovis approve in a terminal on this PC and type the six digits Pixel shows.\n`, "This is not run in a terminal, so no request can be answered here. Nothing was declined: the requests keep waiting. Run this in a terminal to answer them (over ssh, run ssh -t).\n"]]);
  });
});
