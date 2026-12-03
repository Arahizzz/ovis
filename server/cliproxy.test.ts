import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CLIProxyLogin } from "../shared/protocol.ts";
import { requiresAuth } from "./auth.ts";
import { CLIProxyService } from "./cliproxy.ts";
import { startFakeCLIProxy } from "./cliproxy.fake.ts";
import { CLIProxyRoutes } from "./cliproxy-routes.ts";
import { guardLibrary } from "./owner-guard.ts";
import { tempTracker, withTestServer } from "./server-test-helpers.ts";
import { FRESH_MS, MIN_REFRESH_MS, UsageService, type UsageContext } from "./usage.ts";

const KEY = "test-management-secret-not-in-responses";
const ALICE = "claude:cliproxy:claude-a.json";
const BOB = "codex:cliproxy:codex-b.json";
const tracker = tempTracker("cliproxy-test-");
let dir: string;
let fake: ReturnType<typeof startFakeCLIProxy>;
let service: CLIProxyService;
let routes: CLIProxyRoutes;

const call = (path = "", init: RequestInit = {}) => routes.handle(new Request(`http://localhost/api/cliproxy${path}`, init));
const send = (path: string, body: unknown) => call(path, { method: path ? "POST" : "PUT", body: JSON.stringify(body) });
const configure = (key = KEY) => send("", { url: fake.server.url.origin, management_key: key });
const putConfig = (svc: CLIProxyService, url = fake.server.url.origin, key = KEY) =>
  new CLIProxyRoutes(svc).handle(new Request("http://localhost/api/cliproxy", { method: "PUT", body: JSON.stringify({ url, management_key: key }) }));
const reads = (hub = fake) => hub.calls.filter((e) => e.path === "/requests/api-call").map((e) => (e.body as { auth_index: string }).auth_index);
const addClaudeC = () => fake.files.push({ ...fake.files[0]!, name: "claude-c.json", email: "claude-c@example.test", auth_index: "c" });
const moveAlice = () => Object.assign(fake.files[0]!, { name: "new.json", auth_index: "m" });
const hiddenPath = () => join(dir, "cliproxy-hidden.json");
const usageCtx = (): UsageContext => ({ home: dir, env: {}, platform: "linux", fetch, now: Date.now, keychain: async () => ({ status: "missing" }), run: async () => null, has: () => true });

const withTime = async (fn: (start: number) => Promise<void>) => {
  const start = Date.now();
  try { setSystemTime(start); await fn(start); } finally { setSystemTime(); }
};
const withOtherHub = async (fn: (other: ReturnType<typeof startFakeCLIProxy>) => Promise<void>) => {
  const other = startFakeCLIProxy(KEY);
  try { await fn(other); } finally { other.server.stop(true); }
};
const restartSvc = (hidden: () => ReadonlySet<string>, whole?: () => boolean) => {
  const s = new CLIProxyService(dir);
  s.skipAccounts(hidden, whole);
  return s;
};
const restartReport = (hidden: ReadonlySet<string>) => restartSvc(() => hidden).report(false, hidden);
const freshReport = (svc: CLIProxyService, hidden: ReadonlySet<string>) => { svc.invalidate(); return svc.report(false, hidden); };
const readsDuring = async (fn: () => Promise<unknown>, hub = fake) => { const n = reads(hub).length; await fn(); return reads(hub).slice(n); };

const seedHidden = async (keys: string[] = [ALICE], opts: { addC?: boolean; invalidateBefore?: boolean; save?: boolean } = {}) => {
  if (opts.addC) addClaudeC();
  await configure();
  await service.report();
  if (opts.invalidateBefore) service.invalidate();
  let hidden = new Set(keys);
  service.skipAccounts(() => hidden);
  if (opts.save !== false) service.hiddenChanged();
  return {
    get hidden() { return hidden; },
    set hidden(next: Set<string>) { hidden = next; },
    rehide(next: string[] = keys) { hidden = new Set(); service.hiddenChanged(); hidden = new Set(next); service.hiddenChanged(); },
  };
};

beforeEach(() => {
  dir = tracker.make();
  fake = startFakeCLIProxy(KEY);
  service = new CLIProxyService(dir);
  routes = new CLIProxyRoutes(service);
});
afterEach(() => { fake.server.stop(true); tracker.cleanup(); });

describe("CLIProxyAPI v8", () => {
  it.each([
    ["invalid JSON", `garbage ${KEY}`],
    ["invalid fields", JSON.stringify({ url: 42, management_key: KEY })],
    ["invalid URL", JSON.stringify({ url: "not-a-url", management_key: KEY })],
    ["unreadable file", null],
  ])("treats the hub as unconfigured when configuration has %s", async (_name, content) => {
    const path = join(dir, "cliproxy.json");
    if (content === null) mkdirSync(path);
    else writeFileSync(path, content);
    const restored = new CLIProxyService(dir);
    const response = await new CLIProxyRoutes(restored).handle(new Request("http://localhost/api/cliproxy"));
    const status = await response.json();
    expect(response.status).toBe(200);
    expect(status).toMatchObject({ configured: false, ok: false, problem: expect.any(String) });
    expect(JSON.stringify(status)).not.toContain(KEY);
    expect(await restored.report()).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("starts the web UI and allows removal when hub configuration is corrupt", async () => {
    writeFileSync(join(dir, "cliproxy.json"), "garbage");
    await withTestServer({ stateDir: dir, machines: false, registerBridge: false, terminalAttach: false, sidecar: false }, async (app) => {
      expect((await app.fetch("/api/health?scope=bridge")).status).toBe(200);
      expect(await (await app.fetch("/api/cliproxy")).json()).toMatchObject({ configured: false, ok: false, problem: expect.any(String) });
      const removed = await app.fetch("/api/cliproxy", { method: "DELETE" });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toMatchObject({ configured: false, problem: null });
      expect(new CLIProxyService(dir).status()).toMatchObject({ configured: false, problem: null });
    });
  });

  it("checks saved and reloaded connections without fetching provider usage", async () => {
    await configure();
    expect(await (await call()).json()).toMatchObject({ configured: true, ok: true });
    const response = await new CLIProxyRoutes(new CLIProxyService(dir)).handle(new Request("http://localhost/api/cliproxy"));
    expect(await response.json()).toMatchObject({ configured: true, ok: true });
    expect(fake.calls.map((e) => e.path)).toEqual(["/credentials", "/credentials"]);
  });

  it("reports separate email accounts using existing windows when configured", async () => {
    await configure();
    const report = await service.report();
    expect(report.map((e) => [e.key, e.account, e.windows[0]?.used_percent])).toEqual([
      [ALICE, "claude-a@example.test", 25],
      [BOB, "codex-b@example.test", 32],
    ]);
    expect(fake.calls.filter((e) => e.path === "/requests/api-call").map((e) => e.body)).toEqual([
      expect.objectContaining({ auth_index: "a", header: expect.objectContaining({ authorization: "Bearer $TOKEN$", "anthropic-beta": "oauth-2025-04-20" }) }),
      expect.objectContaining({ auth_index: "b", header: expect.objectContaining({ authorization: "Bearer $TOKEN$", "chatgpt-account-id": "workspace-b" }) }),
    ]);
  });

  it("names why an account could not be read: the provider's error or limit, or the Hub setting it aside or failing", async () => {
    await configure();
    fake.files.push({ name: "claude-c.json", provider: "claude", email: "claude-c@example.test", status: "error", disabled: false, unavailable: true, auth_index: "c", id_token: null });
    fake.answers.set("a", { status_code: 529, body: JSON.stringify({ type: "error", error: { type: "overloaded_error" } }) });
    fake.answers.set("b", { status_code: 429, body: "{}" });
    const rows = async () => Object.fromEntries((await service.report()).map((e) => [e.key, [e.problem, e.failure ?? null]]));
    expect(await rows()).toEqual({ [ALICE]: ["failed", "upstream"], [BOB]: ["rate_limited", null], "claude:cliproxy:claude-c.json": ["failed", "hub"] });
    expect(reads()).toEqual(["a", "b"]);
    fake.answers.set("a", { status_code: 0, body: "" });
    service.invalidate();
    expect((await rows())[ALICE]).toEqual(["failed", "hub"]);
  });

  it("keeps an account's last numbers through a later 429 or failure", async () => {
    await configure();
    await withTime(async (start) => {
      const first = (await service.report()).find((e) => e.key === ALICE)!;
      expect(first).toMatchObject({ problem: null, windows: [{ used_percent: 25 }, { used_percent: 55 }] });
      fake.answers.set("a", { status_code: 429, body: "{}" });
      setSystemTime(start + FRESH_MS);
      expect((await service.report()).find((e) => e.key === ALICE)).toMatchObject({ problem: "rate_limited", windows: first.windows, checked_at: first.checked_at });
      fake.answers.set("a", { status_code: 503, body: "{}" });
      setSystemTime(start + 2 * FRESH_MS);
      expect((await service.report()).find((e) => e.key === ALICE)).toMatchObject({ problem: "failed", failure: "upstream", windows: first.windows, checked_at: first.checked_at });
    });
  });

  it("lists no account turned off in the Hub, hidden or not, until it is turned on again", async () => {
    await configure();
    const keys = async () => (await service.report()).map((e) => e.key);
    expect(await keys()).toEqual([ALICE, BOB]);
    const hidden = new Set([ALICE]);
    service.skipAccounts(() => hidden);
    const step = async (mutate: () => void, expected: string[]) => { mutate(); service.invalidate(); expect(await keys()).toEqual(expected); };
    await step(() => service.hiddenChanged(), [ALICE, BOB]);
    await step(() => { fake.files[0]!.disabled = true; }, [BOB]);
    await step(() => { hidden.clear(); service.hiddenChanged(); }, [BOB]);
    await step(() => { fake.files[0]!.disabled = false; }, [ALICE, BOB]);
    expect(reads()).toEqual(["a", "b", "b", "b", "b", "a", "b"]);
  });

  it("asks the hub nothing for hidden accounts and keeps their last rows, until one is shown again", async () => {
    await configure();
    const usage = new UsageService(usageCtx(), [], (refresh, skipped) => service.report(refresh, skipped));
    let skipped = new Set<string>();
    usage.skipAccounts(() => skipped);
    await withTime(async (start) => {
      const first = await usage.report();
      expect(reads()).toHaveLength(2);
      skipped = new Set(first.providers.map((e) => e.key));
      setSystemTime(start + FRESH_MS);
      const hidden = await usage.report(true);
      expect(reads()).toHaveLength(2);
      expect(hidden.providers).toEqual(first.providers);
      skipped = new Set([ALICE]);
      await usage.report();
      expect(reads()).toEqual(["a", "b", "b"]);
    });
  });

  it("reads only the Hub account shown again, keeping the other accounts' fresh rows", async () => {
    await configure();
    const first = await service.report(false, new Set([ALICE]));
    expect(reads()).toEqual(["b"]);
    const shown = await service.report();
    expect(reads()).toEqual(["b", "a"]);
    expect(shown[1]).toBe(first[1]);
  });

  it("keeps every Hub row when the read after an account is shown again fails", async () => {
    await configure();
    const first = await service.report(false, new Set([ALICE]));
    fake.setKey("another-key");
    expect(await service.report()).toEqual(first);
  });

  it("reads an account shown again at the next report when the Hub could not be read the first time", async () => {
    await configure();
    await service.report(false, new Set([ALICE]));
    fake.setDown(true);
    await service.report();
    fake.setDown(false);
    await service.report();
    expect(reads()).toEqual(["b", "a"]);
  });

  it("does not read an account shown again a second time at the scheduled read that follows", async () => {
    await configure();
    await withTime(async (start) => {
      await service.report(false, new Set([ALICE]));
      setSystemTime(start + FRESH_MS - 1000);
      await service.report();
      setSystemTime(start + FRESH_MS);
      await service.report();
      expect(reads()).toEqual(["b", "a", "b"]);
    });
  });

  it.each([1, 50])("never asks the Hub for a hidden account that signs in again after %i searches without it", async (searches) => {
    const { hidden } = await seedHidden([ALICE], { save: false });
    const alice = fake.files.splice(0, 1);
    for (let round = 0; round < searches; round++) await freshReport(service, hidden);
    fake.files.unshift(...alice);
    const back = await freshReport(service, hidden);
    expect(reads()).toEqual(["a", "b", ...Array.from({ length: searches + 1 }, () => "b")]);
    expect(back.map((e) => [e.key, e.checked_at])).toEqual([[ALICE, null], [BOB, expect.any(String)]]);
  });

  it("never reads a hidden filename's account on a fresh server, whoever signs in under it first", async () => {
    await configure();
    const hidden = new Set([ALICE]);
    service.skipAccounts(() => hidden);
    fake.files[0]!.email = "bob@example.test";
    await service.report(false, hidden);
    fake.files[0]!.email = "claude-a@example.test";
    await freshReport(service, hidden);
    expect(reads()).toEqual(["b", "b"]);
  });

  it.each([
    ["stays unread on the same server", "claude-moved.json", false],
    ["stays unread after a restart (#3427)", "new.json", true],
  ] as const)("never reads a hidden account that moves to another file name on the Hub: %s", async (_label, movedName, restart) => {
    const { hidden } = await seedHidden([ALICE], { save: false });
    await service.report(false, hidden);
    Object.assign(fake.files[0]!, { name: movedName, auth_index: "m" });
    const after = restart ? await restartReport(hidden) : await freshReport(service, hidden);
    expect(reads()).toEqual(["a", "b", "b"]);
    expect(after.find((e) => e.key === `claude:cliproxy:${movedName}`)?.checked_at).toBeNull();
  });

  describe("remembering a hidden Hub account without a report in between (#3427)", () => {
    it("saves the account as soon as it is hidden", async () => {
      const { hidden } = await seedHidden();
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("keeps it through a removed Hub and a restart, for the next Hub", async () => {
      const { hidden } = await seedHidden();
      service.remove();
      const restarted = restartSvc(() => hidden);
      await putConfig(restarted);
      moveAlice();
      await restarted.report(false, hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("forgets nothing while the hidden list could not be read whole", async () => {
      await configure();
      await service.report();
      let hidden = new Set([ALICE]);
      let whole = true;
      service.skipAccounts(() => hidden, () => whole);
      service.hiddenChanged();
      whole = false; hidden = new Set(); service.hiddenChanged();
      whole = true; hidden = new Set([ALICE]);
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("checks the saved list against the keys hidden at start, not one hidden after it (#3437)", async () => {
      const { hidden } = await seedHidden([ALICE], { addC: true });
      const restarted = restartSvc(() => hidden);
      hidden.add(BOB);
      restarted.hiddenChanged();
      await restarted.report(false, hidden);
      expect(reads().slice(3)).toEqual(["c"]);
    });

    it("checks the keys hidden at start only once they were read whole (#3437)", async () => {
      await seedHidden([ALICE], { addC: true });
      const full = new Set([ALICE, BOB]);
      let readable = true;
      let first = true;
      const restarted = restartSvc(() => {
        if (first) { first = false; readable = false; return new Set([ALICE]); }
        readable = true;
        return full;
      }, () => readable);
      restarted.hiddenChanged();
      await restarted.report(false, full);
      expect(reads().slice(3)).toEqual([]);
    });

    it.each([
      ["becomes readable after partial sync", true],
      ["stays partial", false],
    ] as const)("reads no Hub account when sync saw a partial hidden list (%s) (#3437)", async (_label, becomeReadable) => {
      await seedHidden([ALICE], { addC: true });
      let readable = false;
      const hidden = () => new Set(readable ? [ALICE, BOB] : [ALICE]);
      const restarted = restartSvc(hidden, () => readable);
      restarted.hiddenChanged();
      if (becomeReadable) readable = true;
      Object.assign(fake.files[1]!, { name: "codex-moved.json", auth_index: "m" });
      await restarted.report(false, hidden());
      expect(reads().slice(3)).toEqual([]);
    });

    it.each([
      ["decides a report's reads from the hidden list as it was when the report began", "partial", []],
      ["reads nothing for a report begun blind, though blind clears while the Hub answers", "blind", []],
      ["keeps a hidden account unread when it is shown again while the Hub answers", "unhide", ["b"]],
      ["keeps an account unread when it is hidden while the Hub answers", "hide", ["b"]],
    ] as const)("%s (#3437)", async (_label, mode, expected) => {
      if (mode === "partial") {
        await seedHidden([ALICE], { addC: true });
        let readable = false;
        const hidden = () => new Set(readable ? [ALICE, BOB] : [ALICE]);
        const restarted = restartSvc(hidden, () => readable);
        restarted.hiddenChanged();
        Object.assign(fake.files[1]!, { name: "codex-moved.json", auth_index: "m" });
        const held = fake.holdCredentials();
        const report = restarted.report(false, hidden());
        await held.arrived;
        readable = true;
        restarted.status();
        held.release();
        await report;
        expect(reads().slice(3)).toEqual([...expected]);
        return;
      }
      const initial = mode === "blind" ? [BOB] : mode === "unhide" ? [ALICE] : [];
      const { hidden } = await seedHidden(initial, { save: mode !== "hide" });
      let target = service;
      if (mode === "blind") {
        writeFileSync(hiddenPath(), "{broken");
        Object.assign(fake.files[1]!, { name: "codex-moved.json", auth_index: "m" });
        target = restartSvc(() => hidden);
      } else {
        if (mode === "unhide") moveAlice();
        service.invalidate();
      }
      const held = fake.holdCredentials();
      const report = target.report(false, new Set(hidden));
      await held.arrived;
      if (mode === "blind") hidden.delete(BOB);
      else if (mode === "unhide") hidden.delete(ALICE);
      else hidden.add(ALICE);
      target.hiddenChanged();
      held.release();
      await report;
      expect(reads().slice(2)).toEqual([...expected]);
    });

    it("reads again at the next report once a list read only in part is whole (#3437)", async () => {
      const { hidden } = await seedHidden([ALICE], { addC: true });
      let readable = false;
      const restarted = restartSvc(() => hidden, () => readable);
      await restarted.report(false, hidden);
      expect(reads().slice(3)).toEqual([]);
      readable = true;
      await restarted.report(false, hidden);
      expect(reads().slice(3).sort()).toEqual(["b", "c"]);
    });

    it("keeps the way out of a start that found a lost save, through a restart (#3437)", async () => {
      const { hidden } = await seedHidden([ALICE], { addC: true });
      hidden.add(BOB);
      const restarted = restartSvc(() => hidden);
      await putConfig(restarted);
      await restartReport(hidden);
      expect(reads().slice(3)).toEqual(["c"]);
    });

    it("keeps what the saved list covers through a start and a first sync that read the hidden list in part (#3437)", async () => {
      addClaudeC();
      await configure();
      const hidden = new Set([ALICE, BOB]);
      service.skipAccounts(() => hidden);
      await service.report(false, hidden);
      service.hiddenChanged();
      restartSvc(() => new Set([ALICE]), () => false).hiddenChanged();
      expect(await readsDuring(() => restartReport(hidden))).toEqual(["c"]);
    });

    it("knows a shown account hidden after a Hub sign-in, wherever its credential moves (#3444)", async () => {
      const { hidden } = await seedHidden([ALICE], { invalidateBefore: true });
      moveAlice();
      await service.report(false, hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("forgets which account a key was shown as once the key holds another (#3444)", async () => {
      const s = await seedHidden();
      fake.files.push({ ...fake.files[0]!, name: "alice-new.json", auth_index: "m" });
      Object.assign(fake.files[0]!, { email: "bob@example.test", auth_index: "x" });
      await freshReport(service, s.hidden);
      s.rehide();
      expect((await readsDuring(() => freshReport(service, s.hidden))).sort()).toEqual(["b", "m"]);
    });

    it("keeps a shown account known by its email when its auth index changes under the same key (#3444)", async () => {
      const s = await seedHidden([ALICE], { invalidateBefore: true });
      fake.files[0]!.auth_index = "n";
      await service.report(false, s.hidden);
      s.rehide();
      moveAlice();
      expect(await readsDuring(() => freshReport(service, s.hidden))).toEqual(["b"]);
    });

    it("never takes another email under a shown key's auth index for the account it was shown as (#3444)", async () => {
      const s = await seedHidden([ALICE], { invalidateBefore: true });
      fake.files.push({ ...fake.files[0]!, email: "bob@example.test" });
      moveAlice();
      await service.report(false, s.hidden);
      s.rehide();
      const accounts = (service as unknown as { hiddenAccounts: Map<string, readonly string[]> }).hiddenAccounts;
      expect(accounts.get(ALICE)).toBeUndefined();
    });

    it("keeps a shown Codex account known by its email whatever its workspace (#3444)", async () => {
      const s = await seedHidden([BOB], { invalidateBefore: true });
      Object.assign(fake.files[1]!, { auth_index: "c", id_token: { chatgpt_account_id: "workspace-c" } });
      expect(await readsDuring(() => service.report(false, s.hidden))).toEqual(["a"]);
      s.rehide();
      Object.assign(fake.files[1]!, { name: "codex-n.json", auth_index: "n" });
      expect(await readsDuring(() => freshReport(service, s.hidden))).toEqual(["a"]);
    });

    it.each([
      ["when its email changes after it moved (#3444)", false, () => moveAlice()],
      ["from its kept row's new auth index (#3449)", false, () => { fake.files[0]!.auth_index = "m"; }],
      ["from its kept row through showing and hiding again (#3449)", true, () => { fake.files[0]!.auth_index = "m"; }],
      ["past the identity cap (#3453)", false, () => { for (let i = 0; i < 32; i++) fake.files.push({ ...fake.files[0]!, name: `alice-${i}.json`, auth_index: `m${i}` }); }],
      ["for every listed row still carrying an identity (#3449)", false, () => { for (const idx of ["m", "n", "o", "p", "q"]) fake.files.push({ ...fake.files[0]!, name: `alice-${idx}.json`, auth_index: idx }); }],
    ] as const)("keeps a hidden account unread %s", async (_label, doRehide, mutate) => {
      const s = await seedHidden();
      mutate();
      await freshReport(service, s.hidden);
      if (doRehide) s.rehide();
      (fake.files.length > 10 ? fake.files[2]! : fake.files[0]!).email = "alice-renamed@example.test";
      expect(await readsDuring(() => freshReport(service, s.hidden))).toEqual(["b"]);
    });

    it.each([
      ["learned identity too large", false, false],
      ["learned identity too large and another takes its filename", true, false],
      ["hidden keys themselves exceed saved list cap", false, true],
      ["listed under more files than a saved list holds (#3449)", false, "many"],
    ] as const)("reads no Hub account after a restart when %s (#3453)", async (_label, reuseName, mode) => {
      const long = mode === true ? [0, 1, 2].map((i) => `${i}${"l".repeat(25000)}.json`) : [];
      for (const [i, name] of long.entries()) fake.files.push({ ...fake.files[0]!, name, email: `long-${i}@example.test`, auth_index: `l${i}` });
      const { hidden } = await seedHidden();
      if (mode === true) {
        for (const name of long) hidden.add(`claude:cliproxy:${name}`);
        expect(() => service.hiddenChanged()).toThrow();
        fake.files[0]!.auth_index = "n";
      } else if (mode === "many") {
        for (let i = 0; i < 1200; i++) fake.files.push({ ...fake.files[0]!, name: `alice-${i}.json`, auth_index: `alice-${i}-${"x".repeat(60)}` });
      } else {
        fake.files[0]!.auth_index = "x".repeat(70 * 1024);
      }
      await freshReport(service, hidden);
      if (mode === true) fake.files[0]!.email = "alice-renamed@example.test";
      else if (mode === false) Object.assign(fake.files[0]!, { name: "new.json", email: "alice-renamed@example.test" });
      if (reuseName) fake.files.push({ ...fake.files[0]!, name: "claude-a.json", email: "bob@example.test", auth_index: "z" });
      const got = await readsDuring(async () => {
        const restarted = restartSvc(() => hidden);
        await restarted.report(false, hidden);
        if (reuseName || mode === true) await freshReport(restarted, hidden);
      });
      expect(got).toEqual([]);
    });

    it("forgets a partial mark once its key is shown again, whether or not its account was kept (#3453)", async () => {
      const s = await seedHidden();
      writeFileSync(hiddenPath(), JSON.stringify({ ...JSON.parse(readFileSync(hiddenPath(), "utf8")), accounts: {}, blind: true, partial: [ALICE] }));
      const restarted = restartSvc(() => s.hidden);
      s.hidden = new Set();
      restarted.hiddenChanged();
      expect(JSON.parse(readFileSync(hiddenPath(), "utf8")).partial).toBeUndefined();
    });

    it("widens a hidden account listed under thousands of files in time linear in them (#3453)", async () => {
      const { hidden } = await seedHidden();
      for (let i = 0; i < 10000; i++) fake.files.push({ name: `c${i}`, provider: "claude", email: "claude-a@example.test", auth_index: `i${i}` } as (typeof fake.files)[number]);
      const started = performance.now();
      for (let i = 0; i < 2; i++) await freshReport(service, hidden);
      expect(reads().slice(2)).toEqual(["b", "b"]);
      expect(performance.now() - started).toBeLessThan(5000);
    });

    const listManyHidden = async () => {
      const names = [0, 1, 2, 3].map((i) => `acct${i}`);
      for (const name of names) fake.files.push({ ...fake.files[0]!, name: `${name}.json`, email: `${name}@example.test`, auth_index: name });
      const { hidden } = await seedHidden(names.map((n) => `claude:cliproxy:${n}.json`));
      const copies = names.flatMap((n) => Array.from({ length: 31 }, (_, i) => ({ ...fake.files[0]!, name: `${n}-${i}.json`, email: `${n}@example.test`, auth_index: `${n}-${i}-${"x".repeat(600)}` })));
      fake.files.push(...copies);
      await freshReport(service, hidden);
      return { hidden, copies };
    };

    it("never saves a hidden list a restart would refuse, however many hidden accounts grow (#3449)", async () => {
      const { hidden } = await listManyHidden();
      expect(await readsDuring(() => restartReport(hidden))).toEqual([]);
    });

    it("saves the hidden list again once identities no listed row carries can be dropped (#3449)", async () => {
      const { hidden, copies } = await listManyHidden();
      fake.files.splice(2, 4 + copies.length);
      for (let i = 0; i < 2; i++) await freshReport(service, hidden);
      expect(service.hiddenUnsaved()).toBe(false);
      expect((await readsDuring(() => restartReport(hidden))).sort()).toEqual(["a", "b"]);
    });

    it("learns no kept row's identity from a report an invalidation overtook (#3449)", async () => {
      const s = await seedHidden();
      fake.files[0]!.auth_index = "m";
      const held = fake.holdCredentials();
      const report = freshReport(service, s.hidden);
      await held.arrived;
      service.invalidate();
      held.release();
      expect(await report).toEqual([]);
      s.rehide();
      const accounts = (service as unknown as { hiddenAccounts: Map<string, readonly string[]> }).hiddenAccounts;
      expect(accounts.get(ALICE)).not.toContain("index:claude:m");
    });

    it.each([
      ["hidden account known by workspace alone at old index (#3449)", 1, BOB, "workspace-carol", ["a", "n"], "moved"],
      ["shown key known by workspace alone listed hidden (#3449)", 1, BOB, null, ["a", "n"], "rehide"],
      ["hidden account known by email from a row without it (#3449)", 0, ALICE, "workspace-bob", ["b", "n"], "noEmailNew"],
      ["account shown by auth index alone first listed hidden (#3444)", 0, ALICE, null, ["b", "m"], "rehide"],
    ] as const)("never cross-contaminates identity for %s", async (_label, idx, key, workspace, expected, mode) => {
      if (mode !== "noEmailNew") delete (fake.files[idx] as { email?: string }).email;
      const s = await seedHidden([key], { invalidateBefore: mode === "rehide" });
      if (mode === "moved") {
        const carol = { ...fake.files[1]!, name: "carol.json", email: "carol@example.test", id_token: { chatgpt_account_id: workspace! } };
        Object.assign(fake.files[1]!, { name: "codex-moved.json", auth_index: "m" });
        fake.files.push(carol);
        await freshReport(service, s.hidden);
        carol.auth_index = "n";
      } else if (mode === "noEmailNew") {
        const bob = { ...fake.files[0]!, name: "bob.json", id_token: { chatgpt_account_id: workspace! } };
        delete (bob as { email?: string }).email;
        moveAlice();
        fake.files.push(bob);
        await freshReport(service, s.hidden);
        bob.auth_index = "n";
      } else {
        fake.files[idx]!.email = idx === 1 ? "carol@example.test" : "bob@example.test";
        await service.report(false, s.hidden);
        s.rehide();
        Object.assign(fake.files[idx]!, idx === 1 ? { name: "carol.json", auth_index: "n" } : { name: "bob.json", auth_index: "m" });
      }
      expect((await readsDuring(() => freshReport(service, s.hidden))).sort()).toEqual([...expected]);
    });

    it("learns no shown identity from a report a Hub change overtook (#3444)", async () => {
      await configure();
      await service.report();
      const known = () => [...(service as unknown as { shownIdentities: Map<string, unknown> }).shownIdentities.keys()].sort();
      expect(known()).toEqual([ALICE, BOB]);
      for (const name of ["gone-1", "gone-2"]) {
        fake.files.push({ ...fake.files[0]!, name: `${name}.json`, email: `${name}@example.test`, auth_index: name, disabled: true });
        const read = fake.holdRead();
        service.invalidate();
        const report = service.report();
        await read.arrived;
        service.invalidate();
        read.release();
        expect(await report).toEqual([]);
        fake.files.pop();
      }
      expect(known()).toEqual([ALICE, BOB]);
    });

    it("handles concurrent hidden-list persistence, lock-unlock failure, and in-flight hide/hub races (#3426)", async () => {
      await configure();
      const hidden = new Set<string>();
      const earlier = new CLIProxyService(dir);
      earlier.skipAccounts(() => hidden);
      service.skipAccounts(() => hidden);
      await service.report();
      hidden.add(ALICE);
      service.hiddenChanged();
      earlier.hiddenChanged();
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);

      await configure();
      const h2 = new Set<string>();
      service.skipAccounts(() => h2);
      await service.report();
      h2.add(ALICE);
      if (process.platform === "win32") guardLibrary.windows = (calls) => ({ ...calls, UnlockFileEx: (...args: Parameters<typeof calls.UnlockFileEx>) => (calls.UnlockFileEx(...args), 0) });
      else guardLibrary.posix = (calls) => ({ ...calls, flock: (fd, operation) => operation === 8 ? -1 : calls.flock(fd, operation) });
      try { expect(() => service.hiddenChanged()).toThrow(); } finally { delete guardLibrary.posix; delete guardLibrary.windows; }
      expect(service.hiddenUnsaved()).toBe(true);
      service.hiddenChanged();
      expect(service.hiddenUnsaved()).toBe(false);

      const other = startFakeCLIProxy(KEY);
      try {
        await configure();
        const held = fake.holdRead(), report = service.report();
        await held.arrived;
        const saved = service.save({ url: other.server.url.origin, management_key: KEY });
        held.release();
        await Promise.all([report, saved]);
        expect(reads(other)).toEqual([]);
      } finally { other.server.stop(true); }
    });

    it("withdraws queued or reset-credit reads hidden in flight, and keeps a re-shown duplicate unread once hidden (#3426)", async () => {
      await configure();
      const hidden = new Set<string>();
      service.skipAccounts(() => hidden);
      const held = fake.holdRead(), report = service.report();
      await held.arrived;
      const sent = reads();
      hidden.add(sent[0] === "a" ? BOB : ALICE);
      service.hiddenChanged();
      held.release();
      const rows = await report;
      expect(reads()).toEqual(sent);
      expect(rows.find((row) => hidden.has(row.key))).toMatchObject({ problem: null, windows: [], checked_at: null });

      fake.files.splice(0, 1);
      fake.answers.set("b", { status_code: 200, body: JSON.stringify({ plan_type: "pro", rate_limit_reset_credits: { available_count: 1 },
        rate_limit: { primary_window: { used_percent: 32, limit_window_seconds: 18000, reset_at: 1792238400 } } }) });
      await configure();
      const h2 = new Set<string>();
      service.skipAccounts(() => h2);
      const held2 = fake.holdRead(), report2 = service.report();
      await held2.arrived;
      h2.add(BOB);
      service.hiddenChanged();
      held2.release();
      expect((await report2).find((row) => row.key === BOB)).toMatchObject({ problem: null, windows: [], checked_at: null });
      expect(reads()).toEqual([...sent, "b"]);
    });

    it("lists a kept row unread, without its numbers, once its account is hidden under another file (#3426)", async () => {
      fake.files.push({ ...fake.files[0]!, name: "claude-a2.json", auth_index: "a2" });
      const start = Date.now();
      try {
        setSystemTime(start);
        await configure();
        await service.report();
        let hidden = new Set(["claude:cliproxy:claude-a2.json"]);
        service.skipAccounts(() => hidden);
        await service.report(false, hidden);
        hidden = new Set();
        setSystemTime(start + MIN_REFRESH_MS - 1000);
        await service.report(false, hidden);
        hidden = new Set([ALICE]);
        service.hiddenChanged();
        setSystemTime(start + MIN_REFRESH_MS);
        const rows = await service.report(true, hidden);
        expect(reads()).toEqual(["a", "b", "a2", "a2", "b"]);
        expect(rows.find((row) => row.key === "claude:cliproxy:claude-a2.json")).toMatchObject({ problem: null, windows: [], checked_at: null });
      } finally { setSystemTime(); }
    });

    it("saves it at the next change after a save failed", async () => {
      const { hidden } = await seedHidden([ALICE], { save: false });
      rmSync(hiddenPath(), { force: true });
      mkdirSync(hiddenPath());
      expect(() => service.hiddenChanged()).toThrow();
      rmSync(hiddenPath(), { recursive: true });
      service.hiddenChanged();
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("keeps it unread after a restart when only its auth index is the same (#3428)", async () => {
      const { hidden } = await seedHidden();
      Object.assign(fake.files[0]!, { name: "new.json", email: "alice-renamed@example.test" });
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("reads no Hub account after a restart when a hide could not be saved (#3428)", async () => {
      const { hidden } = await seedHidden([ALICE], { save: false });
      chmodSync(dir, 0o500);
      try { expect(() => service.hiddenChanged()).toThrow(); } finally { chmodSync(dir, 0o700); }
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b"]);
    });

    it.each<[string, (path: string) => void]>([
      ["bytes that are not JSON", (p) => writeFileSync(p, "{broken")],
      ["JSON that is not the list", (p) => writeFileSync(p, "[]")],
      ["a directory in its place", (p) => { rmSync(p); mkdirSync(p); }],
      ["a symlink to a copy of it", (p) => { writeFileSync(`${p}.copy`, readFileSync(p)); rmSync(p); symlinkSync(`${p}.copy`, p); }],
      ["over 64 KiB", (p) => writeFileSync(p, readFileSync(p, "utf8") + " ".repeat(64 * 1024))],
    ])("reads no Hub account after a restart while the saved list has %s (#3428)", async (_name, spoil) => {
      const { hidden } = await seedHidden();
      spoil(hiddenPath());
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b"]);
    });

    it("reads the Hub again once no account it cannot tell is hidden (#3428)", async () => {
      const s = await seedHidden();
      writeFileSync(hiddenPath(), "{broken");
      const restarted = restartSvc(() => s.hidden);
      await restarted.report(false, s.hidden);
      s.hidden = new Set();
      restarted.hiddenChanged();
      await restartReport(s.hidden);
      expect(reads()).toEqual(["a", "b", "a", "b"]);
    });

    it("reads no Hub account after a restart while the saved list is damaged and the hidden list is read only in part (#3428)", async () => {
      await seedHidden();
      writeFileSync(hiddenPath(), "{broken");
      moveAlice();
      const restarted = restartSvc(() => new Set(), () => false);
      await restarted.report(false, new Set());
      expect(reads()).toEqual(["a", "b"]);
      expect(restarted.status()).toMatchObject({ ok: false, problem: expect.any(String) });
    });

    it("says why it reads no Hub account, and reads again once each hidden key names a listed account (#3428)", async () => {
      const { hidden } = await seedHidden();
      writeFileSync(hiddenPath(), "{broken");
      const restarted = restartSvc(() => hidden);
      await restarted.report(false, hidden);
      expect(restarted.status()).toMatchObject({ ok: false, problem: expect.any(String) });
      restarted.hiddenChanged();
      expect(restarted.status()).toMatchObject({ ok: true, problem: null });
      moveAlice();
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("reads again, the hidden keys by their file names, once the Hub is saved again while a hidden account is gone from its list (#3428)", async () => {
      const { hidden } = await seedHidden();
      writeFileSync(hiddenPath(), "{broken");
      fake.files.splice(0, 1);
      const restarted = restartSvc(() => hidden);
      await restarted.report(false, hidden);
      restarted.hiddenChanged();
      expect(reads()).toEqual(["a", "b"]);
      expect(restarted.status().problem).toEqual(expect.any(String));
      await putConfig(restarted);
      await restartReport(hidden);
      expect(reads()).toEqual(["a", "b", "b"]);
    });

    it("stays blind when the Hub is saved again while the hidden list is read only in part (#3428)", async () => {
      await seedHidden();
      writeFileSync(hiddenPath(), "{broken");
      moveAlice();
      const restarted = restartSvc(() => new Set(), () => false);
      await restarted.report(false, new Set());
      await putConfig(restarted);
      expect(restarted.status()).toMatchObject({ ok: false, problem: expect.any(String) });
      await restartSvc(() => new Set(), () => false).report(false, new Set());
      expect(reads()).toEqual(["a", "b"]);
    });

    it("refuses saving the Hub again as the way out while that way out cannot be saved (#3428)", async () => {
      const { hidden } = await seedHidden();
      rmSync(hiddenPath());
      mkdirSync(hiddenPath());
      fake.files.splice(0, 1);
      const restarted = restartSvc(() => hidden);
      await restarted.report(false, hidden);
      expect((await putConfig(restarted)).status).toBe(500);
      expect(restarted.status()).toMatchObject({ ok: false, problem: expect.any(String) });
      expect(reads()).toEqual(["a", "b"]);
    });

    it("refuses a retried hide while which account it is still cannot be saved (#3428)", async () => {
      mkdirSync(hiddenPath());
      await withTestServer({ token: "t", stateDir: dir, tailscaleOwner: null, machines: false, registerBridge: false, terminalAttach: false, sidecar: false }, async (app) => {
        const hide = () => app.fetch("/api/preferences", { method: "PUT", headers: { "content-type": "application/json", "x-herdr-machine": "1", authorization: "Bearer t" }, body: JSON.stringify({ settings: { usageHidden: [ALICE] } }) });
        expect((await hide()).status).toBe(500);
        expect((await hide()).status).toBe(500);
        rmSync(hiddenPath(), { recursive: true });
        expect((await hide()).status).toBe(200);
      });
    });

    it("writes the list and the Hub configuration through a fresh private file, never through a link left at a guessable name (#3428)", async () => {
      const elsewhere = join(dir, "elsewhere");
      writeFileSync(elsewhere, "", { mode: 0o644 });
      for (const name of ["cliproxy.json", "cliproxy-hidden.json"]) symlinkSync(elsewhere, join(dir, `${name}.${process.pid}.tmp`));
      await seedHidden();
      expect(readFileSync(elsewhere, "utf8")).toBe("");
      for (const name of ["cliproxy.json", "cliproxy-hidden.json"]) {
        expect(lstatSync(join(dir, name)).isSymbolicLink()).toBe(false);
        expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
      }
    });
  });

  it("keeps a hidden account unread on another Hub after a restart, and reads another account there", async () => {
    const { hidden } = await seedHidden([ALICE], { save: false });
    await service.report(false, hidden);
    await withOtherHub(async (other) => {
      other.files.push({ ...other.files[0]!, name: "alice-here.json", auth_index: "m" });
      other.files[0]!.email = "bob@example.test";
      await send("", { url: other.server.url.origin, management_key: KEY });
      await restartReport(hidden);
      expect(reads(other).sort()).toEqual(["a", "b"]);
    });
  });

  it("keeps hidden accounts unread across an invalidate, as after a Hub sign-in or a saved configuration", async () => {
    await configure();
    const first = await service.report();
    const hidden = new Set(first.map((e) => e.key));
    await service.report(false, hidden);
    const after = await freshReport(service, hidden);
    expect(reads()).toHaveLength(2);
    expect(after).toEqual(first);
  });

  it("keeps an account hidden since the last report unread across a Hub sign-in", async () => {
    await configure();
    let hidden = new Set<string>();
    service.skipAccounts(() => hidden);
    await service.report(false, hidden);
    hidden = new Set([ALICE]);
    await freshReport(service, hidden);
    expect(reads()).toEqual(["a", "b", "b"]);
  });

  it("keeps a hidden account's row unread when the Hub cannot be read right after a sign-in", async () => {
    await configure();
    const hidden = new Set([ALICE]);
    service.skipAccounts(() => hidden);
    const first = await service.report(false, hidden);
    fake.setDown(true);
    await freshReport(service, hidden);
    fake.setDown(false);
    const after = await service.report(false, hidden);
    expect(reads()).toEqual(["b", "b"]);
    expect(after[0]).toEqual(first[0]);
  });

  it("keeps the row of an account hidden after the report's snapshot when the Hub cannot be read", async () => {
    await configure();
    await service.report();
    let hidden = new Set<string>();
    service.skipAccounts(() => hidden);
    hidden = new Set([ALICE]);
    fake.setDown(true);
    await freshReport(service, new Set());
    fake.setDown(false);
    await service.report(false, hidden);
    expect(reads()).toEqual(["a", "b", "b"]);
  });

  it("never asks the Hub for a hidden file that names no account", async () => {
    Reflect.deleteProperty(fake.files[0]!, "email");
    await configure();
    const hidden = new Set((await service.report()).map((e) => e.key));
    service.skipAccounts(() => hidden);
    await service.report(false, hidden);
    await freshReport(service, hidden);
    expect(reads()).toEqual(["a", "b"]);
  });

  it("drops hidden rows when the Hub URL changes", async () => {
    await configure();
    const hidden = new Set((await service.report()).map((e) => e.key));
    await service.report(false, hidden);
    await withOtherHub(async (other) => {
      other.files.forEach((f) => { f.email = `other-${f.email}`; });
      await send("", { url: other.server.url.origin, management_key: KEY });
      const after = await service.report(false, hidden);
      expect(after.map((e) => [e.account, e.windows[0]?.used_percent])).toEqual([
        ["other-claude-a@example.test", 25],
        ["other-codex-b@example.test", 32],
      ]);
    });
  });

  it("reads a hidden Hub file anew once it names another account under the same name", async () => {
    await configure();
    const hidden = new Set((await service.report()).map((e) => e.key));
    await service.report(false, hidden);
    fake.files[0]!.email = "bob@example.test";
    const after = await freshReport(service, hidden);
    expect(after.map((e) => [e.key, e.account])).toEqual([[ALICE, "bob@example.test"], [BOB, "codex-b@example.test"]]);
  });

  it("persists the key privately without returning it when saved or reloaded", async () => {
    const saved = await configure();
    const restored = new CLIProxyService(dir);
    expect(await saved.text()).not.toContain(KEY);
    expect(restored.status().configured).toBe(true);
    expect(JSON.stringify(restored.status())).not.toContain(KEY);
    expect(statSync(join(dir, "cliproxy.json")).mode & 0o777).toBe(0o600);
  });

  it("stops retrying a wrong key when status and usage are requested again", async () => {
    await configure("wrong-secret");
    const responses = await Promise.all([call(), call(), service.report(true)]);
    expect(fake.calls).toHaveLength(1);
    expect(service.status().problem).toContain("rejected");
    for (const r of responses) expect(r instanceof Response ? await r.text() : JSON.stringify(r)).not.toMatch(/wrong-secret|test-management-secret-not-in-responses/);
  });

  it("stops queued upstream requests when a saved key has been revoked", async () => {
    await configure();
    fake.setKey("replacement-management-key");
    const before = fake.calls.length;
    const responses = await Promise.allSettled(Array.from({ length: 8 }, () => service.call("/credentials")));
    expect(responses.every((r) => r.status === "rejected")).toBe(true);
    expect(fake.calls.length - before).toBe(1);
  });

  it("redacts a key when a successful proxy response quotes it", async () => {
    fake.files[0]!.email = KEY;
    await configure();
    const report = await service.report();
    expect(JSON.stringify(report)).not.toContain(KEY);
    expect(report[0]?.account).toBe("[redacted]");
  });

  it("keeps the saved key on its server when a URL change supplies an invalid replacement", async () => {
    await configure();
    await withOtherHub(async (other) => {
      const responses = await Promise.all([true, "   ", 12].map((management_key) => send("", { url: other.server.url.origin, management_key })));
      expect(responses.map((r) => r.status)).toEqual([400, 400, 400]);
      expect(other.calls).toEqual([]);
      expect(service.status().url).toBe(fake.server.url.origin);
    });
  });

  it("keeps local usage when the proxy cannot be reached", async () => {
    await configure();
    fake.server.stop(true);
    await service.save({ url: fake.server.url.origin, management_key: KEY });
    const local = { id: "claude", signIns: async () => [{ source: "fixture", token: "local-token", expiresAt: null }], read: async () => ({ plan: "max", windows: [] }) } as const;
    const report = await new UsageService(usageCtx(), [local], () => service.report()).report();
    expect(report.providers).toHaveLength(1);
    expect(report.providers[0]?.plan).toBe("max");
    expect(service.status().problem).toContain("Could not reach");
  });

  it("adds an account when a pending login receives its redirect", async () => {
    await configure();
    const login: CLIProxyLogin = await (await send("/login", { provider: "claude" })).json();
    expect(await (await call(`/login?state=${login.state}`)).json()).toEqual({ status: "wait" });
    const response = await send("/callback", { provider: "claude", state: login.state, redirect_url: `http://localhost/callback?code=test-code&state=${login.state}` });
    expect(response.status).toBe(200);
    expect(await (await call(`/login?state=${login.state}`)).json()).toEqual({ status: "ok" });
    expect((await service.report()).map((e) => e.account)).toContain(`${login.state}@example.test`);
  });

  it("rejects mismatched callback state when a login belongs to another provider", async () => {
    await configure();
    const login: CLIProxyLogin = await (await send("/login", { provider: "codex" })).json();
    const response = await send("/callback", { provider: "claude", state: login.state, redirect_url: `http://localhost/?state=${login.state}&code=x` });
    expect(response.status).toBe(400);
    expect(fake.calls.some((e) => e.path === "/oauth/callback")).toBe(false);
  });

  it("cancels the upstream session when the user cancels", async () => {
    await configure();
    const login: CLIProxyLogin = await (await send("/login", { provider: "claude" })).json();
    expect((await call(`/login?state=${login.state}`, { method: "DELETE" })).status).toBe(200);
    expect(fake.sessions.has(login.state)).toBe(false);
  });

  it("removes saved configuration when requested and remains removed after restart", async () => {
    await configure();
    await call("", { method: "DELETE" });
    expect(new CLIProxyService(dir).status().configured).toBe(false);
    expect(await service.report()).toEqual([]);
  });

  it("requires app authentication for every proxy endpoint", () => {
    for (const path of ["", "/login", "/callback"]) expect(requiresAuth(`/api/cliproxy${path}`)).toBe(true);
  });
});
