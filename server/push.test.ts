import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import webpush from "web-push";

import { tempDir, withTempDir } from "../shared/fs-test-helpers.ts";
import { paneAlertsMuted, type AlertPrefs } from "../shared/notify-policy.ts";
import { paneStorageId } from "../shared/machines.ts";
import type { AgentStatus, HerdrPane, InteractivePrompt, SessionSnapshot } from "../shared/protocol.ts";
import { CompletionTracker } from "./completion.ts";
import { handlePreferencesRequest, PreferenceStore } from "./preferences.ts";
import { DeviceStore } from "./devices.ts";
import { createPushService, handlePushRequest, parseSubscription, RELAY_MAX_BODY_BYTES, type PushService } from "./push.ts";
import { startFakePushService, type FakePushService } from "./push.fake.ts";
import { privateStateFs } from "./private-state.ts";
import { parseInteractivePrompt } from "./prompt.ts";

const ZERO_TIMING = { short: 0, long: 0, longTurn: 0 };
const BLANK_STATUS = { registered: true, last_success_at: null, last_failure_at: null, last_failure: null };
const pane = (paneId: string, status: AgentStatus, title: string): HerdrPane => ({
  pane_id: paneId, agent_status: status, terminal_title: title, focused: false, revision: 0, tab_id: "t1", terminal_id: "term_1", workspace_id: "w1",
});

let stateDir: string;
let fake: FakePushService;

beforeEach(async () => { stateDir = tempDir("ovis-push-"); fake = await startFakePushService(); });
afterEach(() => { fake.stop(); rmSync(stateDir, { recursive: true, force: true }); });

const stateFile = (name: string) => join(stateDir, name);
const readJson = (name: string) => JSON.parse(readFileSync(stateFile(name), "utf8"));
const writeJson = (name: string, value: unknown) => writeFileSync(stateFile(name), JSON.stringify(value));
const modeOf = (path: string) => statSync(path).mode & 0o777;
const makePush = (options: Partial<Parameters<typeof createPushService>[0]> = {}) => createPushService({ loopbackHttp: true, stateDir, ...options });
const relaySubscription = () => ({ ...fake.subscription, endpoint: fake.subscription.endpoint.replace(/\/push\/[^/]+$/, `/v1/push/${crypto.randomUUID()}`) });
const deviceCanDeliver = (devices: DeviceStore) => (id: string | null | undefined) => id === null || (id === undefined ? !devices.gated : devices.has(id));
const errorCode = async (response: Response | null | undefined) => ((await response?.json()) as { error: { code: string } }).error.code;
const seed1 = (push: PushService, title = "claude", status: AgentStatus = "working") => push.seed([pane("w1:p1", status, title)]);
const send = async (push: PushService, ...statuses: AgentStatus[]) => { for (const s of statuses) await push.onStatus("w1:p1", s); };
const bodies = (svc = fake) => svc.received.map((r) => r.payload.body);

function pushReq(path: string, body: unknown, push: PushService, owner?: string | null, opts: { method?: string; keys?: string[]; host?: string } = {}) {
  const effectiveOwner = arguments.length < 4 ? null : owner;
  return handlePushRequest(new Request(`http://${opts.host ?? "localhost"}${path}`, {
    method: opts.method ?? "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), path, push, effectiveOwner, opts.keys);
}

function subscribed(options: Partial<Parameters<typeof createPushService>[0]> = {}, subscription = fake.subscription): PushService {
  const push = makePush({ timing: ZERO_TIMING, ...options });
  push.subscribe(subscription);
  const onStatus = push.onStatus;
  push.onStatus = async (...args) => { await onStatus(...args); await push.settled(); };
  return push;
}

const expectGone = async (push: PushService, endpoint = fake.subscription.endpoint) => {
  fake.answerWith(410);
  expect(await push.sendTest(endpoint)).toEqual({ ok: false, status: 410, gone: true });
};

const withFakePush = async <T>(fn: (other: FakePushService) => Promise<T>): Promise<T> => {
  const other = await startFakePushService();
  try { return await fn(other); } finally { other.stop(); }
};

const quietError = async <T>(fn: (spy: ReturnType<typeof spyOn<typeof console, "error">>) => Promise<T> | T): Promise<T> => {
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  try { return await fn(quiet); } finally { quiet.mockRestore(); }
};

async function withHeldTimers<T>(delays: number[], fn: (timers: { pending: () => number; fire: () => void }) => Promise<T>): Promise<T> {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const held = new Map<object, () => void>();
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!delays.includes(ms ?? -1)) return realSet(cb, ms, ...args);
    const handle = {};
    held.set(handle, () => cb(...args));
    return handle;
  }) as never);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
    if (!held.delete(handle as object)) realClear(handle as Parameters<typeof clearTimeout>[0]);
  }) as never);
  try {
    return await fn({ pending: () => held.size, fire() { const due = [...held.values()]; held.clear(); for (const run of due) run(); } });
  } finally { set.mockRestore(); clear.mockRestore(); }
}

describe("parseSubscription", () => {
  it("accepts what a browser's PushSubscription.toJSON() produces", () => {
    expect(parseSubscription({ ...fake.subscription, expirationTime: null }, { loopbackHttp: true })).toEqual(fake.subscription);
  });

  it("rejects endpoints and keys a push service could never have issued", () => {
    const { endpoint, keys } = fake.subscription;
    for (const bad of [
      { endpoint: "ftp://push.example/x", keys }, { endpoint: "not a url", keys },
      { endpoint, keys: { ...keys, p256dh: keys.p256dh.slice(0, 40) } }, { endpoint, keys: { ...keys, auth: "AAAA" } },
      { endpoint }, "subscription",
      { endpoint: "http://169.254.169.254/latest/meta-data/", keys }, { endpoint: "http://192.168.0.10:9000/push/1", keys },
    ]) expect(parseSubscription(bad)).toBeNull();
  });

  it("refuses http on loopback too, unless the push service was made for the tests' fake", () => {
    const { keys } = fake.subscription;
    for (const endpoint of ["http://127.0.0.1:9000/push/1", "http://[::1]:9000/push/1", "http://localhost:9000/push/1"]) {
      expect(parseSubscription({ endpoint, keys })).toBeNull();
      expect(parseSubscription({ endpoint, keys }, { loopbackHttp: true })).not.toBeNull();
    }
    expect(parseSubscription({ endpoint: "https://127.0.0.1:9000/push/1", keys })).not.toBeNull();
    expect(parseSubscription({ endpoint: "https://push.example/x", keys })).not.toBeNull();
    expect(parseSubscription({ endpoint: "http://192.168.0.10:9000/push/1", keys }, { loopbackHttp: true })).toBeNull();
  });
});

describe("push state", () => {
  it("keeps one owner-only VAPID key pair across restarts", () => {
    const key = makePush().publicKey();
    expect(Buffer.from(key, "base64url").length).toBe(65);
    expect(makePush().publicKey()).toBe(key);
    expect(modeOf(stateFile("vapid.json"))).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("regression: takes others' write access away from the key pair before it is read", () => {
    withTempDir("push-untrusted-", (dir) => {
      chmodSync(dir, 0o777);
      const key = makePush({ stateDir: dir }).publicKey();
      expect(modeOf(dir)).toBe(0o755);
      chmodSync(join(dir, "vapid.json"), 0o666);
      expect(makePush({ stateDir: dir }).publicKey()).toBe(key);
      expect(modeOf(join(dir, "vapid.json"))).toBe(0o644);
    });
  });

  it("refuses a malformed key file instead of rotating the key under every device", () => {
    writeFileSync(stateFile("vapid.json"), "{}\n");
    expect(() => makePush().publicKey()).toThrow("malformed");
    expect(readFileSync(stateFile("vapid.json"), "utf8")).toBe("{}\n");
  });

  it("keeps subscriptions across restarts", async () => {
    subscribed();
    expect(modeOf(stateFile("push-subscriptions.json"))).toBe(0o600);
    expect(await makePush().sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(fake.received).toHaveLength(1);
  });

  it("does not publish an unpersisted VAPID key", () => {
    const push = makePush();
    const fsync = spyOn(privateStateFs, "fsyncSync").mockImplementation(() => { throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }); });
    try { expect(() => push.publicKey()).toThrow("EIO"); expect(() => push.publicKey()).toThrow("EIO"); } finally { fsync.mockRestore(); }
    expect(readdirSync(stateDir)).toEqual([]);
    expect(makePush().publicKey()).toBe(push.publicKey());
  });

  it("keeps the subscriptions in use unchanged when their write fails", async () => {
    const push = makePush();
    const rename = spyOn(privateStateFs, "renameSync").mockImplementation(() => { throw new Error("EXDEV: rename refused"); });
    try { expect(() => push.subscribe(fake.subscription, undefined, "0123456789abcdef")).toThrow("EXDEV"); } finally { rename.mockRestore(); }
    expect(await push.sendTest(fake.subscription.endpoint)).toBeNull();
    expect(existsSync(stateFile("push-subscriptions.json"))).toBe(false);
    expect(readdirSync(stateDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    push.subscribe(fake.subscription, undefined, "0123456789abcdef");
    const fsync = spyOn(privateStateFs, "fsyncSync").mockImplementation(() => { throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }); });
    try {
      expect(() => push.revokeDevice("0123456789abcdef")).toThrow("EIO");
      expect(() => push.unsubscribe(fake.subscription.endpoint)).toThrow("EIO");
    } finally { fsync.mockRestore(); }
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(await makePush().sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
  });
});

describe("push delivery", () => {
  it("delivers the real finish after a late unknown snapshot arrives during a new Codex turn", async () => {
    const push = subscribed();
    const completions = new CompletionTracker();
    const atRest = { panes: [{ ...pane("w1:p1", "unknown", "Codex regression"), agent: "codex" }], agents: [] } as unknown as SessionSnapshot;
    push.seed(atRest.panes);
    const pending = Promise.withResolvers<SessionSnapshot>();
    const reading = completions.readSnapshot(() => pending.promise);
    await push.onStatus("w1:p1", completions.observe("w1:p1", "working", "codex"));
    pending.resolve(atRest);
    expect((await reading).panes[0]!.agent_status).toBe("working");
    expect(completions.seen("w1:p1")).toBe(false);
    expect(fake.received).toHaveLength(0);
    expect(completions.observe("w1:p1", "unknown", "codex")).toBe("done");
    await push.onStatus("w1:p1", "done");
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0]!.payload.body).toBe("work finished");
    expect(fake.received[0]!.vapidValid).toBe(true);
  });

  it("delivers one done alert per Codex finish while an agent handoff keeps working", async () => {
    const push = subscribed();
    const completions = new CompletionTracker();
    seed1(push, "Codex regression", "unknown");
    const report = async (status: AgentStatus, agent: string) => { const p = completions.observe("w1:p1", status, agent); await push.onStatus("w1:p1", p); return p; };
    for (let turn = 0; turn < 2; turn++) {
      expect(await report("working", "codex")).toBe("working");
      expect(await report("unknown", "codex")).toBe("done");
      expect(await report("unknown", "codex")).toBe("done");
      expect(fake.received).toHaveLength(turn + 1);
    }
    expect(fake.received.every((m) => m.payload.body === "work finished" && m.vapidValid)).toBe(true);
    await report("working", "pi");
    expect(await report("unknown", "claude")).toBe("working");
    expect(fake.received).toHaveLength(2);
    expect(await report("idle", "claude")).toBe("done");
    expect(fake.received).toHaveLength(3);
  });

  it("sends a status alert the device can decrypt, signed with the server's key", async () => {
    const push = subscribed();
    seed1(push, "claude: fix the build");
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received).toHaveLength(1);
    const [received] = fake.received;
    expect(received!.payload).toEqual({ pane_id: "w1:p1", workspace_id: "w1", title: "claude: fix the build", body: "waiting for your input", tag: "herdr-pane-w1:p1", kind: "input" });
    expect(received!.urgency).toBe("high");
    expect(received!.ttl).toBe(12 * 60 * 60);
    expect(received!.vapidValid).toBe(true);
    expect(received!.vapidKey).toBe(push.publicKey());
    expect(received!.vapidClaims.aud).toBe(new URL(fake.subscription.endpoint).origin);
    expect(received!.vapidClaims.sub).toBe("https://github.com/devswha/ovis");
  });

  it("keeps equal pane IDs, titles, status baselines and push links separated by PC", async () => {
    const push = subscribed();
    push.seed([pane("w1:p1", "working", "alpha")], "pc-a", "Work PC");
    push.seed([pane("w1:p1", "working", "beta")], "pc-b", "Home PC");
    await push.onStatus("w1:p1", "blocked", "pc-a");
    await push.onStatus("w1:p1", "done", "pc-b");
    expect(fake.received.map((r) => r.payload.machine_id)).toEqual(["pc-a", "pc-b"]);
    expect(fake.received.map((r) => r.payload.title)).toEqual(["Work PC · alpha", "Home PC · beta"]);
    expect(fake.received[0]!.payload.tag).not.toBe(fake.received[1]!.payload.tag);
    expect(fake.received.every((r) => r.vapidValid)).toBe(true);
  });

  it("measures the first change after a restart against the seeded baseline", async () => {
    const push = subscribed();
    await push.onStatus("w1:p9", "blocked");
    expect(fake.received).toHaveLength(0);
    seed1(push);
    await push.onStatus("w1:p1", "done");
    expect(fake.received.map((r) => r.payload.pane_id)).toEqual(["w1:p1"]);
    expect(fake.received[0]!.urgency).toBe("normal");
  });

  it("does not let a later snapshot overwrite a status an event already reported", async () => {
    const push = subscribed();
    seed1(push);
    await push.onStatus("w1:p1", "blocked");
    seed1(push);
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received).toHaveLength(1);
  });

  it("names the pane by its current title, falling back to the seeded one", async () => {
    let fresh: string | Error = "claude: new task";
    const push = subscribed({ lookupPane: async () => { if (fresh instanceof Error) throw fresh; return { title: fresh }; } });
    seed1(push, "claude: old task");
    await push.onStatus("w1:p1", "blocked");
    fresh = new Error("herdr busy");
    await push.onStatus("w1:p1", "done");
    expect(fake.received.map((r) => r.payload.title)).toEqual(["claude: new task", "claude: old task"]);
  });

  it("names a pane titled by its path after its folder, as the client's alerts do", async () => {
    const push = subscribed();
    const { terminal_title: _untitled, ...shell } = pane("w1:p1", "working", "");
    push.seed([
      { ...shell, cwd: "/home/u/projects/api" }, pane("w1:p2", "working", "C:\\work\\site"), pane("w1:p3", "working", "vim /etc/hosts"),
      pane("w1:p4", "working", "me@host:~/work/web"), { ...pane("w1:p5", "working", "π ⠋ /home/u/projects/cli"), agent: "pi" },
      { ...pane("w1:p6", "working", "/srv/a/api"), label: "billing" }, pane("w1:p7", "working", "me@host:"),
    ]);
    for (const id of ["w1:p1", "w1:p2", "w1:p3", "w1:p4", "w1:p5", "w1:p6", "w1:p7"]) await push.onStatus(id, "blocked");
    expect(fake.received.map((r) => r.payload.title)).toEqual(["api", "site", "vim /etc/hosts", "web", "cli", "billing", "w1:p7"]);
  });

  it("tells the device a pane's terminal ended, under its last known title", async () => {
    const push = subscribed();
    seed1(push, "vim notes.md");
    await push.onEnded("w1:p1");
    expect(fake.received[0]!.payload).toEqual({ pane_id: "w1:p1", workspace_id: "w1", title: "vim notes.md", body: "terminal ended", tag: "herdr-pane-w1:p1", kind: "ended" });
  });

  it("names the PC in a pane alert, by the endpoint it went to and its relay ID, for the phone app's tap", async () => {
    const serverId = "0123456789abcdef0123456789abcdef";
    const app = relaySubscription();
    const push = subscribed({ serverId: () => serverId }, app);
    seed1(push, "claude: fix the build");
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received[0]!.payload).toMatchObject({ pane_id: "w1:p1", endpoint: app.endpoint, server_id: serverId });
    fake.received.length = 0;
    await push.sendTest(app.endpoint);
    expect(fake.received[0]!.payload).not.toHaveProperty("endpoint");
    expect(fake.received[0]!.payload).not.toHaveProperty("server_id");
  });

  it("never names the PC to a browser, whose worker knows it by its own scope", async () => {
    const push = subscribed({ serverId: () => "0123456789abcdef0123456789abcdef" });
    seed1(push, "claude: fix the build");
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0]!.payload).not.toHaveProperty("endpoint");
    expect(fake.received[0]!.payload).not.toHaveProperty("server_id");
  });

  it("sends a relay alert without naming the PC when that would take it past what the relay passes on", async () => {
    let delivered = 0;
    const app = relaySubscription();
    const push = subscribed({ serverId: () => "0123456789abcdef0123456789abcdef", onAlertDelivered: () => { delivered += 1; } }, app);
    const sent = spyOn(globalThis, "fetch");
    try {
      for (const [length, named] of [[2600, true], [2740, false]] as const) {
        sent.mockClear();
        fake.received.length = 0;
        seed1(push, "x".repeat(length));
        await send(push, "working", "blocked");
        const payload = fake.received[0]!.payload;
        expect(payload.title).toBe("x".repeat(length));
        expect(payload.endpoint).toBe(named ? app.endpoint : undefined);
        expect(payload.server_id).toBe(named ? "0123456789abcdef0123456789abcdef" : undefined);
        expect((sent.mock.calls as unknown as [[string, { body: Uint8Array }]])[0]![1].body.byteLength).toBeLessThanOrEqual(RELAY_MAX_BODY_BYTES);
      }
    } finally { sent.mockRestore(); }
    expect(delivered).toBe(2);
  });

  it("counts a pane alert a device took, never the test push or one the push service refused", async () => {
    let delivered = 0;
    const push = subscribed({ onAlertDelivered: () => { delivered += 1; } });
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(delivered).toBe(0);
    seed1(push, "claude: fix the build");
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received.at(-1)!.payload).toMatchObject({ pane_id: "w1:p1" });
    expect(delivered).toBe(1);
    fake.answerWith(500);
    await send(push, "working", "blocked");
    expect(delivered).toBe(1);
  });

  it("forgets a device its push service reports gone", async () => {
    const push = subscribed();
    await expectGone(push);
    expect(readJson("push-subscriptions.json")).toEqual([]);
    expect(await push.sendTest(fake.subscription.endpoint)).toBeNull();
  });

  it.each([404, 410])("answers subscription_gone on the first test when the push service returns %i", async (status) => {
    const push = subscribed();
    fake.answerWith(status);
    const response = await pushReq("/api/push/test", { endpoint: fake.subscription.endpoint }, push);
    expect(response?.status).toBe(410);
    expect(await errorCode(response)).toBe("subscription_gone");
  });

  it("refuses a re-registration of an endpoint its push service retired, so the device subscribes anew", async () => {
    const push = subscribed();
    await expectGone(push);
    const again = (await pushReq("/api/push/subscribe", { subscription: fake.subscription }, push))!;
    expect(again.status).toBe(410);
    expect(await errorCode(again)).toBe("subscription_gone");
    expect(readJson("push-subscriptions.json")).toEqual([]);
    const tested = (await pushReq("/api/push/test", { endpoint: fake.subscription.endpoint }, push))!;
    expect(tested.status).toBe(410);
    expect(await errorCode(tested)).toBe("subscription_gone");
    const unknown = (await pushReq("/api/push/test", { endpoint: "https://push.example/never-known" }, push))!;
    expect(unknown.status).toBe(404);
    expect(await errorCode(unknown)).toBe("subscription_not_found");
  });

  it("still refuses a retired endpoint after a server restart", async () => {
    await expectGone(subscribed());
    expect(modeOf(stateFile("push-retired.json"))).toBe(0o600);
    expect(readFileSync(stateFile("push-retired.json"), "utf8")).not.toContain(fake.subscription.endpoint);
    const restarted = makePush();
    const again = (await pushReq("/api/push/subscribe", { subscription: fake.subscription }, restarted))!;
    expect(again.status).toBe(410);
    expect(await errorCode(again)).toBe("subscription_gone");
    expect((await pushReq("/api/push/subscribe", { subscription: { ...fake.subscription, endpoint: `${fake.subscription.endpoint}-other` } }, restarted))?.status).toBe(204);
  });

  it("never hands a retired endpoint to another device, however long ago it was retired, and ignores a malformed file", async () => {
    let clock = 1_000_000;
    const push = makePush({ now: () => clock });
    push.subscribe(fake.subscription, undefined, "owner");
    await expectGone(push);
    clock += 31 * 24 * 60 * 60 * 1000;
    const theirs = { endpoint: fake.subscription.endpoint, keys: { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") } };
    for (const service of [push, makePush({ now: () => clock })]) {
      const response = (await pushReq("/api/push/subscribe", { subscription: theirs }, service, "watch"))!;
      expect(response.status).toBe(410);
      expect(await errorCode(response)).toBe("subscription_gone");
    }
    expect(readJson("push-subscriptions.json")).toEqual([]);
    expect(readFileSync(stateFile("push-retired.json"), "utf8")).toContain("owner");
    writeFileSync(stateFile("push-retired.json"), "not json");
    expect(makePush().retired(fake.subscription.endpoint)).toBe(false);
  });

  it("keeps refusing, and forgets on goodbye, an endpoint retired under the spelling it was handed over", async () => {
    const legacy = `${fake.subscription.endpoint}#legacy`;
    const raw = createHash("sha256").update(legacy).digest("base64url");
    writeJson("push-retired.json", [{ hash: raw, at: 1, owner: "owner" }]);
    writeJson("push-delivery.json", [{ hash: raw, owner: "owner", keys: "k", success_at: null, failure_at: Date.now(), failure: "gone", at: Date.now() }]);
    const push = makePush();
    expect((await pushReq("/api/push/subscribe", { subscription: { ...fake.subscription, endpoint: legacy } }, push, "watch"))?.status).toBe(410);
    expect((await pushReq("/api/push/test", { endpoint: legacy }, push, "watch"))?.status).toBe(410);
    expect(existsSync(stateFile("push-subscriptions.json"))).toBe(false);
    expect((await pushReq("/api/push/subscribe", { endpoint: legacy }, push, "watch", { method: "DELETE" }))?.status).toBe(204);
    expect(readJson("push-delivery.json")).toEqual([]);
  });

  it("stops pushing to a retired subscription when the subscription file cannot be written", async () => {
    const push = makePush();
    push.subscribe(fake.subscription, undefined, null);
    push.publicKey();
    const rename = spyOn(privateStateFs, "renameSync").mockImplementation(() => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); });
    try {
      await quietError(async (quiet) => {
        await expectGone(push);
        expect(await push.sendTest(fake.subscription.endpoint)).toBeNull();
        expect(fake.received).toHaveLength(0);
        expect(quiet.mock.calls.some(([line]) => String(line).includes("push-subscriptions.json"))).toBe(true);
      });
    } finally { rename.mockRestore(); }
    expect(await makePush().sendTest(fake.subscription.endpoint)).toBeNull();
    expect(fake.received).toHaveLength(0);
    push.unsubscribe(fake.subscription.endpoint);
    expect(readJson("push-subscriptions.json")).toEqual([]);
    expect(await makePush().sendTest(fake.subscription.endpoint)).toBeNull();
    push.subscribe({ ...fake.subscription, endpoint: `${fake.subscription.endpoint}-other` }, undefined, null);
    expect((readJson("push-subscriptions.json") as { endpoint: string }[]).map((e) => e.endpoint)).toEqual([`${fake.subscription.endpoint}-other`]);
  });

  it("keeps a subscription and the key pair it was made for under the spelling it was handed over", async () => {
    const { endpoint, keys } = fake.subscription;
    expect(parseSubscription({ endpoint: `${endpoint}#x`, keys }, { loopbackHttp: true })?.endpoint).toBe(`${endpoint}#x`);
    writeJson("push-keys.json", { keys: [{ ...webpush.generateVAPIDKeys(), endpoints: [`${endpoint}#old-import`] }] });
    const push = subscribed();
    expect(await push.sendTest(endpoint)).toEqual({ ok: true });
    expect(fake.received[0]).toMatchObject({ vapidKey: push.publicKey(), vapidValid: true });
  });

  it("refuses another spelling of a retired endpoint as that endpoint", async () => {
    const push = subscribed();
    await expectGone(push);
    const url = new URL(fake.subscription.endpoint);
    for (const endpoint of [`${fake.subscription.endpoint}#attacker`, `HTTP://${url.host}/push/x/..${url.pathname.slice("/push".length)}`]) {
      expect((await pushReq("/api/push/subscribe", { subscription: { ...fake.subscription, endpoint } }, push, "watch"))!.status).toBe(410);
      expect((await pushReq("/api/push/test", { endpoint }, push, "watch"))!.status).toBe(410);
    }
    expect(readJson("push-subscriptions.json")).toEqual([]);
  });

  it("keeps a device through a failure that is not a goodbye", async () => {
    const push = subscribed();
    fake.answerWith(500);
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: false, status: 500, gone: false });
    const response = await pushReq("/api/push/test", { endpoint: fake.subscription.endpoint }, push);
    expect(response?.status).toBe(502);
    expect(await errorCode(response)).toBe("push_failed");
    fake.answerWith(201);
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
  });
});

describe("alert timing and each device's choice", () => {
  const SHORT = 40, LONG = 80;
  function timed(alerts?: AlertPrefs) {
    let clock = 0;
    const push = makePush({ timing: { short: SHORT, long: LONG, longTurn: 1_000 }, now: () => clock });
    push.subscribe(fake.subscription, alerts);
    seed1(push, "claude", "idle");
    return { push, advance: (ms: number) => { clock += ms; } };
  }

  it("calls off a derived Codex finish when it is seen or a new turn begins", async () => {
    const { push } = timed({ input: true, done: "always" });
    const completions = new CompletionTracker();
    const report = (s: AgentStatus) => push.onStatus("w1:p1", completions.observe("w1:p1", s, "codex"));
    await report("working");
    await report("unknown");
    expect(completions.seen("w1:p1")).toBe(true);
    await push.onStatus("w1:p1", "idle");
    await push.settled();
    expect(fake.received).toHaveLength(0);
    await report("working");
    await report("unknown");
    await report("working");
    await push.settled();
    expect(fake.received).toHaveLength(0);
    await report("unknown");
    await push.settled();
    expect(bodies()).toEqual(["work finished"]);
  });

  it("calls off a question answered before it goes out, and sends one left waiting", async () => {
    await withHeldTimers([SHORT, LONG], async (timers) => {
      const { push } = timed();
      await send(push, "working", "blocked");
      expect(timers.pending()).toBe(1);
      await push.onStatus("w1:p1", "working");
      expect(timers.pending()).toBe(0);
      await push.settled();
      expect(fake.received).toHaveLength(0);
      await push.onStatus("w1:p1", "blocked");
      timers.fire();
      await push.settled();
      expect(bodies()).toEqual(["waiting for your input"]);
    });
  });

  it("tells a finish only after a turn that worked a while, and not one followed by the next prompt", async () => {
    await withHeldTimers([SHORT, LONG], async (timers) => {
      const { push, advance } = timed();
      await push.onStatus("w1:p1", "working");
      advance(500);
      await push.onStatus("w1:p1", "done");
      expect(timers.pending()).toBe(0);
      await push.settled();
      expect(fake.received).toHaveLength(0);
      await push.onStatus("w1:p1", "working");
      advance(2_000);
      await push.onStatus("w1:p1", "done");
      expect(timers.pending()).toBe(1);
      await push.onStatus("w1:p1", "working");
      expect(timers.pending()).toBe(0);
      await push.settled();
      expect(fake.received).toHaveLength(0);
      advance(2_000);
      await push.onStatus("w1:p1", "done");
      timers.fire();
      await push.settled();
      expect(bodies()).toEqual(["work finished"]);
    });
  });

  it("tells a new pane's first reading as a change from its creation, once, never between two readings at rest nor for a pane it heard of", async () => {
    await withHeldTimers([SHORT, LONG], async (timers) => {
      const { push } = timed({ input: true, done: "always" });
      await push.firstStatus("w2:p1", "unknown", "blocked");
      await push.onStatus("w2:p1", "blocked");
      expect(timers.pending()).toBe(1);
      await push.firstStatus("w3:p1", "unknown", "done");
      await push.firstStatus("w4:p1", "idle", "done");
      await push.firstStatus("w5:p1", "unknown", "working");
      await push.firstStatus("w1:p1", "unknown", "blocked");
      expect(timers.pending()).toBe(2);
      timers.fire();
      await push.settled();
      expect(fake.received.map((r) => `${r.payload.pane_id} ${r.payload.body}`).sort()).toEqual(["w2:p1 waiting for your input", "w3:p1 work finished"]);
      await push.onStatus("w4:p1", "done");
      await push.onStatus("w5:p1", "working");
      expect(timers.pending()).toBe(0);
    });
  });

  it("calls off a new pane's first question once a snapshot no longer lists it", async () => {
    await withHeldTimers([SHORT, LONG], async (timers) => {
      const { push } = timed();
      await push.firstStatus("w2:p1", "unknown", "blocked");
      expect(timers.pending()).toBe(1);
      push.gone([pane("w1:p1", "idle", "claude")], new Set());
      expect(timers.pending()).toBe(0);
      await push.settled();
      expect(fake.received).toHaveLength(0);
    });
  });

  it("does not time a turn from a new pane's first reading: it began before anyone read it", async () => {
    await withHeldTimers([SHORT, LONG], async (timers) => {
      const { push, advance } = timed();
      await push.firstStatus("w2:p1", "unknown", "working");
      await push.firstStatus("w3:p1", "unknown", "blocked");
      timers.fire();
      await push.settled();
      fake.received.length = 0;
      advance(500);
      await push.onStatus("w2:p1", "done");
      await push.onStatus("w3:p1", "done");
      expect(timers.pending()).toBe(2);
      timers.fire();
      await push.settled();
      expect(bodies()).toEqual(["work finished", "work finished"]);
    });
  });

  it("follows what the device chose: no questions, every finish, or no finish at all", async () => {
    const quiet = timed({ input: false, done: "always" });
    await send(quiet.push, "blocked", "done");
    await quiet.push.settled();
    expect(bodies()).toEqual(["work finished"]);
    fake.received.length = 0;
    const none = timed({ input: true, done: "off" });
    await none.push.onStatus("w1:p1", "working");
    none.advance(5_000);
    await none.push.onStatus("w1:p1", "done");
    await none.push.onEnded("w1:p1");
    await none.push.settled();
    expect(fake.received).toHaveLength(0);
  });

  it("tells a permission apart from a question, and one never chosen follows questions", async () => {
    let agentKind: string | undefined = "permission";
    const push = makePush({ timing: ZERO_TIMING, lookupPane: async () => ({ title: "claude", ...(agentKind ? { agent_kind: agentKind } : {}) }) });
    seed1(push);
    const ask = async (alerts: AlertPrefs) => {
      push.subscribe(fake.subscription, alerts);
      await send(push, "working", "blocked");
      await push.settled();
      const kinds = fake.received.map((r) => r.payload.kind);
      fake.received.length = 0;
      return kinds;
    };
    expect(await ask({ input: false, done: "off", permission: true })).toEqual(["permission"]);
    expect(await ask({ input: false, done: "off" })).toEqual([]);
    expect(await ask({ input: true, done: "off" })).toEqual(["permission"]);
    expect(await ask({ input: true, done: "off", permission: false })).toEqual([]);
    agentKind = undefined;
    expect(await ask({ input: true, done: "off", permission: false })).toEqual(["input"]);
    expect(await ask({ input: false, done: "off", permission: true })).toEqual([]);
  });

  it("tells a turn that stopped on an error only to a device that asked, unless the pane moves on first", async () => {
    const off = timed({ input: true, done: "always" });
    await send(off.push, "working", "idle");
    await off.push.onFailed("w1:p1");
    await off.push.settled();
    expect(fake.received).toHaveLength(0);

    const on = timed({ input: true, done: "off", error: true });
    await send(on.push, "working", "idle");
    await on.push.onFailed("w1:p1");
    await on.push.settled();
    expect(fake.received.map((r) => [r.payload.kind, r.payload.body])).toEqual([["error", "stopped on an error"]]);
    fake.received.length = 0;
    await send(on.push, "working", "idle");
    await on.push.onFailed("w1:p1");
    await on.push.onStatus("w1:p1", "working");
    await on.push.settled();
    expect(fake.received).toHaveLength(0);
    await on.push.onFailed("w1:p1");
    await on.push.settled();
    expect(fake.received).toHaveLength(0);
  });

  it.each([
    { name: "delivers a confirmed failure while Claude still looks busy with a queued successor", idleAfter: false },
    { name: "keeps a failure told before a queued turn when that turn ends at once", idleAfter: true },
  ])("$name", async ({ idleAfter }) => {
    const { push } = timed({ input: true, done: "off", error: true });
    await push.onStatus("w1:p1", "working");
    await push.onFailed("w1:p1", undefined, true);
    if (idleAfter) await push.onStatus("w1:p1", "idle");
    await push.settled();
    expect(fake.received.map((m) => m.payload.kind)).toEqual(["error"]);
  });

  it("asks a waiting alert's device again for the PC as the alert goes out", async () => {
    const { push } = timed({ input: true, done: "off" });
    await send(push, "working", "blocked");
    push.subscribe(fake.subscription, { input: true, done: "off", pcs_off: [hostname()] });
    await push.settled();
    expect(fake.received).toHaveLength(0);
  });

  it("tells nothing of a PC the device turned off, by the name the roster gives it", async () => {
    const push = makePush({ localName: "Desk", timing: ZERO_TIMING });
    push.subscribe(fake.subscription, { input: true, done: "always", pcs_off: ["Home PC"] });
    seed1(push, "alpha");
    push.seed([pane("w1:p1", "working", "beta")], "pc-b", "Home PC");
    await push.onStatus("w1:p1", "blocked", "pc-b");
    await push.onEnded("w1:p1", "pc-b");
    await push.onStatus("w1:p1", "blocked");
    await push.settled();
    expect(fake.received.map((r) => r.payload.machine_id ?? "local")).toEqual(["local"]);
    fake.received.length = 0;
    push.subscribe(fake.subscription, { input: true, done: "always", pcs_off: ["Desk"] });
    await push.onStatus("w1:p1", "done");
    await push.onEnded("w1:p1");
    await push.onStatus("w1:p1", "working", "pc-b");
    await push.onStatus("w1:p1", "done", "pc-b");
    await push.settled();
    expect(fake.received.map((r) => r.payload.machine_id ?? "local")).toEqual(["pc-b"]);
  });

  it("tells nothing of a PC the device turned off by its relay ID, whatever the roster it was turned off in calls it (#2876)", async () => {
    const own = "ab".repeat(16), other = "cd".repeat(16);
    const push = makePush({ serverId: () => own, timing: ZERO_TIMING });
    push.subscribe(fake.subscription, { input: true, done: "always", pcs_off: [own, other] });
    seed1(push, "alpha");
    push.seed([pane("w1:p1", "working", "beta")], "pc-b", "Home PC", other);
    push.seed([pane("w1:p1", "working", "gamma")], "pc-c", "Laptop");
    for (const pc of [undefined, "pc-b", "pc-c"]) await push.onStatus("w1:p1", "blocked", pc);
    await push.settled();
    expect(fake.received.map((r) => r.payload.machine_id ?? "local")).toEqual(["pc-c"]);
  });

  it("keeps a device's choice through a re-registration without one, and a restart", async () => {
    const push = makePush();
    push.subscribe(fake.subscription, { input: false, done: "off" });
    push.subscribe(fake.subscription);
    expect((readJson("push-subscriptions.json") as Array<{ alerts?: AlertPrefs }>)[0]!.alerts).toEqual({ input: false, done: "off" });
    const restarted = makePush({ timing: ZERO_TIMING });
    seed1(restarted);
    await restarted.onStatus("w1:p1", "blocked");
    await restarted.settled();
    expect(fake.received).toHaveLength(0);
  });
});

it("cancels the remaining delay group after an earlier device already received its finish", async () => {
  await withFakePush(async (slower) => {
    const push = makePush({ timing: { short: 0, long: 10_000, longTurn: 0 } });
    push.subscribe(fake.subscription, { input: true, done: "always" });
    push.subscribe(slower.subscription, { input: true, done: "long" });
    seed1(push);
    await push.onStatus("w1:p1", "done");
    await fake.waitFor((m) => m.payload.body === "work finished", "early finish", 2000);
    await push.onStatus("w1:p1", "working");
    await push.settled();
    expect(slower.received).toHaveLength(0);
  });
});

it("settles only after a delivery already under way, when a later group is called off", async () => {
  const asked = Promise.withResolvers<void>(), released = Promise.withResolvers<{ title: string }>();
  const push = makePush({ timing: { short: 0, long: 10_000, longTurn: 0 }, lookupPane: () => { asked.resolve(); return released.promise; } });
  await withFakePush(async (slower) => {
    push.subscribe(fake.subscription, { input: true, done: "always" });
    push.subscribe(slower.subscription, { input: true, done: "long" });
    seed1(push);
    await push.onStatus("w1:p1", "done");
    await asked.promise;
    await push.onStatus("w1:p1", "working");
    const settling = push.settled().then(() => fake.received.length);
    released.resolve({ title: "claude" });
    expect(await settling).toBe(1);
    expect(slower.received).toHaveLength(0);
  });
});

it("persists device ownership and refuses revoked and legacy subscriptions after restart", async () => {
  const active = new Set(["device-a"]);
  const canDeliver = (id: string | null | undefined) => id === null || typeof id === "string" && active.has(id);
  const push = makePush({ canDeliver });
  push.subscribe(fake.subscription, undefined, "device-a");
  expect((readJson("push-subscriptions.json") as { device_id?: string }[])[0]!.device_id).toBe("device-a");
  active.clear();
  const restarted = makePush({ canDeliver });
  await restarted.onEnded("w1:p1");
  expect(fake.received).toHaveLength(0);
  restarted.revokeDevice("device-a");
  expect(await restarted.sendTest(fake.subscription.endpoint)).toBeNull();
  push.subscribe(fake.subscription);
  const migrated = makePush({ canDeliver });
  await migrated.onEnded("w1:p1");
  expect(fake.received).toHaveLength(0);
  migrated.subscribe(fake.subscription, undefined, null);
  await migrated.onEnded("w1:p1");
  expect(fake.received).toHaveLength(1);
});

it("keeps a pending alert across re-registration but drops it after device revocation", async () => {
  const active = new Set(["device-a"]);
  const push = makePush({ timing: { short: 20 }, canDeliver: (id) => typeof id === "string" && active.has(id) });
  push.subscribe(fake.subscription, undefined, "device-a");
  seed1(push);
  await push.onStatus("w1:p1", "blocked");
  push.subscribe(fake.subscription, undefined, "device-a");
  await push.settled();
  expect(fake.received).toHaveLength(1);
  await send(push, "working", "blocked");
  active.clear();
  await push.settled();
  expect(fake.received).toHaveLength(1);
});

it("revoked owner cannot receive queued push", async () => {
  const devices = new DeviceStore(stateDir);
  const owner = devices.pair(devices.startPairing().code, "Owner", "drive")!;
  devices.match(owner.token);
  const push = makePush({ timing: { short: 20 }, canDeliver: deviceCanDeliver(devices) });
  push.subscribe(fake.subscription, undefined, owner.device.id);
  seed1(push);
  await push.onStatus("w1:p1", "blocked");
  expect(devices.revokeAll()).toEqual([owner.device.id]);
  await push.settled();
  expect(fake.received).toHaveLength(0);
  await send(push, "working", "blocked");
  await push.settled();
  expect(fake.received).toHaveLength(0);
  push.revokeDevice(owner.device.id);
  expect(readJson("push-subscriptions.json")).toEqual([]);
});

it("tells every other subscriber of a durable enrollment at once, and never the new device", async () => {
  await withFakePush(async (other) => {
    const devices = new DeviceStore(stateDir);
    const push = makePush({ inUse: () => true, canDeliver: deviceCanDeliver(devices) });
    const deliveries: Promise<void>[] = [];
    devices.onPaired((event) => deliveries.push(push.devicePaired(event)));
    const tablet = devices.pair(devices.startPairing().code, "Tablet", "drive")!;
    push.subscribe(fake.subscription, undefined, null);
    push.subscribe(other.subscription, undefined, tablet.device.id);
    expect(deliveries).toHaveLength(0);
    devices.match(tablet.token);
    expect(deliveries).toHaveLength(1);
    await Promise.all(deliveries);
    expect(fake.received.map((p) => p.payload)).toEqual([{ pane_id: null, title: "Ovis", body: "New device paired: Tablet", tag: expect.stringMatching(/^herdr-device-paired-[0-9a-f]{16}$/) }]);
    expect(fake.received[0]!.urgency).toBe("high");
    expect(other.received).toHaveLength(0);
    const phone = devices.pair(devices.startPairing().code, "Phone", "drive")!;
    expect(deliveries).toHaveLength(2);
    await Promise.all(deliveries);
    expect(bodies()).toEqual(["New device paired: Tablet", "New device paired: Phone"]);
    expect(bodies(other)).toEqual(["New device paired: Phone"]);
    expect(fake.received[1]!.payload.tag).not.toBe(fake.received[0]!.payload.tag);
    devices.match(phone.token, Date.now() + 120_000);
    devices.update(phone.device.id, { label: "Pixel" });
    expect(deliveries).toHaveLength(2);
  });
});

it("never pushes a browser's own pairing to it, before or after it paired, while others sharing its sign-in hear it", async () => {
  await withFakePush(async (sibling) => withFakePush(async (keyless) => {
    const devices = new DeviceStore(stateDir);
    devices.match(devices.pair(devices.startPairing().code, "First", "drive")!.token);
    let push = makePush({ inUse: () => true, canDeliver: deviceCanDeliver(devices) });
    const deliveries: Promise<void>[] = [];
    devices.onPaired((event, origin) => deliveries.push(push.devicePaired(event, origin)));
    const self = "a".repeat(32), raced = "c".repeat(32), reissued = "e".repeat(32);
    const sub = (subscription: unknown, owner: string | null, keys: string[]) => pushReq("/api/push/subscribe", { subscription }, push, owner, { keys });
    expect((await sub(fake.subscription, null, [self]))?.status).toBe(204);
    expect((await sub(sibling.subscription, null, ["b".repeat(32)]))?.status).toBe(204);
    expect((await sub(keyless.subscription, null, []))?.status).toBe(204);
    expect((readJson("push-subscriptions.json") as unknown[])[0]).toMatchObject({ device_id: null, browser_keys: [self] });
    push = makePush({ inUse: () => true, canDeliver: deviceCanDeliver(devices) });
    const own = devices.pair(devices.startPairing().code, "Self", "drive", Date.now(), [raced, self])!;
    await Promise.all(deliveries);
    expect(fake.received).toHaveLength(0);
    expect(bodies(sibling)).toEqual(["New device paired: Self"]);
    expect(bodies(keyless)).toEqual(["New device paired: Self"]);
    expect((await sub(fake.subscription, own.device.id, []))?.status).toBe(204);
    expect((await sub(fake.subscription, own.device.id, [reissued]))?.status).toBe(204);
    expect((readJson("push-subscriptions.json") as unknown[])[0]).toMatchObject({ device_id: own.device.id, browser_keys: [self, reissued] });
    devices.pair(devices.startPairing().code, "Again", "drive", Date.now(), [self]);
    await Promise.all(deliveries);
    expect(fake.received).toHaveLength(0);
    expect(bodies(sibling)).toEqual(["New device paired: Self", "New device paired: Again"]);
    devices.pair(devices.startPairing().code, "Elsewhere", "drive", Date.now(), ["d".repeat(32)]);
    await Promise.all(deliveries);
    expect(bodies()).toEqual(["New device paired: Elsewhere"]);
  }));
});

it("keeps a subscription made through the open LAN only while the LAN stays open", async () => {
  let gated = false;
  const push = makePush({ canDeliver: (id) => id === null || (id === undefined ? !gated : false) });
  expect((await pushReq("/api/push/subscribe", { subscription: fake.subscription }, push, undefined, { host: "192.168.1.20:8787" }))?.status).toBe(204);
  expect((readJson("push-subscriptions.json") as unknown[])[0]).not.toHaveProperty("device_id");
  await push.onEnded("w1:p1");
  expect(fake.received).toHaveLength(1);
  gated = true;
  await push.onEnded("w1:p2");
  expect(fake.received).toHaveLength(1);
});

describe("push delivery health (#1039)", () => {
  const statusReq = (push: PushService, subscription: unknown, owner: string | null | undefined) => pushReq("/api/push/status", { subscription }, push, owner);

  it("gone history survives restart", async () => {
    let clock = 1_700_000_000_000;
    const push = makePush({ now: () => clock });
    push.subscribe(fake.subscription, undefined, null);
    expect(push.status(fake.subscription, null)).toEqual(BLANK_STATUS);
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    clock += 1000;
    await expectGone(push);
    const expected = { registered: false, last_success_at: new Date(1_700_000_000_000).toISOString(), last_failure_at: new Date(1_700_000_001_000).toISOString(), last_failure: "gone" as const };
    expect(push.status(fake.subscription, null)).toEqual(expected);
    expect(modeOf(stateFile("push-delivery.json"))).toBe(0o600);
    const raw = readFileSync(stateFile("push-delivery.json"), "utf8");
    for (const secret of [fake.subscription.endpoint, fake.subscription.keys.p256dh, fake.subscription.keys.auth]) expect(raw).not.toContain(secret);
    const vapid = readFileSync(stateFile("vapid.json"), "utf8");
    const restarted = makePush({ now: () => clock });
    expect(restarted.status(fake.subscription, null)).toEqual(expected);
    expect(restarted.publicKey()).toBe(push.publicKey());
    expect(readFileSync(stateFile("vapid.json"), "utf8")).toBe(vapid);
    const response = (await statusReq(restarted, fake.subscription, null))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    expect(makePush({ now: () => clock + 31 * 24 * 60 * 60 * 1000 }).status(fake.subscription, null)).toBeNull();
    restarted.unsubscribe(fake.subscription.endpoint);
    expect(restarted.status(fake.subscription, null)).toBeNull();
    expect(readJson("push-delivery.json")).toEqual([]);
  });

  it("expires the history on the running service, never the retired mark; a goodbye takes the history, and only a revocation also the mark", async () => {
    let clock = 1_700_000_000_000;
    const push = makePush({ now: () => clock });
    const endpoint = fake.subscription.endpoint;
    const retire = async (owner: string | null) => {
      push.subscribe(fake.subscription, undefined, owner);
      await expectGone(push, endpoint);
      expect(push.status(fake.subscription, owner)?.last_failure).toBe("gone");
      expect(push.retired(endpoint)).toBe(true);
    };
    await retire(null);
    clock += 31 * 24 * 60 * 60 * 1000;
    expect(push.status(fake.subscription, null)).toBeNull();
    expect(push.retired(endpoint)).toBe(true);
    expect(readJson("push-delivery.json")).toEqual([]);
    expect(readJson("push-retired.json")).toHaveLength(1);
    await retire(null);
    push.unsubscribe(endpoint);
    expect(push.status(fake.subscription, null)).toBeNull();
    expect(push.retired(endpoint)).toBe(true);
    await retire("device-a");
    push.revokeDevice("device-a");
    expect(push.status(fake.subscription, "device-a")).toBeNull();
    expect(push.retired(endpoint)).toBe(false);
    expect(makePush({ now: () => clock }).retired(endpoint)).toBe(false);
  });

  it("revocation removes owned health", async () => {
    await withFakePush(async (other) => {
      const push = makePush();
      push.subscribe(fake.subscription, undefined, "device-a");
      push.subscribe(other.subscription, undefined, "device-b");
      expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
      expect(await push.sendTest(other.subscription.endpoint)).toEqual({ ok: true });
      expect(push.status(fake.subscription, "device-a")?.last_success_at).not.toBeNull();
      push.revokeDevice("device-a");
      expect(push.status(fake.subscription, "device-a")).toBeNull();
      expect(readJson("push-delivery.json")).toHaveLength(1);
      expect(push.status(other.subscription, "device-b")?.last_success_at).not.toBeNull();
      expect(makePush().status(fake.subscription, "device-a")).toBeNull();
    });
  });

  it("revocation removes a retired mark whose history was evicted", async () => {
    let clock = 1_700_000_000_000;
    const push = makePush({ now: () => clock });
    const endpoint = fake.subscription.endpoint;
    push.subscribe(fake.subscription, undefined, "device-a");
    await expectGone(push, endpoint);
    expect(push.retired(endpoint)).toBe(true);
    const [owned] = readJson("push-delivery.json") as { keys: string }[];
    writeJson("push-delivery.json", [owned, ...Array.from({ length: 999 }, (_, i) => ({ hash: `later-${i}`, owner: "device-b", keys: owned!.keys, success_at: clock + i + 1, failure_at: null, failure: null, at: clock + i + 1 }))]);
    clock += 2000;
    const restarted = makePush({ now: () => clock });
    const newest = { ...fake.subscription, endpoint: `${endpoint}-b` };
    restarted.subscribe(newest, undefined, "device-b");
    fake.answerWith(201);
    expect(await restarted.sendTest(newest.endpoint)).toEqual({ ok: true });
    expect(restarted.status(fake.subscription, "device-a")).toBeNull();
    expect(readJson("push-delivery.json")).toHaveLength(1000);
    expect(restarted.retired(endpoint)).toBe(true);
    restarted.revokeDevice("device-a");
    expect(restarted.retired(endpoint)).toBe(false);
    expect(makePush({ now: () => clock }).retired(endpoint)).toBe(false);
    const third = makePush({ now: () => clock });
    third.subscribe(fake.subscription, undefined, "device-c");
    await expectGone(third, endpoint);
    third.revokeDevice("device-b");
    expect(third.retired(endpoint)).toBe(true);
    expect(makePush({ now: () => clock }).retired(endpoint)).toBe(true);
  });

  it("keeps a mark two owners' spellings were retired under through either owner's revocation", async () => {
    const push = makePush();
    const endpoint = fake.subscription.endpoint;
    push.subscribe(fake.subscription, undefined, "device-a");
    push.subscribe({ ...fake.subscription, endpoint: `${endpoint}#b` }, undefined, "device-b");
    await expectGone(push, endpoint);
    await expectGone(push, `${endpoint}#b`);
    push.revokeDevice("device-b");
    expect(push.retired(endpoint)).toBe(true);
    push.revokeDevice("device-a");
    expect(push.retired(endpoint)).toBe(true);
    expect(makePush().retired(endpoint)).toBe(true);
  });

  it("writes the marks a revocation removed before the endpoint is subscribed again", async () => {
    const push = makePush();
    push.subscribe(fake.subscription, undefined, "device-a");
    await expectGone(push);
    const blocker = stateFile(`push-retired.json.${process.pid}.tmp`);
    mkdirSync(blocker);
    await quietError(() => push.revokeDevice("device-a"));
    rmSync(blocker, { recursive: true });
    expect((await pushReq("/api/push/subscribe", { subscription: fake.subscription }, push, "device-b"))?.status).toBe(204);
    fake.answerWith(201);
    expect(await makePush().sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
  });

  it("revocation takes the device's history and marks when the retired list cannot be written", async () => {
    const push = makePush();
    push.subscribe(fake.subscription, undefined, "device-a");
    await expectGone(push);
    rmSync(stateFile("push-retired.json"));
    mkdirSync(stateFile("push-retired.json"));
    await quietError(() => {
      push.revokeDevice("device-a");
      expect(push.retired(fake.subscription.endpoint)).toBe(false);
      expect(push.status(fake.subscription, "device-a")).toBeNull();
      expect(readJson("push-delivery.json")).toEqual([]);
    });
  });

  it("foreign and unknown health are indistinguishable", async () => {
    const push = makePush();
    push.subscribe(fake.subscription, undefined, "device-a");
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    const own = (await statusReq(push, fake.subscription, "device-a"))!;
    expect(own.status).toBe(200);
    expect(((await own.json()) as { registered: boolean }).registered).toBe(true);
    const unknown = (await statusReq(push, { ...fake.subscription, endpoint: `${fake.subscription.endpoint}-never-known` }, "device-a"))!;
    const unknownBody = await unknown.json();
    expect(unknown.status).toBe(404);
    expect(unknownBody).toEqual({ error: { code: "subscription_not_found", message: "this device is not subscribed" } });
    const wrongKeys = { ...fake.subscription, keys: { ...fake.subscription.keys, auth: Buffer.alloc(16, 9).toString("base64url") } };
    for (const [label, subscription, owner] of [["another device", fake.subscription, "device-b"], ["a local sign-in", fake.subscription, null], ["the owner with the wrong keys", wrongKeys, "device-a"]] as const) {
      const response = (await statusReq(push, subscription, owner))!;
      expect([label, response.status]).toEqual([label, 404]);
      expect([label, await response.json()]).toEqual([label, unknownBody]);
    }
    for (const subscription of [fake.subscription, { ...fake.subscription, endpoint: `${fake.subscription.endpoint}-never-known` }]) {
      const response = (await statusReq(push, subscription, undefined))!;
      expect([response.status, await response.json()]).toEqual([403, { error: { code: "status_unavailable", message: "this sign-in has no device to answer for" } }]);
    }
    fake.answerWith(410);
    await push.sendTest(fake.subscription.endpoint);
    expect((await statusReq(push, fake.subscription, "device-a"))!.status).toBe(200);
    expect((await statusReq(push, fake.subscription, "device-b"))!.status).toBe(404);
    expect((await statusReq(push, wrongKeys, "device-a"))!.status).toBe(404);
    const legacy = makePush({ stateDir: join(stateDir, "legacy") });
    fake.answerWith(201);
    legacy.subscribe(fake.subscription);
    expect(await legacy.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(legacy.status(fake.subscription, undefined)).toBeNull();
    expect(legacy.status(fake.subscription, null)).toBeNull();
  });

  it("late delivery cannot retire replacement", async () => {
    const requested = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch() { requested.resolve(); await held.promise; return new Response(null, { status: 410 }); } });
    try {
      const push = makePush();
      const endpoint = `http://127.0.0.1:${slow.port}/push/1`;
      const first = { ...fake.subscription, endpoint };
      push.subscribe(first, undefined, null);
      const delivery = push.sendTest(endpoint);
      await requested.promise;
      const replacement = { endpoint, keys: { ...fake.subscription.keys, auth: Buffer.alloc(16, 7).toString("base64url") } };
      push.subscribe(replacement, undefined, "device-b");
      held.resolve();
      expect(await delivery).toEqual({ ok: false, status: 410, gone: true });
      expect(push.retired(endpoint)).toBe(false);
      expect(readJson("push-subscriptions.json")).toMatchObject([{ endpoint, device_id: "device-b" }]);
      expect(push.status(replacement, "device-b")).toEqual(BLANK_STATUS);
      expect(push.status(first, null)).toBeNull();
    } finally { held.resolve(); slow.stop(true); }
  });

  it("keeps at most as many records as retired endpoints, the oldest written forgotten first", async () => {
    const now = 1_700_000_000_000;
    const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
    const keys = sha(`${fake.subscription.keys.p256dh}.${fake.subscription.keys.auth}`);
    const endpointAt = (i: number) => `${fake.subscription.endpoint}-${i}`;
    writeJson("push-delivery.json", Array.from({ length: 1200 }, (_, i) => ({ hash: sha(endpointAt(i)), owner: null, keys, success_at: now + i, failure_at: null, failure: null, at: now + i })));
    const push = makePush({ now: () => now + 2000 });
    for (const i of [0, 199]) expect(push.status({ ...fake.subscription, endpoint: endpointAt(i) }, null)).toBeNull();
    for (const i of [200, 1199]) expect(push.status({ ...fake.subscription, endpoint: endpointAt(i) }, null)?.registered).toBe(false);
    push.subscribe(fake.subscription, undefined, null);
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(push.status({ ...fake.subscription, endpoint: endpointAt(200) }, null)).toBeNull();
    expect(push.status({ ...fake.subscription, endpoint: endpointAt(201) }, null)?.registered).toBe(false);
    expect(readJson("push-delivery.json")).toHaveLength(1000);
  });

  it("records a test push and every kind of answer, and a failure after a success stays history", async () => {
    let clock = 1_700_000_000_000;
    const push = makePush({ now: () => clock });
    push.subscribe(fake.subscription, undefined, null);
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    for (const [status, failure] of [[503, "server"], [429, "throttled"], [403, "key-mismatch"], [401, "key-mismatch"], [400, "rejected"], [413, "rejected"]] as const) {
      clock += 1000;
      fake.answerWith(status);
      expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: false, status, gone: false });
      expect(push.status(fake.subscription, null)).toEqual({ registered: true, last_success_at: new Date(1_700_000_000_000).toISOString(), last_failure_at: new Date(clock).toISOString(), last_failure: failure });
    }
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
    const unreachable = `http://127.0.0.1:${closed.port}/push/none`;
    closed.stop(true);
    push.subscribe({ ...fake.subscription, endpoint: unreachable }, undefined, null);
    clock += 1000;
    expect(await push.sendTest(unreachable)).toEqual({ ok: false, status: null, gone: false });
    expect(push.status({ ...fake.subscription, endpoint: unreachable }, null)?.last_failure).toBe("network");
    const gated = makePush({ now: () => clock, canDeliver: () => false });
    clock += 1000;
    expect(await gated.sendTest(fake.subscription.endpoint)).toEqual({ ok: false, status: null, gone: false });
    expect(gated.status(fake.subscription, null)?.last_failure_at).toBe(new Date(clock - 2000).toISOString());
    writeFileSync(stateFile("push-delivery.json"), "not json");
    expect(makePush().status(fake.subscription, null)).toEqual(BLANK_STATUS);
    const hash = createHash("sha256").update(fake.subscription.endpoint).digest("base64url");
    const keys = createHash("sha256").update(`${fake.subscription.keys.p256dh}.${fake.subscription.keys.auth}`).digest("base64url");
    for (const times of [{ success_at: 1e100 }, { failure_at: -1e100, failure: "gone" }, { at: 1e100 }]) {
      writeJson("push-delivery.json", [{ hash, owner: null, keys, success_at: clock, failure_at: null, failure: null, at: clock, ...times }]);
      expect(makePush({ now: () => clock }).status(fake.subscription, null)).toEqual(BLANK_STATUS);
    }
  });

  it("rewrites its files without what expired, so a revocation leaves nothing of the device on disk", () => {
    const now = 1_700_000_000_000, old = now - 31 * 24 * 60 * 60 * 1000;
    writeJson("push-delivery.json", [
      { hash: "h-old", owner: "device-x", keys: "k", success_at: old, failure_at: null, failure: null, at: old },
      { hash: "h-new", owner: "device-y", keys: "k", success_at: now, failure_at: null, failure: null, at: now },
    ]);
    writeJson("push-retired.json", [{ hash: "h-old", at: old, owner: "device-x" }, { hash: "h-new", at: now, owner: "device-y" }]);
    makePush({ now: () => now }).revokeDevice("device-x");
    const hashes = (file: string) => (readJson(file) as { hash: string }[]).map((e) => e.hash);
    expect(hashes("push-delivery.json")).toEqual(["h-new"]);
    expect(hashes("push-retired.json")).toEqual(["h-new"]);
  });

  it("forgets a retired subscription when the retired list cannot be written, and keeps the mark in memory", async () => {
    mkdirSync(stateFile("push-retired.json"));
    await quietError(async (quiet) => {
      const push = makePush();
      push.subscribe(fake.subscription, undefined, null);
      await expectGone(push);
      expect(readJson("push-subscriptions.json")).toEqual([]);
      expect(await push.sendTest(fake.subscription.endpoint)).toBeNull();
      expect(push.retired(fake.subscription.endpoint)).toBe(true);
      expect((await pushReq("/api/push/subscribe", { subscription: fake.subscription }, push))?.status).toBe(410);
      expect(quiet.mock.calls.some(([line]) => String(line).includes("push-retired.json"))).toBe(true);
    });
  });

  it("counts a push's outcome, a retirement included, when its record cannot be written", async () => {
    mkdirSync(stateFile("push-delivery.json"));
    await quietError(async (quiet) => {
      const push = makePush();
      push.subscribe(fake.subscription, undefined, null);
      expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
      expect(push.status(fake.subscription, null)?.last_success_at).not.toBeNull();
      await expectGone(push);
      expect(push.retired(fake.subscription.endpoint)).toBe(true);
      expect(push.status(fake.subscription, null)).toMatchObject({ registered: false, last_failure: "gone" });
      expect(quiet.mock.calls.some(([line]) => String(line).includes("push-delivery.json"))).toBe(true);
    });
  });
});

it("never follows a redirect: an https endpoint cannot send the alert on to a local service", async () => {
  const redirector = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 307, headers: { location: fake.subscription.endpoint } }) });
  try {
    const push = makePush();
    const endpoint = `http://127.0.0.1:${redirector.port}/push/1`;
    push.subscribe({ ...fake.subscription, endpoint });
    expect((await push.sendTest(endpoint))?.ok).toBe(false);
    expect(fake.received).toHaveLength(0);
  } finally { redirector.stop(true); }
});

describe("a window of the app in use (#751)", () => {
  const withFakeTimers = async (fn: () => Promise<void>) => { jest.useFakeTimers(); try { await fn(); } finally { jest.useRealTimers(); } };

  it.each([["blocked", "input"], ["done", "done"]] as const)("sends a still-%s alert after five minutes even while a window stays in use (#4201)", async (status, kind) => {
    const push = makePush({ inUse: () => true });
    push.subscribe(fake.subscription, { input: true, done: "always" });
    seed1(push);
    await withFakeTimers(async () => {
      await push.onStatus("w1:p1", status);
      jest.advanceTimersByTime(5 * 60_000 - 1);
      expect(fake.received).toHaveLength(0);
      jest.advanceTimersByTime(1);
    });
    await push.settled();
    expect(fake.received.map((r) => r.payload.kind)).toEqual([kind]);
  });

  it("holds a question while a window is in use, cancels it on exit, and sends normally once no window is in use", async () => {
    let inUse = true;
    const push = makePush({ timing: { short: 0 }, inUse: () => inUse });
    push.subscribe(fake.subscription);
    seed1(push, "claude: fix the build");
    await withFakeTimers(async () => {
      await push.onStatus("w1:p1", "blocked");
      jest.advanceTimersByTime(1);
      await push.onEnded("w1:p1");
      jest.advanceTimersByTime(5 * 60_000);
    });
    await push.settled();
    expect(fake.received).toHaveLength(0);
    expect(await push.sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(fake.received.map((r) => r.payload.tag)).toEqual(["herdr-test"]);
    inUse = false;
    await send(push, "working", "blocked");
    await push.settled();
    expect(bodies()).toEqual(["Alerts are on for this device", "waiting for your input"]);
  });

  it("defers an alert when a window comes into use before due or during title lookup, and cancels on work/move", async () => {
    let inUse = false;
    const p1 = makePush({ timing: ZERO_TIMING, inUse: () => inUse });
    p1.subscribe(fake.subscription);
    seed1(p1);
    await withFakeTimers(async () => {
      await p1.onStatus("w1:p1", "blocked");
      inUse = true;
      jest.advanceTimersByTime(1);
      await p1.onStatus("w1:p1", "working");
      jest.advanceTimersByTime(5 * 60_000);
    });
    await p1.settled();
    expect(fake.received).toHaveLength(0);

    inUse = false;
    const p2 = makePush({ timing: { short: 0 }, inUse: () => inUse, lookupPane: async () => { inUse = true; return { title: "claude" }; } });
    p2.subscribe(fake.subscription);
    seed1(p2);
    const nextTurn = setImmediate;
    await withFakeTimers(async () => {
      await p2.onStatus("w1:p1", "blocked");
      jest.advanceTimersByTime(1);
      await new Promise<void>((resolve) => { nextTurn(resolve); });
      expect(inUse).toBe(true);
      await p2.onStatus("w1:p1", "working");
      jest.advanceTimersByTime(5 * 60_000);
    });
    await p2.settled();
    expect(fake.received).toHaveLength(0);

    const p3 = makePush({ inUse: () => true });
    p3.subscribe(fake.subscription, { input: true, done: "always" });
    seed1(p3);
    await withFakeTimers(async () => {
      await p3.onStatus("w1:p1", "done");
      jest.advanceTimersByTime(10_000);
      p3.resync([pane("w1:p1", "idle", "claude")], new Set());
      p3.moved("w1:p1", "w2:p1", "working");
      jest.advanceTimersByTime(5 * 60_000);
    });
    await p3.settled();
    expect(fake.received).toHaveLength(0);
  });
});

describe("push resync after lost status events", () => {
  it("calls off the waiting alert of a pane that closed while events were lost", async () => {
    const push = makePush({ timing: { short: 50, long: 50, longTurn: 0 } });
    push.subscribe(fake.subscription);
    push.seed([pane("w1:p1", "working", "gone"), pane("w1:p2", "working", "kept"), pane("w1:p3", "working", "new")]);
    await push.onStatus("w1:p1", "blocked");
    await push.onStatus("w1:p3", "blocked");
    push.resync([pane("w1:p2", "working", "kept")], new Set(["w1:p3"]));
    await push.settled();
    expect(fake.received.map((r) => r.payload.title)).toEqual(["new"]);
  });

  it("takes a clean pane's snapshot status as its baseline and announces nothing", async () => {
    const push = subscribed();
    seed1(push);
    push.resync([pane("w1:p1", "blocked", "claude")], new Set());
    await push.settled();
    expect(fake.received).toHaveLength(0);
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received).toHaveLength(0);
    await push.onStatus("w1:p1", "done");
    expect(bodies()).toHaveLength(1);
  });

  it("calls off an alert still waiting for a pane that is at rest by the snapshot", async () => {
    const push = makePush({ timing: { short: 50, long: 50, longTurn: 0 } });
    push.subscribe(fake.subscription);
    seed1(push);
    await push.onStatus("w1:p1", "blocked");
    push.resync([pane("w1:p1", "idle", "claude")], new Set());
    await push.settled();
    expect(fake.received).toHaveLength(0);
  });

  it.each([
    ["closes", (push: PushService) => push.closed("w1:p1")],
    ["is gone from a snapshot", (push: PushService) => push.gone([], new Set())],
  ])("drops a finish already under way when its pane %s", async (_name, away) => {
    const asked = Promise.withResolvers<void>(), looked = Promise.withResolvers<void>();
    const push = makePush({ timing: ZERO_TIMING, lookupPane: async () => { asked.resolve(); await looked.promise; return { title: "claude" }; } });
    push.subscribe(fake.subscription);
    seed1(push);
    await push.onStatus("w1:p1", "done");
    await asked.promise;
    away(push);
    looked.resolve();
    await push.settled();
    expect(fake.received).toHaveLength(0);
  });

  it("leaves a pane with a newer event, and done versus idle, as they are", async () => {
    const push = subscribed();
    push.seed([pane("w1:p1", "working", "a"), pane("w1:p2", "working", "b")]);
    await push.onStatus("w1:p2", "done");
    const sent = fake.received.length;
    push.resync([pane("w1:p1", "idle", "a"), pane("w1:p2", "idle", "b")], new Set(["w1:p1"]));
    await push.onStatus("w1:p1", "done");
    expect(fake.received.length).toBe(sent + 1);
    await push.onStatus("w1:p2", "working");
    await push.onStatus("w1:p2", "done");
    expect(fake.received.length).toBe(sent + 2);
  });
});

it("rekeys a finish already under way even when the destination reported work before the move", async () => {
  const asked = Promise.withResolvers<void>(), looked = Promise.withResolvers<void>();
  const push = makePush({ timing: ZERO_TIMING, lookupPane: async () => { asked.resolve(); await looked.promise; return { title: "claude" }; } });
  push.subscribe(fake.subscription);
  seed1(push);
  await push.onStatus("w1:p1", "done");
  await asked.promise;
  try { await push.onStatus("w2:p1", "working"); push.moved("w1:p1", "w2:p1", "done"); } finally { looked.resolve(); }
  await push.settled();
  expect(fake.received.map(({ payload }) => [payload.kind, payload.pane_id])).toEqual([["done", "w2:p1"]]);
});

describe("the shared pane mute (shared/preferences.ts muted_panes)", () => {
  function mutable(timing = ZERO_TIMING) {
    const list: string[] = [];
    const push = makePush({ timing, muted: (machineId, paneId) => paneAlertsMuted(list, machineId, paneId) });
    push.subscribe(fake.subscription, { input: true, done: "always" });
    return { push, list };
  }

  it("mute cancels delayed push", async () => {
    const { push, list } = mutable({ short: 10_000, long: 10_000, longTurn: 0 });
    seed1(push);
    await push.onStatus("w1:p1", "blocked");
    list.push(paneStorageId("local", "w1:p1"));
    push.mutesChanged();
    await push.settled();
    expect(fake.received).toHaveLength(0);
    list.length = 0;
    push.mutesChanged();
    await push.settled();
    expect(fake.received).toHaveLength(0);
    const prompt = makePush({ timing: ZERO_TIMING, muted: (machineId, paneId) => paneAlertsMuted(list, machineId, paneId) });
    seed1(prompt, "claude", "blocked");
    await send(prompt, "working", "blocked");
    await prompt.settled();
    expect(bodies()).toEqual(["waiting for your input"]);
  });

  it("a persisted mute and unmute while the title is looked up sends nothing", async () => {
    const store = new PreferenceStore(stateDir);
    const asked = Promise.withResolvers<void>(), released = Promise.withResolvers<{ title: string }>();
    const push = makePush({ timing: ZERO_TIMING, muted: (m, p) => paneAlertsMuted(store.get().muted_panes, m, p), lookupPane: () => { asked.resolve(); return released.promise; } });
    const stop = store.subscribe(() => push.mutesChanged());
    const put = (keys: string[]) => handlePreferencesRequest(new Request("http://test/api/preferences", { method: "PUT", body: JSON.stringify({ settings: {}, muted_panes: keys }) }), store);
    try {
      push.subscribe(fake.subscription, { input: true, done: "always" });
      seed1(push);
      await push.onStatus("w1:p1", "done");
      await asked.promise;
      expect((await put([paneStorageId("local", "w1:p1")])).status).toBe(200);
      expect((await put([])).status).toBe(200);
      expect(store.get().revision).toBe(2);
      released.resolve({ title: "claude" });
      await push.settled();
      expect(fake.received).toHaveLength(0);
    } finally { stop(); released.resolve({ title: "claude" }); }
  });

  it("holds back the phone app's native push as the browser's", async () => {
    const { push, list } = mutable();
    push.subscribe(relaySubscription(), { input: true, done: "always" });
    list.push(paneStorageId("local", "w1:p1"));
    push.seed([pane("w1:p1", "working", "mine"), pane("w1:p2", "working", "other")]);
    await push.onStatus("w1:p1", "blocked");
    await push.onEnded("w1:p1");
    await push.settled();
    expect(fake.received).toHaveLength(0);
    await push.onStatus("w1:p2", "blocked");
    await push.settled();
    expect(fake.received.map((r) => r.payload.title)).toEqual(["other", "other"]);
  });

  it("asks the list again right before a waiting alert goes out", async () => {
    const { push, list } = mutable({ short: 20, long: 20, longTurn: 0 });
    seed1(push);
    await push.onStatus("w1:p1", "blocked");
    list.push(paneStorageId("local", "w1:p1"));
    await push.settled();
    expect(fake.received).toHaveLength(0);
  });

  it("all four paths suppress only the keyed pane", async () => {
    const { push, list } = mutable();
    list.push(paneStorageId("local", "w1:p1"));
    push.seed([pane("w1:p1", "working", "mine"), pane("w1:p2", "working", "other")]);
    push.seed([pane("w1:p1", "working", "theirs")], "pc-2", "Laptop");
    await send(push, "blocked", "done");
    await push.onEnded("w1:p1");
    await push.settled();
    expect(fake.received).toHaveLength(0);
    await push.onStatus("w1:p1", "blocked", "pc-2");
    await push.settled();
    await push.onStatus("w1:p2", "blocked");
    await push.settled();
    await push.onEnded("w1:p1", "pc-2");
    await push.settled();
    expect(fake.received.map((r) => [r.payload.title, r.payload.body])).toEqual([
      ["Laptop · theirs", "waiting for your input"], ["other", "waiting for your input"], ["Laptop · theirs", "terminal ended"],
    ]);
    list.length = 0;
    await push.onStatus("w1:p1", "done");
    await push.settled();
    expect(fake.received).toHaveLength(3);
    await send(push, "working", "blocked");
    await push.settled();
    expect(fake.received.at(-1)?.payload.title).toBe("mine");
  });
});

describe("answer buttons on a question's alert (#2916)", () => {
  const NONE = { prompt_id: undefined, actions: undefined };
  const prompt = (overrides: Partial<InteractivePrompt> = {}): InteractivePrompt => ({
    id: "prompt-1", agent: "omp", kind: "approval", title: "Allow dangerous command?", question: "Allow dangerous command?", body: null,
    options: [{ label: "Allow once", description: null }, { label: "Deny", description: null }],
    multi_select: false, custom_option_index: null, ...overrides,
  });
  const drawn = (shown: InteractivePrompt, between: string[] = []) => [
    "─".repeat(40), ...(shown.title === shown.question ? [] : [` ${shown.title}`]), ...(shown.body ?? "").split("\n").filter(Boolean).map((l) => `   ${l}`),
    ...between, ` ${shown.question}`, ...shown.options.map((o, i) => ` ${i === 0 ? "❯" : " "} ${i + 1}. ${o.label}`), "", " Esc to cancel",
  ].join("\n");
  const onScreen = (shown: InteractivePrompt) => ({ prompt: shown, screen: drawn(shown) });
  const alertFor = async (shown: InteractivePrompt | null, options: Partial<Parameters<typeof createPushService>[0]> = {}) => {
    fake.received.length = 0;
    const push = subscribed({ lookupPrompt: async () => shown && onScreen(shown), ...options });
    seed1(push, "omp");
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received).toHaveLength(1);
    const { prompt_id, actions } = fake.received[0]!.payload;
    return { prompt_id, actions };
  };

  it("carries the prompt's identity and its two short options", async () => {
    expect(await alertFor(prompt())).toEqual({ prompt_id: "prompt-1", actions: [{ option_index: 0, label: "Allow once" }, { option_index: 1, label: "Deny" }] });
    expect(await alertFor(prompt({ kind: "question", options: [{ label: "Yes", description: null }, { label: "No", description: null }] })))
      .toEqual({ prompt_id: "prompt-1", actions: [{ option_index: 0, label: "Yes" }, { option_index: 1, label: "No" }] });
  });

  it.each([
    { name: "says what the buttons answer: the prompt's title, question and the first lines it shows", body: "rm -rf build\nDelete the build directory" },
    { name: "keeps every line of what is approved, a repeated one too", body: "cd ..\ncd ..\nrm -rf project" },
  ])("$name", async ({ body }) => {
    fake.received.length = 0;
    const push = subscribed({ lookupPrompt: async () => onScreen(prompt({ title: "Bash command", question: "Do you want to proceed?", body })) });
    seed1(push);
    await push.onStatus("w1:p1", "blocked");
    expect(fake.received[0]!.payload.body).toBe(`Bash command\nDo you want to proceed?\n${body}`);
  });

  it("drops an alert whose pane moved on while its prompt was read, so it never replaces the newer one", async () => {
    fake.received.length = 0;
    const slow = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    let read = 0;
    const push = makePush({ timing: ZERO_TIMING, lookupPrompt: async () => { const id = `prompt-${++read}`; if (read === 1) { started.resolve(); await slow.promise; } return onScreen(prompt({ id })); } });
    push.subscribe(fake.subscription);
    seed1(push, "omp");
    await push.onStatus("w1:p1", "blocked");
    await started.promise;
    await send(push, "working", "blocked");
    await fake.waitFor((r) => r.payload.prompt_id === "prompt-2", "the second asking's alert", 5_000);
    slow.resolve();
    await push.settled();
    expect(fake.received.map((r) => r.payload.prompt_id)).toEqual(["prompt-2"]);
  });

  it("never lets a question's slow read send it after the finish that followed", async () => {
    fake.received.length = 0;
    const slow = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const push = makePush({ timing: ZERO_TIMING, lookupPrompt: async () => { started.resolve(); await slow.promise; return onScreen(prompt()); } });
    push.subscribe(fake.subscription, { input: true, done: "always" });
    seed1(push, "omp");
    await push.onStatus("w1:p1", "blocked");
    await started.promise;
    await push.onStatus("w1:p1", "done");
    await fake.waitFor((r) => r.payload.body === "work finished", "the finish", 5_000);
    slow.resolve();
    await push.settled();
    expect(bodies()).toEqual(["work finished"]);
  });

  it("offers buttons only for what the screen shows whole, verbatim, whichever reader read it", async () => {
    const shown = prompt({ title: "Bash command", question: "Do you want to proceed?", body: "echo safe" });
    const read = (screen: string | undefined) => alertFor(null, { lookupPrompt: async () => ({ prompt: shown, ...(screen === undefined ? {} : { screen }) }) });
    expect((await read(drawn(shown))).actions).toHaveLength(2);
    for (const screen of [
      drawn(shown, ["   Tip:; rm -rf production"]),
      drawn(shown).replace(" Bash command", " Bash command\n   rm -rf production"),
      drawn(shown, [" This command requires approval"]),
      drawn(shown).split("\n").slice(2).join("\n"),
      drawn(shown).replace("2. Deny", "2. Maybe\n    3. Deny"),
      undefined,
    ]) expect(await read(screen)).toEqual(NONE);
  });

  it("gives no buttons for the screens Claude's reader takes only part of (#2916 review)", async () => {
    const real = (screen: string) => alertFor(null, { lookupPrompt: async () => ({ prompt: parseInteractivePrompt("claude", screen)!, screen }) });
    const whole = ["─".repeat(40), " Bash command", "", "   echo safe", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"];
    expect((await real(whole.join("\n"))).actions).toHaveLength(2);
    for (const lines of [
      [...whole.slice(0, 4), "   Tip:; rm -rf production", ...whole.slice(4)],
      [" Bash command", "", "   rm -rf production", "", "   echo one", "", "   echo two", "", "   echo three", "", "   echo four", "", " This command requires approval", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"],
      ["   │ rm -rf production", "   │ echo tail", "   ╌╌╌╌╌╌╌╌╌╌╌╌", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"],
    ]) expect(await real(lines.join("\n"))).toEqual(NONE);
  });

  it("keeps today's alert for a prompt the buttons cannot answer whole", async () => {
    const three = [{ label: "Yes", description: null }, { label: "Yes, don't ask again", description: null }, { label: "No", description: null }];
    for (const shown of [
      null, prompt({ options: three }),
      prompt({ options: [{ label: "Yes, and allow every edit in this folder for the session", description: null }, { label: "No", description: null }] }),
      prompt({ multi_select: true }), prompt({ custom_option_index: 1 }), prompt({ kind: "plan" }),
      prompt({ body: `npm run build && ${"x".repeat(300)}; rm -rf production` }),
      prompt({ body: "one\ntwo\nthree\nfour\nrm -rf production" }),
      prompt({ options: [{ label: "Yes", description: "and remember it for this folder" }, { label: "No", description: null }] }),
      prompt({ kind: "menu" }),
      prompt({ steps: [{ label: "One", answered: false, current: true }, { label: "Two", answered: false, current: false }] }),
      prompt({ queued: "collapsed" }),
    ]) expect(await alertFor(shown)).toEqual(NONE);
  });

  it("gives no buttons to a device that may only watch, nor when the prompt cannot be read", async () => {
    expect(await alertFor(prompt(), { canAnswer: () => false })).toEqual(NONE);
    expect(await alertFor(prompt(), { lookupPrompt: async () => { throw new Error("herdr busy"); } })).toEqual(NONE);
  });

  it("asks for the prompt only for this PC's panes", async () => {
    fake.received.length = 0;
    let asked = 0;
    const push = subscribed({ lookupPrompt: async () => { asked += 1; return onScreen(prompt()); } });
    push.seed([pane("w1:p1", "working", "omp")], "pc-2", "Laptop");
    await push.onStatus("w1:p1", "blocked", "pc-2");
    expect(asked).toBe(0);
    expect(fake.received[0]!.payload.actions).toBeUndefined();
  });
});

describe("a card's wait told to web push (server/card-waits.ts)", () => {
  const SHORT = 40;
  it("alerts once, after its short wait, for a wait first heard as blocked once the agent's own status was assumed", async () => {
    await withHeldTimers([SHORT], async (timers) => {
      const push = makePush({ timing: { short: SHORT, long: SHORT, longTurn: 1_000 } });
      push.subscribe(fake.subscription, { input: true, done: "always" });
      push.assume("t1", "unknown");
      await push.onStatus("t1", "blocked");
      expect(timers.pending()).toBe(1);
      timers.fire();
      await push.settled();
      expect(fake.received).toHaveLength(1);
      await push.onStatus("t1", "blocked");
      expect(timers.pending()).toBe(0);
    });
  });
});
