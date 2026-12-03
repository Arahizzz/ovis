import { afterAll, beforeAll, spyOn } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeAccountService } from "../../shared/account-service-fake.ts";
import { createServer } from "../index.ts";
import { DEVICE_COOKIE } from "../auth.ts";
import type { DirectCarrier } from "../relay/direct.ts";
import { relayIdentityPath, rotateRelayIdentity } from "../relay/identity.ts";
import type { RelaySession } from "../relay/session.ts";
import { bounded, relayConnection } from "../relay/test-helpers.ts";
import { ask } from "./pairing.test-helpers.ts";
import type { applyAccountRecords } from "./records.ts";

export const V057 = "acab7685663bebc0ce2e93c75b4e3c4048d9f0bb";
const RELEASE = { "v0.5.6": "c482ad601132ebb80c0013f9d9063d474eac96c1", "v0.5.7": V057 } as const;
export type AppServer = ReturnType<typeof createServer>;
export type V057Release = Awaited<ReturnType<typeof v057Fixture>>;

export function hasReleaseFixtures(...tags: (keyof typeof RELEASE)[]): boolean {
  if (process.env.CI) return true; // CI must fail, rather than silently dropping the release matrix.
  const missing = (tags.length ? tags : ["v0.5.7"] as const).filter(tag =>
    Bun.spawnSync(["git", "cat-file", "-e", `${RELEASE[tag]}^{commit}`], {
      cwd: join(import.meta.dir, "../.."), env: { ...process.env, GIT_MASTER: "1" }, stdout: "ignore", stderr: "ignore",
    }).exitCode !== 0);
  if (missing.length > 0) {
    console.warn(`Skipping release-backed upgrade tests: missing ${missing.join(", ")} (${missing.map(tag => `git fetch origin tag ${tag}`).join("; ")})`);
  }
  return missing.length === 0;
}

/** Run the release's own writers in disposable state, not Step 2 with an option flipped. */
export async function v057Fixture(checkout: string, tag: keyof typeof RELEASE = "v0.5.7") {
  const repo = join(import.meta.dir, "../..");
  const archive = Bun.spawnSync(["git", "archive", RELEASE[tag]], { cwd: repo, env: { ...process.env, GIT_MASTER: "1" } });
  if (archive.exitCode !== 0) throw new Error(`Need the ${tag} release object (git fetch origin tag ${tag}): ${archive.stderr.toString()}`);
  await new Bun.Archive(archive.stdout).extract(checkout);
  symlinkSync(join(repo, "node_modules"), join(checkout, "node_modules"), "junction");
  const release: { readonly createServer: typeof createServer } = await import(join(checkout, "server/index.ts"));
  const direct: { DirectCarrier: typeof DirectCarrier } = await import(join(checkout, "server/relay/direct.ts"));
  const relay: { RelaySession: typeof RelaySession } = await import(join(checkout, "server/relay/session.ts"));
  const records: { applyAccountRecords: typeof applyAccountRecords } = await import(join(checkout, "server/account/records.ts"));
  const start = (stateDir: string, options: Pick<NonNullable<Parameters<typeof createServer>[0]>, "siblingStateDir" | "accountOpensAll" | "accountService" | "desktopOwner"> = {}) => release.createServer({
    port: 0, hostname: "127.0.0.1", stateDir, token: "matrix-owner", sidecar: false,
    tailscaleOwner: null, accountOpensAll: false, accountService: { url: "off" }, ...options,
  });
  return Object.assign(start, direct, relay, records);
}

export function useV057(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const available = hasReleaseFixtures();
  let release!: V057Release;
  beforeAll(async () => { if (available) release = await v057Fixture(join(root, "release")); }, 30_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  return {
    available,
    root,
    dir: (sub = "pc-") => mkdtempSync(join(root, sub)),
    get release() { return release; },
  };
}

export function startUpgraded(stateDir: string, options: Partial<Parameters<typeof createServer>[0]> = {}): AppServer {
  return createServer({
    stateDir, port: 0, hostname: "127.0.0.1", token: "matrix-owner",
    tailscaleOwner: null, sidecar: false, accountOpensAll: true, accountService: { url: "off" }, ...options,
  });
}

export async function withApp<T>(app: AppServer, fn: (app: AppServer) => Promise<T> | T): Promise<T> {
  try { return await fn(app); } finally { await app.stop(); }
}

export function pairBrowser(app: AppServer, label: string, now?: number) {
  const { devices } = app.context.services;
  const paired = devices.pair(devices.startPairing(now).code, label, "drive", now);
  if (!paired) throw new Error(`could not pair ${label}`);
  return paired;
}

export function pairMember(app: AppServer, label: string, key: string, account: string, now?: number): string {
  const { devices } = app.context.services;
  const paired = devices.pairRelay(devices.startPairing(now).code, label, key, now);
  if (!paired || !devices.linkAccountKey(paired.device.id, key, key, account)) throw new Error(`could not link ${label}`);
  return paired.device.id;
}

export function makeSiblingDirs(root: string, prefix = "pc-", shareIdentity = true) {
  const dir = mkdtempSync(join(root, prefix));
  const a = join(dir, "a");
  const b = join(dir, "b");
  mkdirSync(a);
  mkdirSync(join(b, "relay"), { recursive: true });
  const identity = rotateRelayIdentity(a);
  if (shareIdentity) copyFileSync(relayIdentityPath(a), relayIdentityPath(b));
  return { dir, a, b, identity };
}

export function matrixFetch(port: number, path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const origin = `http://127.0.0.1:${port}`;
  return fetch(origin + path, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers: { origin, authorization: "Bearer matrix-owner", "x-herdr-machine": "1", ...options.headers },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

export function postSafetyRecord(service: FakeAccountService, account: string, record: unknown) {
  return service.fetch(new Request("https://account.test/v1/safety-records", {
    method: "POST",
    headers: { authorization: `Bearer ${service.issueToken(account)}` },
    body: JSON.stringify({ record }),
  }));
}

export async function withWall<T>(at: number | (() => number), fn: () => Promise<T> | T): Promise<T> {
  const wall = typeof at === "function" ? spyOn(Date, "now").mockImplementation(at) : spyOn(Date, "now").mockReturnValue(at);
  try { return await fn(); } finally { wall.mockRestore(); }
}

export async function relayDeviceStatus(
  stateDir: string,
  app: AppServer,
  serverId: string,
  creds: { id: string; keys: CryptoKeyPair; publicKey: string },
  sessionCtor?: typeof RelaySession,
): Promise<number> {
  const closes: (() => void)[] = [];
  try {
    const link = await relayConnection({ stateDir, app, closes, close() {} }, { serverId }, sessionCtor);
    return await bounded(link.auth(creds).then(async () => (await ask(link, "/api/devices")).status, () => 401));
  } finally { for (const close of closes) close(); }
}

export function credentialStatus(port: number, token: string): Promise<number> {
  return fetch(`http://127.0.0.1:${port}/api/devices`, { headers: {
    cookie: `${DEVICE_COOKIE}=${token}`, "x-forwarded-for": "100.64.0.9",
  } }).then(async response => { await response.arrayBuffer(); return response.status; });
}
