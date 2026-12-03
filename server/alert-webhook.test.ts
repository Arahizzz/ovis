import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { AgentStatus, HerdrPane } from "../shared/protocol.ts";
import { createAlertWebhook, handleAlertWebhookRequest, type AlertWebhook } from "./alert-webhook.ts";
import { createPushService } from "./push.ts";
import { tempTracker } from "./server-test-helpers.ts";

interface Received { path: string; headers: Headers; body: string }

function startDestination() {
  const received: Received[] = [];
  const waiters: Array<() => void> = [];
  let gate: Promise<void> | null = null, statuses: number[] = [], status = 200;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      received.push({ path: new URL(request.url).pathname, headers: request.headers, body: await request.text() });
      for (const wake of waiters.splice(0)) wake();
      if (gate) await gate;
      return new Response("ok", { status: statuses.shift() ?? status });
    },
  });
  return {
    url: (path = "/hook") => `http://127.0.0.1:${server.port}${path}`,
    received,
    bodies: () => received.map((p) => JSON.parse(p.body)),
    posts(count: number): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fewer than ${count} posts`)), 5_000);
        const check = () => { if (received.length >= count) { clearTimeout(timer); resolve(); } else waiters.push(check); };
        check();
      });
    },
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = () => { gate = null; resolve(); }; });
      return release;
    },
    answer(next: number | number[]) { if (Array.isArray(next)) statuses = [...next]; else status = next; },
    stop: () => server.stop(true),
  };
}

const dirs = tempTracker();
let stateDir: string;
let destination: ReturnType<typeof startDestination>;

beforeEach(() => { stateDir = dirs.make("ovis-webhook-"); destination = startDestination(); });
afterEach(() => { destination.stop(); dirs.cleanup(); });

const webhook = (retryDelays: number[] = [1, 1, 1]): AlertWebhook =>
  createAlertWebhook({ stateDir, retryDelays, telegramApi: destination.url(""), loopbackHttp: true });

const alert = { kind: "input" as const, title: "codex", body: "waiting for your input", pc: "Work PC", pane_id: "w1:p1", workspace_id: "w1" };
const TG_TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const MSG = "Work PC · codex: waiting for your input";

async function sendAs(hook: AlertWebhook, cfg: Parameters<AlertWebhook["save"]>[0], base: string | undefined, payload: Parameters<AlertWebhook["send"]>[0] = alert) {
  const view = hook.save(cfg, base);
  hook.send(payload);
  await hook.settled();
  return view;
}

describe("alert webhook presets", () => {
  it("posts each preset's format with and without pane links (#3854)", async () => {
    const hook = webhook(), base = "https://pc.tail.ts.net:7421";
    const link = `${base}/?pane=w1%3Ap1&view=chat`;
    for (const [cfg, payload] of [
      [{ preset: "slack", url: destination.url("/slack") }, alert],
      [{ preset: "discord", url: destination.url("/discord") }, alert],
      [{ preset: "ntfy", url: destination.url("/topic") }, alert],
      [{ preset: "telegram", token: TG_TOKEN, chat_id: "-1001" }, { ...alert, machine_id: "pc-b" }],
      [{ preset: "json", url: destination.url("/json") }, alert],
    ] as const) await sendAs(hook, cfg, base, payload);

    const [slack, discord, ntfy, telegram, json] = destination.received;
    expect(JSON.parse(slack!.body)).toEqual({ text: `${MSG}\n<${link}|Open in Ovis>` });
    expect(JSON.parse(discord!.body)).toEqual({ content: `${MSG}\n${link}`, allowed_mentions: { parse: [] } });
    expect([ntfy!.body, ntfy!.headers.get("click"), ntfy!.headers.get("priority")]).toEqual([MSG, link, "high"]);
    expect(telegram!.path).toBe(`/bot${TG_TOKEN}/sendMessage`);
    expect(JSON.parse(telegram!.body)).toEqual({ chat_id: "-1001", text: `${MSG}\n${base}/?machine=pc-b&pane=w1%3Ap1&view=chat`, disable_web_page_preview: true });
    expect(JSON.parse(json!.body)).toEqual({ type: "alert", kind: "input", text: MSG, title: "codex", body: "waiting for your input", pc: "Work PC", pane_id: "w1:p1", workspace_id: "w1", url: link });

    destination.received.length = 0;
    expect((await sendAs(hook, { preset: "telegram", token: TG_TOKEN, chat_id: "-1001", link: false }, base)).link).toBe(false);
    for (const cfg of [
      { preset: "telegram", alerts: { input: true, done: "always" } },
      { preset: "ntfy", url: destination.url("/topic"), link: false },
      { preset: "json", url: destination.url("/json"), link: false },
      { preset: "slack", url: destination.url("/slack"), link: false },
      { preset: "discord", url: destination.url("/discord"), link: false },
    ] as const) await sendAs(hook, cfg, base);

    const [tg2, again, ntfy2, json2, slack2, discord2] = destination.received;
    expect(JSON.parse(tg2!.body)).toEqual({ chat_id: "-1001", text: MSG, disable_web_page_preview: true });
    expect(JSON.parse(again!.body).text).toBe(MSG);
    expect(ntfy2!.headers.get("click")).toBeNull();
    expect(JSON.parse(json2!.body).url).toBeUndefined();
    expect(JSON.parse(slack2!.body).text).toBe(MSG);
    expect(JSON.parse(discord2!.body).content).toBe(MSG);
    expect(webhook().view().link).toBe(false);
    expect(hook.save({ preset: "discord", link: true }, base).link).toBe(true);
  });

  it("masks secrets on disk, preserves reachable link base, and validates destinations", async () => {
    const hook = webhook();
    const view = hook.save({ preset: "discord", url: "https://discord.com/api/webhooks/1/SECRETabcd" }, undefined);
    expect(view.target).toBe("discord.com/…");
    expect(hook.save({ preset: "ntfy", url: "https://ntfy.sh/abcd" }, undefined).target).toBe("ntfy.sh/…");
    expect(hook.save({ preset: "telegram", token: TG_TOKEN, chat_id: "1" }, undefined).target).toBe("…");
    hook.save({ preset: "discord", url: "https://discord.com/api/webhooks/1/SECRETabcd" }, undefined);
    expect(JSON.stringify(view)).not.toContain("SECRET");
    if (process.platform !== "win32") expect(statSync(join(stateDir, "alert-webhook.json")).mode & 0o777).toBe(0o600);
    hook.save({ preset: "discord", alerts: { input: false, done: "always" } }, undefined);
    expect(JSON.parse(readFileSync(join(stateDir, "alert-webhook.json"), "utf8")).secret).toBe("https://discord.com/api/webhooks/1/SECRETabcd");
    expect(webhook().view()).toMatchObject({ configured: true, preset: "discord", alerts: { input: false, done: "always" } });

    // Relay/loopback saves keep prior reachable link base
    hook.save({ preset: "json", url: destination.url() }, "https://pc.example:7421");
    await sendAs(hook, { preset: "json", alerts: { input: true, done: "always" } }, "https://relay.ovis.invalid");
    expect(destination.bodies()[0].url).toBe("https://pc.example:7421/?pane=w1%3Ap1&view=chat");

    const freshDir = dirs.make("ovis-webhook-base-");
    const hook2 = createAlertWebhook({ stateDir: freshDir, retryDelays: [1], telegramApi: destination.url(""), loopbackHttp: true });
    expect(hook2.save({ preset: "json", url: destination.url() }, "https://relay.ovis.invalid").reachable_link).toBe(false);
    expect(hook2.save({ preset: "json" }, "http://127.0.0.1:7317").reachable_link).toBe(false);
    expect(hook2.save({ preset: "json" }, "https://pc.tailnet.example").reachable_link).toBe(true);
    for (const [cfg, base] of [
      [{ preset: "json", alerts: { input: true, done: "always" } }, "http://127.0.0.1:7317"],
      [{ preset: "json" }, "http://[::ffff:127.0.0.1]:7317"],
      [{ preset: "json" }, "http://0.0.0.0:7317"],
      [{ preset: "json" }, "http://[::]:7317"],
    ] as const) expect(hook2.save(cfg, base).reachable_link).toBe(true);
    destination.received.length = 0;
    hook2.send(alert);
    await hook2.settled();
    expect(destination.bodies()[0].url).toBe("https://pc.tailnet.example/?pane=w1%3Ap1&view=chat");
    expect(createAlertWebhook({ stateDir: freshDir, retryDelays: [1], telegramApi: destination.url(""), loopbackHttp: true }).view().reachable_link).toBe(true);

    // Destination validation
    const hook3 = createAlertWebhook({ stateDir: dirs.make("ovis-webhook-val-"), retryDelays: [1], telegramApi: destination.url(""), loopbackHttp: true });
    for (const [cfg, err] of [
      [{ preset: "slack", url: "http://hooks.slack.com/services/x" }, "https://"],
      [{ preset: "json", url: "ftp://example.com/x" }, undefined],
      [{ preset: "json", url: "https://user:pw@example.com/x" }, "password"],
      [{ preset: "telegram", token: "nope", chat_id: "1" }, "bot token"],
      [{ preset: "telegram", token: TG_TOKEN, chat_id: "x y" }, "chat id"],
    ] as const) expect(() => hook3.save(cfg, undefined)).toThrow(err);
    expect(hook3.view().configured).toBe(false);
  });
});

describe("alert webhook delivery, ownership, staleness and HTTP API", () => {
  it("retries 503 replacing queued alerts, skips retry on 404, and clears error on test success", async () => {
    destination.answer(503);
    const hook = webhook();
    hook.save({ preset: "json", url: destination.url() }, undefined);
    for (const title of ["first", "second", "third"]) hook.send({ ...alert, title });
    await hook.settled();
    expect(destination.bodies().map((p) => p.title)).toEqual(["first", "third", "third", "third", "third"]);
    expect(hook.view()).toMatchObject({ last_error: "HTTP 503", last_success_at: null });

    destination.received.length = 0;
    destination.answer([404, 200]);
    hook.send(alert);
    await hook.settled();
    expect([destination.received.length, hook.view().last_error]).toEqual([1, "HTTP 404"]);
    expect(await hook.test()).toEqual({ ok: true });
    expect(hook.view()).toMatchObject({ last_error: null });
    expect(destination.bodies()[1]).toEqual({ type: "test", text: "Ovis: alerts reach this destination" });
  });

  it("posts nothing once whoever set it lost access", async () => {
    const allowed = new Set<string | null>([null, "dev-a"]);
    let gated = false;
    const canDeliver = (owner: string | null | undefined) => owner === undefined ? !gated : allowed.has(owner);
    const hook = createAlertWebhook({ stateDir, loopbackHttp: true, retryDelays: [1], canDeliver });
    hook.save({ preset: "json", url: destination.url() }, undefined, "dev-a");
    hook.send(alert);
    await hook.settled();
    allowed.delete("dev-a");
    hook.send(alert);
    await hook.settled();
    expect(destination.received).toHaveLength(1);
    hook.save({ preset: "json", url: destination.url() }, undefined, undefined);
    gated = true;
    const restarted = createAlertWebhook({ stateDir, loopbackHttp: true, canDeliver });
    restarted.send(alert);
    await restarted.settled();
    expect(destination.received).toHaveLength(1);
  });

  it("skips stale retries, drops backoff on destination change, and bounds concurrent/removed tests", async () => {
    destination.answer([503, 200]);
    const hook = webhook();
    hook.save({ preset: "json", url: destination.url() }, undefined);
    let news = true;
    hook.send({ ...alert, current: () => news });
    news = false;
    await hook.settled();
    expect(destination.received).toHaveLength(1);

    // New destination sends immediately without old backoff
    destination.received.length = 0;
    destination.answer(503);
    const slow = webhook([60_000]);
    slow.save({ preset: "json", url: destination.url("/old") }, undefined);
    slow.send(alert);
    await destination.posts(1);
    destination.answer(200);
    await sendAs(slow, { preset: "json", url: destination.url("/new") }, undefined);
    expect(destination.received.map((p) => p.path)).toEqual(["/old", "/new"]);

    // Tests new destination, coalesces concurrent tests, ignores error after remove
    destination.received.length = 0;
    const h2 = webhook();
    h2.save({ preset: "json", url: destination.url("/a") }, undefined);
    const first = h2.test();
    h2.save({ preset: "json", url: destination.url("/b") }, undefined);
    await Promise.all([first, h2.test()]);
    expect(destination.received.map((p) => p.path).sort()).toEqual(["/a", "/b"]);

    destination.received.length = 0;
    await Promise.all(Array.from({ length: 5 }, () => h2.test()));
    expect(destination.received).toHaveLength(1);
    destination.answer(500);
    const pending = h2.test();
    h2.remove();
    await pending;
    expect(h2.view().last_error).toBeNull();
  });

  it("/api/alerts/webhook saves, tests and removes a destination without leaking the secret", async () => {
    const hook = webhook();
    const call = (method: string, path = "/api/alerts/webhook", body?: unknown) => handleAlertWebhookRequest(new Request(`http://127.0.0.1${path}`, {
      method, headers: { origin: "https://pc.example:7421", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), path, hook);
    const saved = (await call("PUT", undefined, { preset: "json", url: destination.url("/secret-path") }))!;
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain("secret-path");
    expect((await call("POST", "/api/alerts/webhook/test"))!.status).toBe(204);
    expect(await (await call("PUT", undefined, { preset: "json", link: false }))!.json()).toMatchObject({ link: false });
    expect(await (await call("GET"))!.json()).toMatchObject({ link: false });
    expect((await call("PUT", undefined, { preset: "slack", url: "nope" }))!.status).toBe(400);
    expect((await call("DELETE"))!.status).toBe(204);
    expect((await call("POST", "/api/alerts/webhook/test"))!.status).toBe(404);
    expect(await (await call("GET"))!.json()).toMatchObject({ configured: false });
  });
});

let mutedNow = false;

describe("web push alerts reach the webhook", () => {
  const pane = (paneId: string, status: AgentStatus): HerdrPane =>
    ({ pane_id: paneId, agent_status: status, terminal_title: "codex", focused: false, revision: 0, tab_id: "t1", terminal_id: "term_1", workspace_id: "w1" });
  const makePush = (hook: AlertWebhook, opts: Partial<Parameters<typeof createPushService>[0]> = {}) =>
    createPushService({ stateDir, timing: { short: 0, long: 0, longTurn: 0 }, webhook: hook, ...opts });

  it("delivers chosen alerts, defers while in use, and reports terminals-lost without a pane", async () => {
    const hook = webhook();
    hook.save({ preset: "json", url: destination.url() }, "https://pc.example");
    let inUse = false;
    const push = makePush(hook, { localName: "Work PC", inUse: () => inUse });
    push.seed([pane("w1:p1", "working")]);
    const step = async (run: () => Promise<void>) => { await run(); await push.settled(); await hook.settled(); };

    for (const run of [() => push.onStatus("w1:p1", "blocked"), () => push.onStatus("w1:p1", "working"), () => push.onStatus("w1:p1", "done"), () => push.onEnded("w1:p1")]) await step(run);
    expect(destination.bodies().map((p) => p.kind)).toEqual(["input", "done", "ended"]);
    expect(destination.bodies()[0]).toMatchObject({ text: MSG, url: "https://pc.example/?pane=w1%3Ap1&view=chat" });

    hook.save({ preset: "json", alerts: { input: true, done: "off" } }, undefined);
    await step(() => push.onStatus("w1:p1", "working"));
    await step(() => push.onStatus("w1:p1", "done"));
    expect(destination.received).toHaveLength(3);

    inUse = true;
    jest.useFakeTimers();
    try {
      await push.onStatus("w1:p1", "blocked");
      jest.advanceTimersByTime(5 * 60_000 - 1);
      await hook.settled();
      expect(destination.received).toHaveLength(3);
      jest.advanceTimersByTime(1);
    } finally { jest.useRealTimers(); }
    await push.settled();
    await hook.settled();
    expect(destination.bodies().map((p) => p.kind)).toEqual(["input", "done", "ended", "input"]);

    destination.received.length = 0;
    const hook2 = createAlertWebhook({ stateDir: dirs.make("ovis-webhook-lost-"), retryDelays: [1], telegramApi: destination.url(""), loopbackHttp: true });
    hook2.save({ preset: "json", url: destination.url() }, "https://pc.example");
    await makePush(hook2, { localName: "Work PC" }).onTerminalsLost();
    await hook2.settled();
    expect(destination.bodies()[0]).toEqual({ type: "alert", kind: "ended", text: "Work PC: all terminals stopped, likely out of memory", title: "Work PC", body: "all terminals stopped, likely out of memory", url: "https://pc.example/" });
  });

  it("drops queued/deferred questions on move+resume, keeps queued exit after gone, and ignores later destination changes", async () => {
    const hook = webhook();
    hook.save({ preset: "json", url: destination.url() }, undefined);
    const push = makePush(hook);
    push.seed([pane("w1:p1", "working"), pane("w1:p2", "working")]);
    let release = destination.hold();
    try {
      await push.onStatus("w1:p2", "blocked");
      await destination.posts(1);
      await push.onStatus("w1:p1", "blocked");
      await push.settled();
      push.moved("w1:p1", "w2:p1", "working");
    } finally { release(); }
    await hook.settled();
    expect(destination.received).toHaveLength(1);

    // Exit waiting behind another post still delivers once gone
    destination.received.length = 0;
    const push1b = makePush(hook);
    push1b.seed([pane("w1:p1", "working"), pane("w1:p2", "working")]);
    release = destination.hold();
    await push1b.onStatus("w1:p2", "blocked");
    await push1b.settled();
    await destination.posts(1);
    await push1b.onEnded("w1:p1");
    push1b.gone([pane("w1:p2", "blocked")], new Set());
    release();
    await hook.settled();
    expect(destination.bodies().map((p) => p.kind)).toEqual(["input", "ended"]);

    // Deferred webhook queued with old link is dropped when question moves and is answered
    destination.received.length = 0;
    let inUse = false;
    const push2 = createPushService({ stateDir, timing: { short: 0 }, inUse: () => inUse, webhook: hook });
    push2.seed([pane("w1:p1", "working"), pane("w1:p2", "working")]);
    release = destination.hold();
    try {
      await push2.onStatus("w1:p2", "blocked");
      await destination.posts(1);
      inUse = true;
      jest.useFakeTimers();
      try { await push2.onStatus("w1:p1", "blocked"); jest.advanceTimersByTime(5 * 60_000); }
      finally { jest.useRealTimers(); }
      await push2.settled();
      push2.moved("w1:p1", "w2:p1", "blocked");
      await push2.onStatus("w2:p1", "working");
    } finally { release(); }
    await hook.settled();
    expect(destination.bodies().map((p) => p.pane_id)).toEqual(["w1:p2"]);

    // Does not tell a destination set after the alert arose
    destination.received.length = 0;
    hook.save({ preset: "json", url: destination.url("/a") }, undefined);
    const push3 = makePush(hook);
    push3.seed([pane("w1:p1", "working")]);
    await push3.onStatus("w1:p1", "blocked");
    hook.save({ preset: "json", url: destination.url("/b") }, undefined);
    await push3.settled();
    await hook.settled();
    expect(destination.received).toHaveLength(0);
    await push3.onStatus("w1:p1", "working");
    await push3.onStatus("w1:p1", "blocked");
    await push3.settled();
    await hook.settled();
    expect(destination.received.map((p) => p.path)).toEqual(["/b"]);
  });

  it.each([
    ["the terminal ended", true, async (push: ReturnType<typeof createPushService>) => { await push.onEnded("w1:p1"); }],
    ["it went working and blocked again", true, async (push: ReturnType<typeof createPushService>, holdNext: () => Promise<void>) => {
      const held = holdNext();
      await push.onStatus("w1:p1", "working");
      await push.onStatus("w1:p1", "blocked");
      await held;
    }],
    ["it was muted and unmuted", true, async (push: ReturnType<typeof createPushService>) => { mutedNow = true; push.mutesChanged(); mutedNow = false; push.mutesChanged(); }],
    ["the pane went back to working", false, async (push: ReturnType<typeof createPushService>) => { await push.onStatus("w1:p1", "working"); }],
  ])("drops a retry once %s", async (_name, holdPost, change) => {
    destination.answer([503, 200]);
    const sent = Promise.withResolvers<void>(), windowChecked = Promise.withResolvers<void>();
    let inUse = false;
    const hook = createAlertWebhook({ stateDir, loopbackHttp: true, retryDelays: [1] });
    hook.save({ preset: "json", url: destination.url(), alerts: { input: true, done: "off" } }, undefined);
    const push = makePush(hook, {
      inUse: () => { if (inUse) windowChecked.resolve(); return inUse; },
      muted: () => mutedNow,
      webhook: { prefs: hook.prefs, wants: hook.wants, generation: hook.generation, send: (s) => { hook.send(s); sent.resolve(); } },
    });
    push.seed([pane("w1:p1", "working")]);
    const answer = holdPost ? destination.hold() : undefined;
    await push.onStatus("w1:p1", "blocked");
    await sent.promise;
    if (holdPost) await destination.posts(1);
    await change(push, () => { inUse = true; return windowChecked.promise; });
    inUse = false;
    answer?.();
    await hook.settled();
    push.closed("w1:p1");
    await push.settled();
    expect(destination.received).toHaveLength(1);
  });
});
