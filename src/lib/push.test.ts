import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, useLayoutEffect } from "react";
import { DEFAULT_ALERTS } from "../../shared/notify-policy.ts";
import { ApiError } from "./api.ts";
import { fakeIndexedDB, type FakeIndexedDB } from "./indexedDB.fake.ts";
import { notificationState, refreshNotificationState, requestNotificationPermission } from "./notifications.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { ensurePushSubscription, pushSupported, registerPendingPush, removePushSubscription, testDevicePush } from "./push.ts";
import { confirmation } from "./pushConfirm.ts";
import { indexedDeviceStore, indexedPendingPush } from "./relay/device.ts";
import { stubGlobals } from "./test-helpers.ts";
import { useNotificationSwitch } from "./useNotifications.ts";

const SERVER_KEY = Buffer.from(new Uint8Array(65).fill(4)).toString("base64url");
const SERVER_KEY_BUF = new Uint8Array(65).fill(4).buffer;
const OTHER_KEY = new Uint8Array(65).fill(7).buffer;
const SW_SOURCE = readFileSync(join(import.meta.dir, "..", "..", "public", "sw.js"), "utf8");

interface StandInSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer };
  unsubscribed: boolean;
  unsubscribe(): Promise<boolean>;
  toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } };
}

let page: Page;
let live: StandInSubscription | null;
let issued: number;
let registered: string[];
let retired: Set<string>;

function standIn(endpoint: string, key: ArrayBuffer): StandInSubscription {
  return {
    endpoint, options: { applicationServerKey: key }, unsubscribed: false,
    async unsubscribe() { this.unsubscribed = true; if (live === this) live = null; return true; },
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
  };
}

beforeEach(() => {
  page = openPage();
  live = null;
  issued = 0;
  registered = [];
  retired = new Set();
  const pushManager = {
    getSubscription: async () => live,
    subscribe: async (options: { applicationServerKey: Uint8Array }) => {
      issued += 1;
      const k = options.applicationServerKey;
      return (live = standIn(`https://push.example/${issued}`, k.buffer.slice(k.byteOffset, k.byteOffset + k.byteLength) as ArrayBuffer));
    },
  };
  Object.defineProperty(globalThis.navigator, "serviceWorker", { configurable: true, value: { ready: Promise.resolve({ pushManager }), getRegistration: async () => ({ pushManager }) } });
  page.stubGlobals({
    PushManager: class {},
    Notification: { permission: "granted" },
    fetch: (async (url: string, init?: RequestInit) => {
      if (url === "/api/push") return Response.json({ public_key: SERVER_KEY });
      if (url === "/api/push/subscribe" && init?.method === "POST") {
        const endpoint = (JSON.parse(String(init.body)) as { subscription: { endpoint: string } }).subscription.endpoint;
        if (retired.has(endpoint)) return Response.json({ error: { code: "subscription_gone", message: "retired" } }, { status: 410 });
        registered.push(endpoint);
        return new Response(null, { status: 204 });
      }
      if (url === "/api/push/subscribe" && init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    }) as typeof fetch,
  });
});

afterEach(() => page.close());

describe("ensurePushSubscription", () => {
  it("gives overlapping callers one subscription, not two where only the later survives", async () => {
    const [fromClick, fromEffect] = await Promise.all([ensurePushSubscription(), ensurePushSubscription()]);
    expect([issued, fromClick, fromEffect, registered]).toEqual([1, live!.endpoint, live!.endpoint, [live!.endpoint]]);
  });

  it("reuses the live subscription on a later load and registers it again", async () => {
    const first = await ensurePushSubscription();
    const again = await ensurePushSubscription();
    expect([issued, again, registered]).toEqual([1, first, [first!, first!]]);
  });

  it("replaces a subscription made for another server key", async () => {
    const stale = (live = standIn("https://push.example/stale", OTHER_KEY));
    expect([await ensurePushSubscription(), stale.unsubscribed, registered]).toEqual(["https://push.example/1", true, ["https://push.example/1"]]);
  });

  it("drops a subscription the server says its push service retired and registers a fresh one", async () => {
    const first = await ensurePushSubscription();
    const old = live!;
    retired.add(first!);
    const repaired = await ensurePushSubscription();
    expect([old.unsubscribed, issued, repaired, registered]).toEqual([true, 2, "https://push.example/2", [first!, "https://push.example/2"]]);
  });

  it("gives up when the browser still holds the retired endpoint after unsubscribing", async () => {
    await ensurePushSubscription();
    const stuck = live!;
    stuck.unsubscribe = async () => true;
    retired.add(stuck.endpoint);
    await expect(ensurePushSubscription()).rejects.toMatchObject({ code: "subscription_gone" });
    expect(issued).toBe(1);
  });

  it("does nothing until notifications are allowed", async () => {
    Object.assign(globalThis, { Notification: { permission: "default" } });
    expect([await ensurePushSubscription(), issued, registered]).toEqual([null, 0, []]);
  });
});

const setFetch = (fn: (url: string, init?: RequestInit) => Promise<Response>) => { globalThis.fetch = fn as unknown as typeof fetch; };

describe("testDevicePush", () => {
  it("tests only this browser's current endpoint without registering it again", async () => {
    live = standIn("https://push.example/existing", OTHER_KEY);
    const calls: Array<[string, RequestInit | undefined]> = [];
    setFetch(async (url, init) => { calls.push([url, init]); return new Response(null, { status: 204 }); });
    const tested: string[] = [];
    expect(await testDevicePush((e) => { tested.push(e); })).toBe("sent");
    expect([tested, calls.length, calls[0]![0], calls[0]![1]?.method, JSON.parse(String(calls[0]![1]?.body)), issued, registered])
      .toEqual([["https://push.example/existing"], 1, "/api/push/test", "POST", { endpoint: live.endpoint }, 0, []]);
  });

  it("records what the test came to as the subscription's confirmation, where the PC keeps no delivery record", async () => {
    live = standIn("https://push.example/existing", OTHER_KEY);
    setFetch(async () => Response.json({ error: { code: "push_failed", message: "push service 502" } }, { status: 502 }));
    await expect(testDevicePush()).rejects.toBeInstanceOf(ApiError);
    expect(confirmation("https://push.example/existing")).toBe(false);
    setFetch(async () => new Response(null, { status: 204 }));
    expect([await testDevicePush(), confirmation("https://push.example/existing")]).toEqual(["sent", true]);
    setFetch(async () => Response.json({ error: { code: "read_only", message: "watch" } }, { status: 403 }));
    await expect(testDevicePush()).rejects.toBeInstanceOf(ApiError);
    expect(confirmation("https://push.example/existing")).toBe(true);
  });

  it("reports a missing browser subscription without creating a replacement", async () => {
    expect([await testDevicePush(), issued, registered]).toEqual(["missing", 0, []]);
  });

  it.each([[404, "subscription_not_found"], [502, "push_failed"]] as const)("preserves the server's %s %s result", async (status, code) => {
    live = standIn("https://push.example/stale", OTHER_KEY);
    setFetch(async () => Response.json({ error: { code, message: code } }, { status }));
    const error = await testDevicePush().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect([(error as ApiError).code, issued]).toEqual([code, 0]);
  });

  it("does not ask for permission or send a push after permission is revoked", async () => {
    Object.assign(globalThis, { Notification: { permission: "denied" } });
    expect([await testDevicePush(), issued]).toEqual(["permission", 0]);
  });

  it("handles a browser without push support", async () => {
    delete (globalThis.navigator as { serviceWorker?: unknown }).serviceWorker;
    expect(await testDevicePush()).toBe("unsupported");
  });
});

it("removes a registration still in flight when the bell is turned off", async () => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const base = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => { if (args[0] === "/api/push") { entered.resolve(); await release.promise; } return base(...args); }) as typeof fetch;
  const enable = ensurePushSubscription();
  await entered.promise;
  const disable = removePushSubscription();
  release.resolve();
  await Promise.all([enable, disable]);
  expect([registered, live]).toEqual([["https://push.example/1"], null]);
});

it("still cleans up the browser subscription when registration fails", async () => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const base = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (args[0] === "/api/push/subscribe" && args[1]?.method === "POST") { entered.resolve(); await release.promise; return new Response(null, { status: 503 }); }
    return base(...args);
  }) as typeof fetch;
  const enable = ensurePushSubscription().catch(() => null);
  await entered.promise;
  const subscription = live!;
  const disable = removePushSubscription();
  release.resolve();
  await Promise.all([enable, disable]);
  expect([subscription.unsubscribed, live]).toEqual([true, null]);
});

describe("in the phone app", () => {
  const KEYS = { p256dh: Buffer.from(new Uint8Array(65).fill(9)).toString("base64url"), auth: Buffer.from(new Uint8Array(16).fill(3)).toString("base64url") };
  let app: { permission: string; answer: string; saved: string | null; made: number; calls: string[]; checkGate: Promise<void> | null };
  let sent: Array<{ url: string; method: string | undefined; body: unknown }>;
  const subscription = (endpoint: string) => ({ endpoint, expirationTime: null, keys: KEYS });

  function standInApp(plugins: string[]) {
    page.stubGlobals({
      Capacitor: {
        isNativePlatform: () => true,
        PluginHeaders: plugins.map((name) => ({ name })),
        nativePromise: async (plugin: string, method: string, options: Record<string, unknown>) => {
          app.calls.push(`${plugin}.${method}`);
          if (method === "checkPermissions") { const r = app.permission; if (app.checkGate) await app.checkGate; return { notifications: r }; }
          if (method === "requestPermissions") { if (app.permission.startsWith("prompt")) app.permission = app.answer; return { notifications: app.permission }; }
          if (method === "subscribe") { expect(options).toEqual({ applicationServerKey: SERVER_KEY }); app.saved ??= `https://push.ovis.sh/v1/push/${++app.made}`; return { subscription: subscription(app.saved) }; }
          if (method === "getSubscription") return { subscription: app.saved === null ? null : subscription(app.saved) };
          if (method === "unsubscribe") app.saved = null;
          return undefined;
        },
      },
    });
  }

  beforeEach(async () => {
    delete (globalThis.navigator as { serviceWorker?: unknown }).serviceWorker;
    Object.assign(globalThis, { PushManager: undefined, Notification: undefined });
    app = { permission: "granted", answer: "granted", saved: null, made: 0, calls: [], checkGate: null };
    sent = [];
    const server = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url !== "/api/push") sent.push({ url, method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
      return url === "/api/push/test" ? new Response(null, { status: 204 }) : server(url, init);
    }) as typeof fetch;
    standInApp(["HerdrShell", "OvisPush"]);
    await refreshNotificationState();
  });

  function pcRefusesRemoval() {
    const server = globalThis.fetch;
    let refusal = Promise.withResolvers<void>();
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url !== "/api/push/subscribe" || init?.method !== "DELETE") return server(url, init);
      refusal.resolve();
      return new Response(null, { status: 503 });
    }) as typeof fetch;
    return { nextRefusal: () => (refusal = Promise.withResolvers<void>()).promise, answer: () => { globalThis.fetch = server; } };
  }

  function SwitchPage({ alertsOn, onEnableLayout }: { alertsOn: boolean; onEnableLayout?: () => void }) {
    useNotificationSwitch({ updateSettings: () => {}, locked: false, notifications: "granted", setNotifications: () => {}, alerts: DEFAULT_ALERTS, alertsRef: { current: DEFAULT_ALERTS }, alertsOn, setPushOn: () => {} });
    useLayoutEffect(() => { if (alertsOn) onEnableLayout?.(); }, [alertsOn, onEnableLayout]);
    return null;
  }

  it("asks the app whether it may notify, as the page has no Notification", async () => {
    for (const [answer, state] of [["granted", "granted"], ["denied", "denied"], ["prompt", "default"], ["prompt-with-rationale", "default"]] as const) {
      app.permission = answer;
      expect([await refreshNotificationState(), notificationState()]).toEqual([state, state]);
    }
    expect([await requestNotificationPermission(), notificationState(), app.calls.filter((c) => c === "OvisPush.requestPermissions").length]).toEqual(["granted", "granted", 1]);
  });

  it("keeps the permission the user just gave when an older check answers after it, and subscribes", async () => {
    app.permission = "prompt";
    await refreshNotificationState();
    const held = Promise.withResolvers<void>();
    app.checkGate = held.promise;
    const late = refreshNotificationState();
    app.checkGate = null;
    expect(await requestNotificationPermission()).toBe("granted");
    held.resolve();
    expect([await late, notificationState(), await ensurePushSubscription(), app.calls.includes("OvisPush.subscribe"), registered])
      .toEqual(["granted", "granted", "https://push.ovis.sh/v1/push/1", true, ["https://push.ovis.sh/v1/push/1"]]);
    app.permission = "denied";
    expect(await refreshNotificationState()).toBe("denied");
  });

  it("subscribes through the app with the PC's key and hands the PC the app's subscription", async () => {
    expect(pushSupported()).toBe(true);
    const endpoint = await ensurePushSubscription({ input: true, done: "long" });
    expect([endpoint, sent]).toEqual(["https://push.ovis.sh/v1/push/1", [{ url: "/api/push/subscribe", method: "POST", body: { subscription: subscription(endpoint!), alerts: { input: true, done: "long" } } }]]);
    expect([await ensurePushSubscription(), app.made, registered]).toEqual([endpoint, 1, [endpoint!, endpoint!]]);
  });

  it("does not subscribe until the app may notify", async () => {
    app.permission = "denied";
    await refreshNotificationState();
    expect([await ensurePushSubscription(), app.calls.includes("OvisPush.subscribe"), sent]).toEqual([null, false, []]);
  });

  it("has the app make a new relay endpoint when the PC says the kept one is retired", async () => {
    const first = await ensurePushSubscription();
    retired.add(first!);
    app.calls = [];
    const repaired = await ensurePushSubscription();
    expect([repaired, app.calls, registered]).toEqual(["https://push.ovis.sh/v1/push/2", ["OvisPush.subscribe", "OvisPush.unsubscribe", "OvisPush.subscribe"], [first!, repaired!]]);
  });

  it("has the PC forget the subscription first, then the app, when alerts are turned off", async () => {
    const endpoint = await ensurePushSubscription();
    sent = [];
    await removePushSubscription();
    expect([sent, app.saved]).toEqual([[{ url: "/api/push/subscribe", method: "DELETE", body: { endpoint } }], null]);
    app.calls = [];
    await removePushSubscription();
    expect(app.calls).toEqual(["OvisPush.getSubscription"]);
  });

  it("keeps the app's endpoint when the PC could not forget it, so the next removal still reaches the PC", async () => {
    const endpoint = await ensurePushSubscription();
    sent = [];
    const pc = pcRefusesRemoval();
    await expect(removePushSubscription()).rejects.toBeInstanceOf(ApiError);
    expect([app.saved, app.calls.includes("OvisPush.unsubscribe")]).toEqual([endpoint, false]);
    pc.answer();
    await removePushSubscription();
    expect([sent, app.saved]).toEqual([[{ url: "/api/push/subscribe", method: "DELETE", body: { endpoint } }], null]);
  });

  async function mountWithRefusedRemoval(onEnableLayout?: () => void) {
    const endpoint = (await ensurePushSubscription())!;
    const pc = pcRefusesRemoval();
    await expect(removePushSubscription()).rejects.toBeInstanceOf(ApiError);
    const view = page.window.document;
    Object.defineProperty(view, "visibilityState", { configurable: true, value: "visible" });
    const refusedAtLoad = pc.nextRefusal();
    await page.render(createElement(SwitchPage, { alertsOn: false, ...(onEnableLayout ? { onEnableLayout } : {}) }));
    await refusedAtLoad;
    return { endpoint, pc, view };
  }

  it("tries a removal the PC did not take again at load and when the app comes back into view", async () => {
    const forgotten = Promise.withResolvers<void>();
    const capacitor = (globalThis as unknown as { Capacitor: { nativePromise: (p: string, m: string, o?: Record<string, unknown>) => Promise<unknown> } }).Capacitor;
    const native = capacitor.nativePromise;
    capacitor.nativePromise = async (p, m, o) => { const ans = await native(p, m, o); if (m === "unsubscribe") forgotten.resolve(); return ans; };
    const { endpoint, pc, view } = await mountWithRefusedRemoval();
    sent = [];
    expect(app.saved).toBe(endpoint);
    pc.answer();
    await act(async () => { view.dispatchEvent(new page.window.Event("visibilitychange")); });
    await forgotten.promise;
    expect([sent, app.saved]).toEqual([[{ url: "/api/push/subscribe", method: "DELETE", body: { endpoint } }], null]);
  });

  it("preserves push when visibility changes during the alerts reenable commit", async () => {
    const view = page.window.document;
    const onEnableLayout = () => view.dispatchEvent(new page.window.Event("visibilitychange"));
    const { endpoint, pc } = await mountWithRefusedRemoval(onEnableLayout);
    pc.answer();
    const registeredAgain = Promise.withResolvers<void>();
    const server = globalThis.fetch;
    setFetch(async (url, init) => { const res = await server(url, init); if (url === "/api/push/subscribe" && init?.method === "POST") registeredAgain.resolve(); return res; });
    sent = [];
    await page.render(createElement(SwitchPage, { alertsOn: true, onEnableLayout }));
    await registeredAgain.promise;
    expect([sent.filter(({ method }) => method === "DELETE"), app.saved]).toEqual([[], endpoint]);
  });

  it("tests the app's kept subscription without making one", async () => {
    expect([await testDevicePush(), app.calls.includes("OvisPush.subscribe")]).toEqual(["missing", false]);
    const endpoint = await ensurePushSubscription();
    sent = [];
    expect([await testDevicePush(), sent]).toEqual(["sent", [{ url: "/api/push/test", method: "POST", body: { endpoint } }]]);
  });

  it("never calls an app that has no push plugin", async () => {
    standInApp(["HerdrShell"]);
    app.calls = [];
    expect([pushSupported(), notificationState(), await ensurePushSubscription(), await testDevicePush()]).toEqual([false, "unsupported", null, "unsupported"]);
    await removePushSubscription();
    expect(app.calls).toEqual([]);
  });
});

it("preserves a rapid on-off-on sequence instead of reusing a subscription being removed", async () => {
  const [enable, disable, reenable] = [ensurePushSubscription(), removePushSubscription(), ensurePushSubscription()];
  await Promise.all([enable, disable, reenable]);
  expect([issued, await reenable, live!.unsubscribed]).toEqual([2, live!.endpoint, false]);
});

describe("a subscription the hosted shell's worker kept while no window could tell the PC", () => {
  const SERVER = "0123456789abcdef0123456789abcdef";
  const OTHER = "fedcba9876543210fedcba9876543210";
  const SCOPE = `https://app.test/s/${SERVER}/`;
  let db: FakeIndexedDB;
  let calls: { method: string; endpoint: string }[];
  let online: boolean;
  let refusal: number | null;
  let restoreIdb: () => void;

  const sub = (name: string, key: ArrayBuffer | null = null) => ({
    endpoint: `https://push.example/${name}`, options: { applicationServerKey: key },
    toJSON: () => ({ endpoint: `https://push.example/${name}`, expirationTime: null, keys: { p256dh: "p", auth: "a" } }),
  });

  async function rotate(change: { oldSubscription?: unknown; newSubscription?: unknown }, windows: { url: string; postMessage: (data: unknown) => void }[] = []) {
    const listeners = new Map<string, (event: unknown) => void>();
    const workerFetches: string[] = [];
    const self = {
      registration: { scope: SCOPE, pushManager: { subscribe: async () => sub("resubscribed") } },
      clients: { matchAll: async () => windows },
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    };
    new Function("self", "indexedDB", "fetch", SW_SOURCE)(self, db.factory, async (url: string) => { workerFetches.push(url); return new Response(null, { status: 404 }); });
    let done: Promise<unknown> = Promise.resolve();
    listeners.get("pushsubscriptionchange")!({ ...change, waitUntil: (work: Promise<unknown>) => { done = work; } });
    await done;
    return workerFetches;
  }

  beforeEach(() => {
    db = fakeIndexedDB();
    restoreIdb = stubGlobals({ indexedDB: db.factory });
    calls = [];
    online = true;
    refusal = null;
    const server = globalThis.fetch;
    globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
      const [url, init] = args;
      if (url === "/api/push/subscribe") {
        if (!online) throw new TypeError("Failed to fetch");
        const body = JSON.parse(String(init?.body)) as { subscription?: { endpoint: string }; endpoint?: string };
        calls.push({ method: init?.method ?? "GET", endpoint: body.subscription?.endpoint ?? body.endpoint ?? "" });
        if (refusal !== null) return Response.json({ error: { code: "invalid_subscription", message: "no" } }, { status: refusal });
      }
      return server(...args);
    }, { preconnect: server.preconnect });
  });

  afterEach(() => restoreIdb());

  it("is stored by the PC's worker, then registered with that PC on the next start exactly once", async () => {
    const fetched = await rotate({ oldSubscription: sub("old"), newSubscription: sub("new") });
    expect([fetched, [...db.rows("pending-push").values()], db.version()]).toEqual([
      [],
      [{ server_id: SERVER, subscription: { endpoint: "https://push.example/new", expirationTime: null, keys: { p256dh: "p", auth: "a" } }, old_endpoint: "https://push.example/old" }],
      2,
    ]);
    expect([await registerPendingPush(OTHER, indexedPendingPush), calls]).toEqual([false, []]);
    expect([await registerPendingPush(SERVER, indexedPendingPush), calls, db.rows("pending-push").size])
      .toEqual([true, [{ method: "POST", endpoint: "https://push.example/new" }, { method: "DELETE", endpoint: "https://push.example/old" }], 0]);
    expect([await registerPendingPush(SERVER, indexedPendingPush), calls.length]).toEqual([false, 2]);
  });

  it("is registered once on a start with alerts allowed, where the app's own load-time registration runs too", async () => {
    await rotate({ oldSubscription: sub("old"), newSubscription: sub("new") });
    live = standIn("https://push.example/new", SERVER_KEY_BUF);
    const [recovery, load] = [registerPendingPush(SERVER, indexedPendingPush, DEFAULT_ALERTS), ensurePushSubscription(DEFAULT_ALERTS)];
    expect([await recovery, await load, calls.filter(({ method }) => method === "POST"), issued])
      .toEqual([true, "https://push.example/new", [{ method: "POST", endpoint: "https://push.example/new" }], 0]);
    await ensurePushSubscription(DEFAULT_ALERTS);
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(2);
  });

  it("still hands the PC alerts chosen otherwise than the recovery sent", async () => {
    await rotate({ newSubscription: sub("new") });
    live = standIn("https://push.example/new", SERVER_KEY_BUF);
    await Promise.all([registerPendingPush(SERVER, indexedPendingPush, DEFAULT_ALERTS), ensurePushSubscription({ ...DEFAULT_ALERTS, input: !DEFAULT_ALERTS.input })]);
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(2);
  });

  it("tells only the PC's own open windows, and still keeps it for a window that is not connected", async () => {
    const [own, other]: [unknown[], unknown[]] = [[], []];
    await rotate({ newSubscription: sub("new") }, [
      { url: `https://app.test/s/${OTHER}/`, postMessage: (d) => other.push(d) },
      { url: `${SCOPE}?pane=w1%3Ap1`, postMessage: (d) => own.push(d) },
    ]);
    expect([own, other]).toEqual([[{ type: "push-subscription-change" }], []]);
    expect(db.rows("pending-push").get(SERVER)).toMatchObject({ old_endpoint: null });
  });

  it("waits through a start that cannot reach the PC, and a second rotation keeps the endpoint the PC knows", async () => {
    await rotate({ oldSubscription: sub("a"), newSubscription: sub("b") });
    online = false;
    await expect(registerPendingPush(SERVER, indexedPendingPush)).rejects.toBeInstanceOf(TypeError);
    expect(db.rows("pending-push").size).toBe(1);
    await rotate({ oldSubscription: sub("b"), newSubscription: sub("c") });
    online = true;
    expect([await registerPendingPush(SERVER, indexedPendingPush), calls, db.rows("pending-push").size])
      .toEqual([true, [{ method: "POST", endpoint: "https://push.example/c" }, { method: "DELETE", endpoint: "https://push.example/a" }], 0]);
  });

  it("is dropped once the PC refused it, so no start asks again", async () => {
    await rotate({ newSubscription: sub("new") });
    refusal = 400;
    await expect(registerPendingPush(SERVER, indexedPendingPush)).rejects.toBeInstanceOf(ApiError);
    expect(db.rows("pending-push").size).toBe(0);
  });

  it("goes with the PC when the phone forgets it (a revoked PC's subscription is never registered)", async () => {
    await rotate({ newSubscription: sub("new") });
    await indexedDeviceStore.remove(SERVER);
    expect([db.rows("pending-push").size, await registerPendingPush(SERVER, indexedPendingPush), calls]).toEqual([0, false, []]);
  });

  it("subscribes again with the old key when the browser gave no new subscription", async () => {
    await rotate({ oldSubscription: sub("old", SERVER_KEY_BUF) });
    expect(db.rows("pending-push").get(SERVER)).toMatchObject({ subscription: { endpoint: "https://push.example/resubscribed" }, old_endpoint: "https://push.example/old" });
  });
});
