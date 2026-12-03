import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request as PwRequest, Route } from "playwright-core";
import { RelayService } from "../server/relay/service.ts";
import type { FakeAccountService } from "../shared/account-service-fake.ts";
import { decodeOffer, type RelayOffer } from "../shared/relay-offer.ts";
import { appContext } from "./app-context.ts";
import { pagesResponse, type PagesSite } from "./pages-static.ts";
import { closeMarked, whileOpen } from "./relay-qa-teardown.ts";

export const HOSTED_APP_ORIGIN = "https://app.ovis.sh";
export const ACCOUNT_SERVICE_ORIGIN = "https://account.ovis.sh";
export const TEST_RELAY_URL = "wss://relay.test";
export const TEST_RELAY_LIMITS = { perAddressPerMinute: 10_000, globalPerMinute: 10_000 } as const;
export const TEST_RELAY_LIMITERS = {
  perAddress: { async limit() { return { success: true }; } },
  global: { async limit() { return { success: true }; } },
};

const REPO_ROOT = join(import.meta.dir, "..");

/** Maps a relay WebSocket URL (typically `wss://relay.test/...`) onto a local Bun relay port. */
export function localRelayAddress(port: number | (() => number), url: string): string {
  const target = new URL(url);
  const resolved = typeof port === "function" ? port() : port;
  return `ws://127.0.0.1:${resolved}${target.pathname}${target.search}`;
}

/** Races `promise` against a timer without leaving a dangling timer behind. */
export async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: not within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function relayCorsHeaders(allowOrigin: string): Record<string, string> {
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, PUT, DELETE",
  };
}

/** Builds the hosted shell (`vite build --mode shell`) into `outDir`. */
export async function buildShell(outDir: string, repo = REPO_ROOT): Promise<void> {
  const build = Bun.spawn(
    [process.execPath, "--bun", join(repo, "node_modules/.bin/vite"), "build", "--mode", "shell", "--outDir", outDir, "--emptyOutDir", "--logLevel", "warn"],
    { cwd: repo, env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  );
  const exitCode = await build.exited;
  if (exitCode !== 0) throw new Error(`Shell build failed with exit code ${exitCode}`);
}

/** Ensures a prebuilt hosted shell directory exists (`dist-shell/index.html`). */
export function requireShellDir(shellDir = join(REPO_ROOT, "dist-shell")): string {
  if (!existsSync(join(shellDir, "index.html"))) {
    throw new Error(`${shellDir} holds no shell build: run \`bun run build:shell\` first`);
  }
  return shellDir;
}

/** Builds Playwright context options matching mobile/desktop relay QA profiles. */
export function relayContextOptions(options: {
  readonly width: number;
  readonly height?: number;
  readonly theme?: "light" | "dark";
  readonly language?: string;
  readonly phone?: boolean;
  readonly deviceScaleFactor?: number;
  readonly serviceWorkers?: "allow" | "block";
}): BrowserContextOptions {
  const phone = options.phone ?? options.width < 600;
  return {
    viewport: { width: options.width, height: options.height ?? (phone ? 844 : 900) },
    ...(options.theme ? { colorScheme: options.theme } : {}),
    isMobile: phone,
    hasTouch: phone,
    deviceScaleFactor: options.deviceScaleFactor ?? (phone ? 3 : 1),
    locale: options.language === "ko" ? "ko-KR" : "en-US",
    ...(options.serviceWorkers ? { serviceWorkers: options.serviceWorkers } : {}),
  };
}

/** Opens an `appContext` and closes it with `closeMarked` in `finally` so in-flight routes tear down cleanly. */
export async function withMarkedContext<T>(
  browser: Browser,
  overrides: BrowserContextOptions,
  run: (context: BrowserContext) => Promise<T>,
): Promise<T> {
  const context = await appContext(browser, overrides);
  try {
    return await run(context);
  } finally {
    await closeMarked(context);
  }
}

/** Proxies `https://app.ovis.sh/*` requests in `context` to a local `servePagesSite` origin, safely guarded by `whileOpen`. */
export async function routeHostedApp(
  context: BrowserContext,
  siteOrigin: string,
  pattern: RegExp = /^https:\/\/app\.ovis\.sh\//,
): Promise<void> {
  await context.route(pattern, whileOpen(context, async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: `${siteOrigin}${url.pathname}${url.search}` }) });
  }));
}

/** Serves `https://app.ovis.sh/*` directly in-process from a `loadPagesSite` bundle, following local 3xx redirects. */
export async function routeHostedAppLocal(
  context: BrowserContext,
  site: PagesSite,
  pattern: RegExp = /^https:\/\/app\.ovis\.sh\//,
): Promise<void> {
  await context.route(pattern, whileOpen(context, async (route) => {
    const url = new URL(route.request().url());
    let answer = await pagesResponse(site, new Request(url));
    for (
      let location = answer.headers.get("location");
      answer.status >= 300 && answer.status < 400 && location?.startsWith("/");
      location = answer.headers.get("location")
    ) {
      answer = await pagesResponse(site, new Request(new URL(location, url)));
    }
    await route.fulfill({
      status: answer.status,
      headers: Object.fromEntries(answer.headers),
      body: Buffer.from(await answer.arrayBuffer()),
    });
  }));
}

export interface FakeAccountRouteRequest {
  readonly route: Route;
  readonly request: PwRequest;
  readonly url: URL;
  readonly pathname: string;
  readonly cors: Record<string, string>;
}

export interface FakeAccountRouteOptions {
  /** Account service URL pattern (default: `/^https:\/\/account\.ovis\.sh\//`). */
  readonly pattern?: string | RegExp;
  /** `Access-Control-Allow-Origin` value (default: `HOSTED_APP_ORIGIN`). */
  readonly allowOrigin?: string;
  /**
   * When set, converts 302 redirects targeting this prefix into an HTML meta refresh so the browser
   * navigates through the context's app route instead of hitting the real host. Set `null` to disable.
   */
  readonly redirectAppPrefix?: string | null;
  /** Optional custom handler run after CORS preflight; return `true` if the route was fulfilled. */
  readonly onRequest?: (info: FakeAccountRouteRequest) => Promise<boolean> | boolean;
  /** Optional hook notified after `fake.fetch` fulfills a request. */
  readonly afterRequest?: (method: string, pathname: string) => void;
}

/** Routes account-service requests in `context` to an in-memory `FakeAccountService` with CORS and optional redirect rewriting. */
export async function routeFakeAccountService(
  context: BrowserContext,
  fake: FakeAccountService,
  options: FakeAccountRouteOptions = {},
): Promise<void> {
  const {
    pattern = /^https:\/\/account\.ovis\.sh\//,
    allowOrigin = HOSTED_APP_ORIGIN,
    redirectAppPrefix = `${HOSTED_APP_ORIGIN}/`,
    onRequest,
    afterRequest,
  } = options;
  await context.route(pattern, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const cors = relayCorsHeaders(allowOrigin);
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    if (onRequest && await onRequest({ route, request, url, pathname, cors })) return;
    const body = request.postDataBuffer();
    const answer = await fake.fetch(
      new Request(request.url(), {
        method: request.method(),
        headers: request.headers(),
        ...(body === null ? {} : { body: new Uint8Array(body) }),
      }),
    );
    const location = answer.headers.get("location");
    if (redirectAppPrefix !== null && answer.status === 302 && location !== null && location.startsWith(redirectAppPrefix)) {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html><meta http-equiv="refresh" content="0;url=${location.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">`,
      });
      afterRequest?.(request.method(), pathname);
      return;
    }
    await route.fulfill({
      status: answer.status,
      headers: { ...Object.fromEntries(answer.headers), ...cors },
      body: Buffer.from(await answer.arrayBuffer()),
    });
    afterRequest?.(request.method(), pathname);
  });
}

/** Injects `<meta name="ovis-pc-account-service">` on `DOMContentLoaded` without rewriting HTML through a route. */
export async function addPcAccountServiceMeta(context: BrowserContext, url: string): Promise<void> {
  await context.addInitScript((serviceUrl) => document.addEventListener("DOMContentLoaded", () => {
    const meta = document.createElement("meta");
    meta.name = "ovis-pc-account-service";
    meta.content = serviceUrl;
    document.head.append(meta);
  }), url);
}

/** Seeds an account session into the page's `ovis-account` IndexedDB store. */
export async function seedAccountSession(
  page: Page,
  options: {
    readonly service: string;
    readonly account: string;
    readonly accessToken: string;
    readonly provider?: string;
    readonly refreshToken?: string;
  },
): Promise<void> {
  await page.evaluate(({ service, account, accessToken, provider, refreshToken }) => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("ovis-account", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("account"); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction("account", "readwrite");
      tx.objectStore("account").put({
        service,
        account,
        provider,
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_at: Date.now() + 3_600_000,
      }, "session");
      tx.oncomplete = () => { request.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }), {
    service: options.service,
    account: options.account,
    accessToken: options.accessToken,
    provider: options.provider ?? "github",
    refreshToken: options.refreshToken ?? "fixture-refresh",
  });
}

export interface SyncedRelayService {
  readonly service: RelayService;
  readonly connect: (url: string) => WebSocket;
  readonly synced: () => Promise<void>;
  readonly resetSynced: () => Promise<void>;
}

/** Creates a `RelayService` wired to a local Bun relay port, exposing a resettable `sync` promise. */
export function createSyncedRelayService(options: {
  readonly stateDir: string;
  readonly relay?: string;
  readonly relayPort: number | (() => number);
  readonly pairCodeRelay?: string;
  readonly RelayServiceClass?: typeof RelayService;
  readonly onSocket?: (socket: WebSocket, url: string) => void;
}): SyncedRelayService {
  let synced = Promise.withResolvers<void>();
  const connect = (url: string): WebSocket => {
    const target = new URL(url);
    const socket = new WebSocket(localRelayAddress(options.relayPort, url));
    if (!target.searchParams.has("connection_id")) {
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && event.data.includes('"sync"')) synced.resolve();
      });
    }
    options.onSocket?.(socket, url);
    return socket;
  };
  const ServiceClass = options.RelayServiceClass ?? RelayService;
  const service = new ServiceClass({
    stateDir: options.stateDir,
    relay: options.relay ?? TEST_RELAY_URL,
    ...(options.pairCodeRelay !== undefined ? { pairCodeRelay: options.pairCodeRelay } : {}),
    connect,
  });
  return {
    service,
    connect,
    synced: () => synced.promise,
    resetSynced: () => {
      synced = Promise.withResolvers<void>();
      return synced.promise;
    },
  };
}

/** Sends an authenticated local POST request to a PC's `/api/relay*` endpoint. */
export function postRelayApi(
  base: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/api/relay${path}`, {
    method: "POST",
    headers: {
      origin: base,
      "x-herdr-update": "1",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Turns on a PC's relay via `POST /api/relay/start` and waits for its control socket to sync. */
export async function startPcRelay(
  base: string,
  synced: Promise<void>,
  label = "the PC's relay synced",
  timeoutMs = 15_000,
): Promise<void> {
  const response = await postRelayApi(base, "/start");
  if (response.status !== 200) {
    assert.equal(response.status, 200, `${label} start failed: ${await response.text()}`);
  }
  await bounded(synced, label, timeoutMs);
}

/** Requests a pairing offer via `POST /api/relay/offer` and decodes it. */
export async function fetchPcOffer(base: string, name?: string): Promise<RelayOffer> {
  const response = await postRelayApi(base, "/offer");
  const body = await response.text();
  assert.equal(response.status, 200, `offer${name ? ` (${name})` : ""}: ${body}`);
  const offer = decodeOffer((JSON.parse(body) as { url: string }).url);
  assert.ok(offer, `${name ?? "the PC"} gave no offer`);
  return name === undefined ? offer : { ...offer, name };
}
