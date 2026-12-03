import { afterEach, expect, spyOn, test } from "bun:test";
import { exportPublicKey, generateKeyPair, importPublicKey } from "../../../shared/relay-e2ee.ts";
import { encodeOffer } from "../../../shared/relay-offer.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { memoryStorage, withGlobals } from "../test-helpers.ts";
import { nativeTransport, setTransport } from "../transport.ts";
import { AddPcWaitOver, addByList, addInOnePress, ownWindowHere, keepAddPcWaiting, listOfferedPc, listThisPc, onAddPcWaiting, pagePc, pcAnswers, reopenAddWindow } from "./addThisPc.ts";
import { FakeAccountService } from "../../../shared/account-service-fake.ts";
import { readSeenPcs } from "./seenPcs.ts";
import { AccountService, AccountServiceError } from "./service.ts";
import { memoryAccountStore, memoryLock } from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  setTransport(nativeTransport);
  for (const undo of cleanups.splice(0).reverse()) undo();
});
const mockPcFetch = (answer: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void => {
  setTransport({ ...nativeTransport, fetch: answer });
  const spy = spyOn(globalThis, "fetch").mockImplementation(answer as typeof fetch);
  cleanups.push(() => spy.mockRestore());
};
const silenceWarn = (): void => { const w = spyOn(console, "warn").mockImplementation(() => {}); cleanups.push(() => w.mockRestore()); };
const makePcKeys = () => {
  const keys = generateKeyPair();
  const publicKey = exportPublicKey(keys.publicKey);
  const serverId = deriveServerId(importPublicKey(publicKey));
  const offer = encodeOffer({ v: 1, server_id: serverId, server_public_key: publicKey, relay: "wss://relay.ovis.sh", name: "desk" }, "https://app.ovis.sh");
  return { keys, publicKey, serverId, offer };
};
const stubService = (putPc: (id: string, entry?: unknown) => Promise<void> = async () => {}): AccountService =>
  ({ listPcs: async () => [], putPc, deletePc: async () => {}, session: async () => ({ account: "acct_1" }), forSignIn() { return this; } } as unknown as AccountService);

test("Add this PC is kept in the device's record of its PCs only from the PC's own window: one press from any other page proves nothing", async () => {
  silenceWarn();
  for (const [hostname, kept] of [["127.0.0.1", { how: "window" }], ["desk.tailnet.ts.net", undefined]] as const) {
    const { keys, offer } = makePcKeys();
    await withGlobals({
      localStorage: memoryStorage(),
      location: { hostname, pathname: "/", origin: `http://${hostname}`, href: `http://${hostname}/`, search: "", hash: "" },
    }, async () => {
      mockPcFetch(async (input) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/account/status") return Response.json({ account: null });
        if (path === "/api/relay/link") return Response.json({ url: offer });
        return Response.json({});
      });
      await listThisPc(stubService(), { relistMs: 540_000 });
      // the record is written behind the add, in turns of this thread: fifty of them pass before it is read
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      expect(readSeenPcs("acct_1").pcs[Buffer.from(keys.publicKey).toString("hex")]).toEqual(kept as never);
    });
  }
});

test("a failure of the relay pass setup never keeps Add this PC from its pairing wait", async () => {
  const { serverId, offer } = makePcKeys();
  const asked: string[] = [];
  mockPcFetch(async (input) => {
    const path = new URL(String(input), "http://localhost").pathname;
    asked.push(path);
    if (path === "/api/account/status") return Response.json({ account: null });
    if (path === "/api/relay/link") return Response.json({ url: offer });
    return Response.json({ error: { code: "internal", message: "relay/account.json is not writable" } }, { status: 500 });
  });
  silenceWarn();
  const listed: string[] = [];
  expect(await listThisPc(stubService(async (id) => { listed.push(id); }), { relistMs: 540_000 })).toEqual({ name: "desk", serverId, account: "acct_1" });
  expect(listed).toEqual([serverId]);
  expect(asked).toContain("/api/account/relay-account");
});

test("Add this PC lists it with the system this browser runs, which a device of the account shows while the listing asks", async () => {
  const { publicKey, serverId, offer } = makePcKeys();
  mockPcFetch(async (input) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path === "/api/account/status") return Response.json({ account: null });
    if (path === "/api/relay/link") return Response.json({ url: offer });
    if (path === "/api/account/pc-proof") return Response.json({ error: { code: "not_found" } }, { status: 404 });
    return new Response(null, { status: 204 });
  });
  const entries: unknown[] = [];
  const service = stubService(async (_id, entry) => { entries.push(entry); });
  await withGlobals({ navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36", maxTouchPoints: 0 } }, async () => {
    await listThisPc(service, { relistMs: 540_000 });
    await listOfferedPc(service, { v: 1, server_id: serverId, server_public_key: publicKey, relay: "wss://relay.ovis.sh", name: "desk", code: "123456" }, "acct_1");
    expect(entries.map((entry) => (entry as { os?: unknown }).os)).toEqual(["linux", "linux"]);
  });
});

test("a pass setup that never answers does not hold Add this PC either", async () => {
  const { offer } = makePcKeys();
  const asked: string[] = [];
  mockPcFetch(async (input) => {
    const path = new URL(String(input), "http://localhost").pathname;
    asked.push(path);
    if (path === "/api/account/status") return Response.json({ account: null });
    if (path === "/api/relay/link") return Response.json({ url: offer });
    if (path === "/api/account/pc-proof") return Response.json({ error: { code: "not_found" } }, { status: 404 });
    return new Promise<Response>(() => {});
  });
  expect((await listThisPc(stubService(), { relistMs: 540_000 })).name).toBe("desk");
  expect(asked).toContain("/api/account/relay-account");
});

test("reopening the add window asks the link route alone, for an approve-here window", async () => {
  const asked: { path: string; localOnly: string | null }[] = [];
  mockPcFetch(async (input, init) => {
    asked.push({ path: new URL(String(input), "http://localhost").pathname, localOnly: new Headers(init?.headers).get("x-ovis-local-only") });
    return Response.json({ url: "https://app.ovis.sh/#not-read" });
  });
  expect((await reopenAddWindow()).serverId).toBeNull();
  expect(asked).toEqual([{ path: "/api/relay/link", localOnly: "1" }]);
});

test("reopening the add window says which PC opened it", async () => {
  const { serverId, offer } = makePcKeys();
  mockPcFetch(async () => Response.json({ url: offer }));
  expect((await reopenAddWindow()).serverId).toBe(serverId);
});

function listing(signedIn: { account: string | null }) {
  const { serverId, offer } = makePcKeys();
  const asked: string[] = [];
  mockPcFetch(async (input) => {
    const path = new URL(String(input), "http://localhost").pathname;
    asked.push(path);
    if (path === "/api/health") return Response.json({ web_ui: { boot_id: "boot", revision: null, server_id: serverId } });
    return path === "/api/relay/link" ? Response.json({ url: offer }) : Response.json({});
  });
  const calls: string[] = [];
  const reads: (() => void)[] = [];
  const service = (bound?: string): AccountService => {
    const mine = (): void => { if (bound !== undefined && signedIn.account !== bound) throw new Error("another sign-in is stored"); };
    return {
      listPcs: async () => { mine(); for (const read of reads) read(); return [{ server_id: serverId, added_at: new Date(0).toISOString() }]; },
      refreshPc: async () => { mine(); return "legacy"; },
      putPc: async () => { mine(); calls.push(`putPc as ${signedIn.account}`); },
      deletePc: async () => { mine(); calls.push(`deletePc as ${signedIn.account}`); },
      session: async () => signedIn.account === null ? undefined : { account: signedIn.account },
      forSignIn: (session: { account: string }) => service(session.account),
    } as unknown as AccountService;
  };
  return { serverId, calls, reads, asked, service: service() };
}

test("a listing writes only as the sign-in stored when it began", async () => {
  const signedIn = { account: "acct_1" as string | null };
  const pc = listing(signedIn);
  pc.reads.push(() => { signedIn.account = "acct_2"; });
  await expect(listThisPc(pc.service, { relistMs: 540_000 })).rejects.toThrow("another sign-in is stored");
  expect(pc.calls).toEqual([]);
});

test("a listing for a wait writes nothing for another PC, under another account, or once the wait ended", async () => {
  const signedIn = { account: "acct_1" as string | null };
  const pc = listing(signedIn);
  const why = async (wait: { serverId: string; account: string; running: () => boolean }): Promise<unknown> =>
    listThisPc(pc.service, { relistMs: 540_000, for: wait }).then(() => "listed", (error: unknown) => error instanceof AddPcWaitOver ? error.why : error);
  expect(await why({ serverId: "another-pc", account: "acct_1", running: () => true })).toBe("pc");
  // which PC answers is read from its health: no window was opened on a PC that is not the wait's
  expect(pc.asked).toEqual(["/api/health"]);
  expect(await why({ serverId: pc.serverId, account: "acct_2", running: () => true })).toBe("sign-in");
  // stopped while the directory was read: neither the old entry is deleted nor a new one put
  let running = true;
  pc.reads.push(() => { running = false; });
  expect(await why({ serverId: pc.serverId, account: "acct_1", running: () => running })).toBe("ended");
  expect(pc.calls).toEqual([]);
  pc.reads.length = 0;
  expect(await why({ serverId: pc.serverId, account: "acct_1", running: () => true })).toBe("listed");
  expect(pc.calls).toEqual(["deletePc as acct_1", "putPc as acct_1"]);
});

test("a listing for a wait that was stopped opens no window, and reads nothing once a window on its way has opened", async () => {
  const signedIn = { account: "acct_1" as string | null };
  const pc = listing(signedIn);
  let sessions = 0;
  const session = pc.service.session.bind(pc.service);
  pc.service.session = async () => { sessions++; return await session(); };
  const why = async (running: () => boolean): Promise<unknown> =>
    listThisPc(pc.service, { relistMs: 540_000, for: { serverId: pc.serverId, account: "acct_1", running } }).then(() => "listed", (error: unknown) => error instanceof AddPcWaitOver ? error.why : error);
  // stopped while the PC was asked which one it is: no window is asked for after Stop waiting
  expect(await why(() => false)).toBe("ended");
  expect(pc.asked).toEqual(["/api/health"]);
  pc.asked.length = 0;
  expect(await why(() => !pc.asked.includes("/api/relay/link"))).toBe("ended");
  expect([pc.asked, sessions, pc.calls]).toEqual([["/api/health", "/api/relay/link"], 0, []]);
});

test("a wait kept or forgotten is told to whoever listens, until they stop", () => {
  const heard: (string | null)[] = [];
  const off = onAddPcWaiting((waiting) => heard.push(waiting?.name ?? null));
  keepAddPcWaiting({ name: "desk", until: 2, serverId: "pc", account: "acct_1", listedAt: 1 });
  keepAddPcWaiting(null);
  off();
  keepAddPcWaiting(null);
  expect(heard).toEqual(["desk", null]);
});

test("which PC answers is read from its health, and from the hosted app's page where its health does not say", async () => {
  let health: unknown = { web_ui: { boot_id: "boot", revision: null, server_id: "pc-1" } };
  mockPcFetch(async () => Response.json(health));
  expect(await pcAnswers("pc-1")).toBe(true);
  expect(await pcAnswers("pc-2")).toBe(false);
  // an Ovis that does not tell its ID: nothing says which PC this is
  health = { web_ui: { boot_id: "boot", revision: null } };
  await expect(pcAnswers("pc-1")).rejects.toThrow("did not say which PC it is");
  // the hosted app's page names the PC it reaches
  await withGlobals({ location: { pathname: `/s/${makePcKeys().serverId}/`, origin: "http://localhost" } }, async () => {
    const named = pagePc();
    expect(named).not.toBeNull();
    expect(await pcAnswers(named!)).toBe(true);
    expect(await pcAnswers("pc-2")).toBe(false);
  });
});

// the relay tab lists the PC its QR code names beside the code, and the listing never holds the code up: from the offer
// itself, so no pairing window of the PC is opened or closed for it; only under the account the screen showed; and
// never again for a PC listed already
test.each([
  ["not listed yet, under the account the screen showed", "acct_1", null, ["put"]],
  ["listed an hour ago", "acct_1", 3_600_000, []],
  ["not listed, with another account's sign-in stored since the screen was drawn", "acct_2", null, []],
] as const)("the relay tab's listing beside a QR code, which never holds the code up, for a PC %s, writes only what that account lacks", async (_what, stored, age, writes) => {
  const { publicKey, serverId } = makePcKeys();
  const offer = { v: 1 as const, server_id: serverId, server_public_key: publicKey, relay: "wss://relay.ovis.sh", name: "desk", code: "123456" };
  const pcCalls = spyOn(globalThis, "fetch");
  cleanups.push(() => pcCalls.mockRestore());
  const written: string[] = [];
  const entry = { server_id: offer.server_id, label: "desk", added_at: new Date(Date.now() - (age ?? 0)).toISOString(), last_seen_at: null, public_key: null, relay: null };
  const service = { listPcs: async () => age === null ? [] : [entry], putPc: async () => { written.push("put"); }, deletePc: async () => { written.push("delete"); }, session: async () => ({ account: stored }), forSignIn() { return this; } } as unknown as AccountService;
  const listed = listOfferedPc(service, offer, "acct_1");
  if (stored === "acct_1") await listed;
  else await expect(listed).rejects.toBeInstanceOf(AddPcWaitOver);
  expect(written).toEqual([...writes]);
  expect(pcCalls).not.toHaveBeenCalled();
});

/** The account service and the PC as one press sees them: what each was asked, in order, and how each answers. */
function onePress(answers: { admit?: () => Promise<unknown>; pc?: (path: string) => Response } = {}) {
  const calls: string[] = [];
  mockPcFetch(async (input, init) => {
    const path = new URL(String(input instanceof Request ? input.url : input), "http://localhost").pathname;
    calls.push(`${path} ${String(init?.body ?? "")}`);
    return answers.pc?.(path) ?? (path === "/api/account/relay-account" ? new Response(null, { status: 204 }) : Response.json({ account: "acct_1" }));
  });
  silenceWarn();
  const signedIn = { account: "acct_1" };
  const service = {
    session: async () => ({ account: signedIn.account, refresh_token: `refresh-${signedIn.account}` }),
    forSignIn: (session: { account: string }) => ({ admitPc: async (id: string) => { calls.push(`admit ${id} as ${session.account}`); return await (answers.admit?.() ?? Promise.resolve({ account: session.account, new_until: "x" })); } }),
  } as unknown as AccountService;
  return { calls, signedIn, service };
}

const PC_ID = "0123456789abcdef0123456789abcdef";

test("one press: the service admits the PC as the stored sign-in, then the PC is named that account and takes the press for it", async () => {
  const f = onePress();
  expect(await addInOnePress(f.service, PC_ID, "acct_1", () => true, true)).toBe("added");
  expect(f.calls).toEqual([`admit ${PC_ID} as acct_1`, '/api/account/relay-account {"account":"acct_1"}', '/api/account/one-press {"account":"acct_1"}']);
});

test("one press asks nothing when the stored sign-in is not the account it was for, or the attempt is over", async () => {
  const f = onePress();
  f.signedIn.account = "acct_2";
  expect(await addInOnePress(f.service, PC_ID, "acct_1", () => true, true)).toBe("refused");
  f.signedIn.account = "acct_1";
  expect(await addInOnePress(f.service, PC_ID, "acct_1", () => false, true)).toBe("refused");
  expect(f.calls).toEqual([]);
});

test.each([
  // signing in again as before cannot pass it: the person is told what does
  ["two_step_required", "no-two-step"],
  ["session_not_fresh", "sign-in-again"],
  ["own_sign_in_required", "sign-in-again"],
  ["pc_add_cap", "refused"],
] as const)("a refusal of the account service (%s) leaves the PC unasked and answers %s", async (code, outcome) => {
  const f = onePress({ admit: () => Promise.reject(new AccountServiceError(403, code, "The sign-in was refused")) });
  expect<string>(await addInOnePress(f.service, PC_ID, "acct_1", () => true, true)).toBe(outcome);
  expect(f.calls).toEqual([`admit ${PC_ID} as acct_1`]);
});

test("a PC that refuses the press, or has no such route, is no one-press add", async () => {
  for (const status of [404, 409, 502, 503]) {
    const f = onePress({ pc: (path) => path === "/api/account/one-press" ? Response.json({ error: { code: "x", message: "x" } }, { status }) : new Response(null, { status: 204 }) });
    expect(await addInOnePress(f.service, PC_ID, "acct_1", () => true, true)).toBe("refused");
  }
});

test("one press asks the account service nothing for a PC whose step-2 switch is off: no cap is spent and nobody is rung", async () => {
  const f = onePress();
  expect(await addInOnePress(f.service, PC_ID, "acct_1", () => true, false)).toBe("refused");
  expect(f.calls).toEqual([]);
});

test("the PC's own window, as the server judges it: its owner socket, or the access token on a loopback address", () => {
  for (const [via, host] of [["local", "example.ts.net"], ["token", "127.0.0.1"], ["token", "[::1]"], ["token", "localhost"], ["token", "127.0.0.2"]] as const) {
    expect(ownWindowHere({ via }, host)).toBe(true);
  }
  expect(ownWindowHere({ via: "token" }, "192.168.1.10")).toBe(false);
  for (const via of ["device", "relay", "open", "portal"]) expect(ownWindowHere({ via }, "127.0.0.1")).toBe(false);
  expect(ownWindowHere(null, "127.0.0.1")).toBe(false);
});

const RUN = "0123456789abcdef";

test("an add by the account's list names this PC's account first, then asks the PC to start it, as `ovis add` does", async () => {
  const f = onePress({ pc: (path) => path === "/api/account/list/add" ? Response.json({ state: "waiting", run: RUN, account: "acct_1", list: "f".repeat(64), until: "x" }) : new Response(null, { status: 204 }) });
  expect(await addByList("acct_1")).toEqual({ kind: "run", run: RUN });
  expect(f.calls).toEqual(['/api/account/relay-account {"account":"acct_1"}', '/api/account/list/add {"account":"acct_1"}']);
});

test("a naming the PC refuses does not stop the ask: the PC says itself what it lacks", async () => {
  const f = onePress({ pc: (path) => path === "/api/account/list/add" ? Response.json({ error: { code: "account_mismatch", message: "x" } }, { status: 409 }) : Response.json({ error: { code: "internal", message: "x" } }, { status: 500 }) });
  expect(await addByList("acct_1")).toEqual({ kind: "refused", why: "account_mismatch" });
  expect(f.calls.map((call) => call.split(" ")[0])).toEqual(["/api/account/relay-account", "/api/account/list/add"]);
});

test.each([
  ["an account that keeps no list", 200, { state: "no_list", account: "acct_1" }, { kind: "none" }],
  ["a PC that follows no list", 404, { error: { code: "not_found", message: "x" } }, { kind: "none" }],
  ["a window that is not the PC's own", 403, { error: { code: "owner_only", message: "x" } }, { kind: "none" }],
  ["an Ovis without the route", 405, { error: { code: "method_not_allowed", message: "x" } }, { kind: "none" }],
  ["the account service away", 503, { error: { code: "account_unavailable", message: "x" } }, { kind: "refused", why: "account_unavailable" }],
  ["a PC its account's list removed", 409, { error: { code: "list_removed", message: "x" } }, { kind: "refused", why: "list_removed" }],
  ["an add that ended as it began", 200, { state: "ended", run: RUN, account: "acct_1", why: "unavailable" }, { kind: "refused", why: "unavailable" }],
  ["a PC that is in the account by its list already", 200, { state: "added", run: RUN, account: "acct_1", list: "f".repeat(64) }, { kind: "added" }],
] as const)("an add by the list where the PC answers for %s", async (_, status, body, outcome) => {
  onePress({ pc: (path) => path === "/api/account/list/add" ? Response.json(body, { status }) : new Response(null, { status: 204 }) });
  expect(await addByList("acct_1")).toEqual(outcome);
});

test("a PC that cannot be reached after the account service admitted it is no one press: the digit wait comes, nothing is thrown", async () => {
  const f = onePress({ pc: () => { throw new TypeError("Disconnected"); } });
  expect(await addInOnePress(f.service, PC_ID, "acct_1", () => true, true)).toBe("refused");
});

test("one press names this PC for nobody when another tab signed in to another account while the service answered", async () => {
  const f = onePress({ admit: async () => { f.signedIn.account = "acct_2"; return { account: "acct_1", new_until: "x" }; } });
  expect(await addInOnePress(f.service, PC_ID, "acct_1", () => true, true)).toBe("refused");
  expect(f.calls).toEqual([`admit ${PC_ID} as acct_1`]);
});

/**
 * The PC's own window signed in to the account with its own sign-in, made `age` ago: the real client over the account
 * service's fake. It registers no key of its own (only the phone app and app.ovis.sh do), so an old sign-in proves nothing.
 */
async function ownWindowSignedIn(age: number) {
  let now = Date.now();
  const fake = new FakeAccountService(() => now);
  fake.opensAll = true;
  const store = memoryAccountStore();
  const token = fake.issueToken("acct_1");
  await store.set("session", { service: "https://account.example", account: "acct_1", provider: "github", access_token: token, refresh_token: "r", expires_at: now + 365 * 86_400_000, sign_in_id: "this-sign-in", signed_in_at: now });
  now += age;
  const service = new AccountService({ store, fetch: fake.fetch, lock: memoryLock(), now: () => now });
  const { publicKey, serverId, offer } = makePcKeys();
  const challenges = (): number => fake.requests.filter((line) => line === "POST /v1/pcs/challenge").length;
  return { fake, service, serverId, publicKey, offer, challenges };
}

test("Add this PC in one press from a sign-in made just now: as before, nothing is proved", async () => {
  const signedIn = await ownWindowSignedIn(0);
  mockPcFetch(async (input) => {
    const path = new URL(String(input instanceof Request ? input.url : input), "http://localhost").pathname;
    if (path === "/api/account/status") return Response.json({ account: null });
    if (path === "/api/relay/link") return Response.json({ url: signedIn.offer });
    if (path === "/api/account/pc-proof") return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (path === "/api/account/one-press") return Response.json({ account: "acct_1" });
    return new Response(null, { status: 204 });
  });
  silenceWarn();
  const listed = await listThisPc(signedIn.service, { relistMs: 540_000 });
  expect(await addInOnePress(signedIn.service, listed.serverId, "acct_1", () => true, true)).toBe("added");
  expect(signedIn.challenges()).toBe(0);
  expect(signedIn.fake.pcs("acct_1").map((pc) => [pc.server_id, pc.listed_by_device, pc.admitted_at !== null])).toEqual([[signedIn.serverId, false, true]]);
});

test("one press from a sign-in days old is refused as before: sign-in-again, after one bare admit", async () => {
  const signedIn = await ownWindowSignedIn(3 * 86_400_000);
  // the PC listed itself with a sign-in code of its own, as ovis add does
  const typed = signedIn.fake.issueToken("acct_1", { device: true });
  const put = await signedIn.fake.fetch(`https://account.example/v1/pcs/${signedIn.serverId}`, { method: "PUT", headers: { authorization: `Bearer ${typed}`, "content-type": "application/json" },
    body: JSON.stringify({ label: "desk", public_key: Array.from(importPublicKey(signedIn.publicKey), (byte) => byte.toString(16).padStart(2, "0")).join(""), relay: "wss://relay.ovis.sh" }) });
  expect(put.ok).toBe(true);
  onePress();
  expect(await addInOnePress(signedIn.service, signedIn.serverId, "acct_1", () => true, true)).toBe("sign-in-again");
  expect(signedIn.challenges()).toBe(0);
  expect(signedIn.fake.requests.filter((line) => line.endsWith("/admit"))).toHaveLength(1);
});
