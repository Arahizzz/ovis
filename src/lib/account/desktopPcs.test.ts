import { describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { bounded } from "../../../server/relay/test-helpers.ts";
import { FakeAccountService, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import type { Machine } from "../../../shared/machines.ts";
import { base64url } from "../../../shared/relay-device.ts";
import { fromBase64Url } from "../../../shared/relay-pair-sas.ts";
import { ShellPcs } from "../../components/ShellPcs.tsx";
import { withPage, type Page } from "../page.fixture.ts";
import { SettingsProvider } from "../settings.ts";
import { stubProperties, withGlobals, withProperties } from "../test-helpers.ts";
import { AWAY_KEEP_MS, readKeyPcs, useDesktopKeyPcs, type DesktopKeyPcs, type KeyPcsDeps } from "./desktopPcs.ts";
import { AccountService } from "./service.ts";
import { beginSignIn, finishSignIn, signInReturn } from "./signin.ts";
import { memoryAccountStore, memoryLock, type AccountStore } from "./store.ts";

const SERVICE = "https://account.example", APP_NAME = "Ovis Desktop (Mac)", relayApi = "/api/machines/relay/account";
const office = { server_id: "b".repeat(32), server_public_key: "pinned-key", relay: "wss://relay.example", name: "Office" };
const answered = { kind: "answered", route: "relay", rttMs: 1 } as const;
const OPEN_OK = () => Response.json({ machine: { id: "account-office" } });

async function desktopSignedIn(subject: string, answer: "fresh" | "stale" | "unreachable" | "failing" | "off") {
  let dropped = false;
  const fake = new FakeAccountService(), registered: string[] = [];
  const refuse = (status: number, code: string) => Response.json({ error: { code, message: "no" } }, { status });
  const fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    if (path === "/v1/devices/challenge") return answer === "off" ? refuse(404, "not_found") : Response.json({ challenge_id: "c1", challenge: "challenge-c1", expires_in: 60 });
    if (path === "/v1/devices" && init?.method === "POST") {
      if (answer === "unreachable" && !dropped) { dropped = true; throw new TypeError("connection lost"); }
      if (answer === "failing" && !dropped) { dropped = true; return refuse(500, "internal"); }
      const body = JSON.parse(String(init.body)) as { key: string; label?: string };
      registered.push(body.label ?? "");
      return answer !== "stale" ? Response.json({ no: 4, key: body.key }) : refuse(403, "session_not_fresh");
    }
    return fake.fetch(input, init);
  };
  const store: AccountStore = memoryAccountStore();
  fake.signInAs("github", subject);
  const start = await beginSignIn("github", { store, service: SERVICE, redirectUri: WEB_REDIRECT });
  await finishSignIn(signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash)!, { store, fetch });
  const openable: Parameters<KeyPcsDeps["openable"]>[0][] = [];
  const deps = { service: new AccountService({ store, fetch, lock: memoryLock() }), store, devices: async () => [], openable: ((pcs) => { openable.push(pcs); return []; }) as KeyPcsDeps["openable"] };
  return { deps, store, registered, openable };
}

describe("the desktop app's own key to the account's PCs", () => {
  it("registers once when fresh, caches stale no-key, skips off/signed-out, and retries transient failures", async () => {
    const f = await desktopSignedIn("desk-fresh", "fresh");
    expect(await readKeyPcs(f.deps, APP_NAME)).toMatchObject({ kind: "listed", pcs: [] });
    expect([f.registered, (await f.store.get("signin_key"))?.no, f.openable.length]).toEqual([[APP_NAME], 4, 1]);
    await readKeyPcs(f.deps, APP_NAME);
    expect(f.registered).toHaveLength(1);

    const s = await desktopSignedIn("desk-stale", "stale");
    const first = await readKeyPcs(s.deps, APP_NAME);
    expect([first.kind, await readKeyPcs(s.deps, APP_NAME), s.registered.length, s.openable]).toEqual(["no-key", first, 1, []]);

    expect(await readKeyPcs((await desktopSignedIn("desk-off", "off")).deps, APP_NAME)).toEqual({ kind: "listed", pcs: [] });

    const out = await desktopSignedIn("desk-out", "fresh");
    await out.deps.store.set("session", undefined);
    expect([await readKeyPcs(out.deps, APP_NAME), out.registered]).toEqual([{ kind: "signed-out" }, []]);
  });

  it.each(["unreachable", "failing"] as const)("retries registration after %s", async (answer) => {
    const { deps, registered } = await desktopSignedIn(`desk-${answer}`, answer);
    await expect(readKeyPcs(deps, APP_NAME)).rejects.toThrow();
    expect(await readKeyPcs(deps, APP_NAME)).toMatchObject({ kind: "listed", pcs: [] });
    expect(registered.at(-1)).toBe(APP_NAME);
  });
});

type Roster = readonly Pick<Machine, "id" | "relay" | "server_id">[];
type LinkHandlers = { signs?: (init?: RequestInit) => Response; open?: (init?: RequestInit) => Response | Promise<Response>; sign?: (init?: RequestInit) => Response | Promise<Response> };

const signsStream = (onStart?: (tell: (line: object) => void, c: ReadableStreamDefaultController<Uint8Array>) => void) =>
  new Response(new ReadableStream<Uint8Array>({ start: (c) => { const tell = (l: object) => c.enqueue(new TextEncoder().encode(`${JSON.stringify(l)}\n`)); tell({ ready: true }); onStart?.(tell, c); } }), { headers: { "content-type": "application/x-ndjson" } });

async function withDesktopLink(
  handlers: LinkHandlers,
  run: (f: { store: AccountStore; page: Page; requested: readonly string[]; checked: ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<KeyPcsDeps["check"]>>>>; checks: () => number; recheck: () => void; setRoster: (r: Roster) => Promise<void> }) => Promise<void>,
  initialRoster: Roster = [],
) {
  const { deps, store } = await desktopSignedIn("desk-driving", "fresh");
  const requested: string[] = [], checked = Promise.withResolvers<Awaited<ReturnType<KeyPcsDeps["check"]>>>();
  let checks = 0, hook: DesktopKeyPcs | undefined;
  const load = async (): Promise<KeyPcsDeps> => ({ ...deps, openable: () => [office], check: () => { checks++; return checked.promise; } });
  const preconnect = globalThis.fetch.preconnect;
  await withPage(async (page) => {
    page.stubGlobals({
      fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = String(input); requested.push(raw); const path = raw.split("?")[0]!;
        if (path === `${relayApi}/signs`) return handlers.signs ? handlers.signs(init) : signsStream();
        if (path === `${relayApi}/open` && handlers.open) return handlers.open(init);
        if (path === `${relayApi}/sign` && handlers.sign) return handlers.sign(init);
        return new Response(null, { status: 404 });
      }, { preconnect }),
    });
    function Probe({ roster }: { roster: Roster }) { hook = useDesktopKeyPcs(true, true, load, roster); return createElement(ShellPcs, hook); }
    const setRoster = (roster: Roster) => page.render(createElement(SettingsProvider, null, createElement(Probe, { roster })));
    await setRoster(initialRoster);
    await run({ store, page, requested, checked, checks: () => checks, recheck: () => hook?.recheck(office.server_id), setRoster });
  });
}

it("keeps signs stream through short hide, closes after AWAY_KEEP_MS, and re-offers when shown", async () => {
  const streams: AbortSignal[] = [], offeredOn: number[] = [], offers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let hidden = false, nextTimer = 1e9;
  const away = new Map<number, () => void>(), { setTimeout: realSet, clearTimeout: realClear } = globalThis;
  const timeComes = () => act(async () => { for (const [id, expire] of [...away]) { away.delete(id); expire(); } });
  await withGlobals({
    setTimeout: ((cb: () => void, ms?: number, ...rest: unknown[]) => ms === AWAY_KEEP_MS ? (away.set(++nextTimer, cb), nextTimer) : realSet(cb, ms, ...rest)) as unknown as typeof setTimeout,
    clearTimeout: ((id?: number) => { if (!away.delete(id as number)) realClear(id); }) as typeof clearTimeout,
  }, () => withDesktopLink({
    signs: (init) => { if (init?.signal) streams.push(init.signal); return signsStream(); },
    open: () => { offeredOn.push(streams.length); offers[offeredOn.length - 1]?.resolve(); return OPEN_OK(); },
  }, async ({ page, checked }) => {
    const doc = page.window.document;
    const restoreDoc = stubProperties(doc, { get hidden() { return hidden; }, get visibilityState() { return hidden ? "hidden" : "visible"; } });
    const show = (next: boolean) => act(async () => { hidden = !next; doc.dispatchEvent(new page.window.Event("visibilitychange")); });
    try {
      await act(async () => { checked.resolve(answered); });
      await bounded(offers[0]!.promise);
      expect(offeredOn).toEqual([1]);
      await show(false); await show(true); await timeComes();
      expect([streams.map((s) => s.aborted), offeredOn]).toEqual([[false], [1]]);
      await show(false); await timeComes();
      expect(streams.map((s) => s.aborted)).toEqual([true]);
      await show(true);
      expect(streams.map((s) => s.aborted)).toEqual([true, false]);
      await bounded(offers[1]!.promise);
      expect(offeredOn).toEqual([1, 2]);
    } finally { restoreDoc(); }
  }));
});

it("opens on reconnect and answers signs-stream challenges with the sign-in key", async () => {
  const first = Promise.withResolvers<unknown>(), reopened = Promise.withResolvers<unknown>();
  const reply = Promise.withResolvers<{ id: string; signature: string }>(), requests: unknown[] = [];
  const id = "relay-auth-1", nonce = new Uint8Array(32).fill(9);
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined, tell: ((l: object) => void) | undefined, streamCount = 0;
  await withDesktopLink({
    signs: () => { streamCount++; return signsStream((send, c) => { tell = send; stream = c; }); },
    open: (init) => {
      if (init?.method !== "POST") return new Response(null, { status: 404 });
      const body: unknown = JSON.parse(String(init.body));
      requests.push(body);
      if (streamCount === 1) { first.resolve(body); tell?.({ id, server_id: office.server_id, nonce: base64url(nonce) }); } else reopened.resolve(body);
      return OPEN_OK();
    },
    sign: (init) => { reply.resolve(JSON.parse(String(init?.body))); return new Response(null, { status: 204 }); },
  }, async ({ checked, store, requested }) => {
    expect(requests).toEqual([]);
    await act(async () => { checked.resolve(answered); });
    const key = (await store.get("signin_key"))!;
    const expected = { pc: office, public_key: key.key.public_spki };
    expect(await first.promise).toEqual(expected);
    const signed = await reply.promise;
    const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const spki = await crypto.subtle.importKey("spki", Uint8Array.from(fromBase64Url(key.key.public_spki)), algorithm, false, ["verify"]);
    const msg = new TextEncoder().encode(`ovis-relay-auth/1${"\t".repeat(32)}${office.server_id}`);
    expect([signed.id, await crypto.subtle.verify(algorithm, spki, Uint8Array.from(fromBase64Url(signed.signature)), msg)]).toEqual([id, true]);
    expect(requested.filter((u) => u.startsWith(`${relayApi}/signs`))).toEqual([`${relayApi}/signs?public_key=${key.key.public_spki}`]);
    stream?.close();
    expect([await reopened.promise, requests]).toEqual([expected, [expected, expected]]);
  });
});

it.each(["session", "signin_key"] as const)("does not send a signature if %s changes while signing", async (record) => {
  const signing = Promise.withResolvers<void>(), finish = Promise.withResolvers<ArrayBuffer>(), opened = Promise.withResolvers<void>();
  let tell: ((l: object) => void) | undefined;
  const replies: string[] = [];
  await withDesktopLink({
    signs: () => signsStream((send) => { tell = send; }),
    open: () => { opened.resolve(); return OPEN_OK(); },
    sign: (init) => { replies.push(JSON.parse(String(init?.body)).id); return new Response(null, { status: 204 }); },
  }, async ({ checked, store }) => {
    await act(async () => { checked.resolve(answered); });
    await opened.promise;
    await withProperties(crypto.subtle, { sign: async () => { signing.resolve(); return finish.promise; } }, async () => {
      tell?.({ id: "stale", server_id: office.server_id, nonce: base64url(new Uint8Array(32).fill(9)) });
      await signing.promise;
      await act(async () => { await store.set(record, undefined); finish.resolve(new ArrayBuffer(64)); });
      expect(replies).toEqual([]);
    });
  });
});

it.each(["a fresh answered check", "the conflicting roster row leaving"] as const)("keeps own-page link on refusal and retries on %s", async (trigger) => {
  const isCheck = trigger === "a fresh answered check";
  const roster: Roster = isCheck ? [] : [{ id: "paired-office", server_id: office.server_id }];
  const first = Promise.withResolvers<Response>(), arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let opens = 0;
  await withDesktopLink({
    open: () => { arrived[opens]?.resolve(); return ++opens === 1 ? first.promise : OPEN_OK(); },
  }, async ({ page, checked, checks, recheck, setRoster }) => {
    await act(async () => { checked.resolve(answered); });
    await arrived[0]!.promise;
    expect(opens).toBe(1);
    await act(async () => {
      first.resolve(isCheck ? Response.json({}, { status: 502 }) : Response.json({ error: { code: "already_listed", message: "PC already listed" } }, { status: 409 }));
    });
    expect(opens).toBe(1);
    if (!isCheck) {
      const link = page.one(`a[href="/s/${office.server_id}/"]`);
      expect([link.textContent, link.closest("li")?.getAttribute("data-pc-state")]).toEqual(["Office", "on"]);
    }
    if (isCheck) await act(async () => { recheck(); }); else await setRoster([]);
    await arrived[1]!.promise;
    expect({ opens, checks: checks() }).toEqual({ opens: 2, checks: isCheck ? 2 : 1 });
    await act(async () => { recheck(); });
    expect(opens).toBe(2);
  }, roster);
});
