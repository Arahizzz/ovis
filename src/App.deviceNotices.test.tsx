import { afterEach, expect, it, jest, spyOn } from "bun:test";
import { act } from "react";
import { DeviceJournal, JOURNAL_MAX, OPEN_NOTICES_MAX } from "../server/account/device-journal.ts";
import type { DeviceRole } from "../shared/access.ts";
import { parseNoticeAnswer, type DeviceNotice } from "../shared/account-devices-api.ts";
import { parseSafetyRecord, verifySafetyRecord, type BlockRecord } from "../shared/account-records.ts";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import type { OwnJoinRequest, PendingKey } from "../shared/machines.ts";
import { App } from "./App.tsx";
import { ShellDeviceSigninNotice } from "./components/DeviceSigninNotice.tsx";
import { AccountService, indexedAccountService } from "./lib/account/service.ts";
import { signInKey } from "./lib/account/signInKey.ts";
import { ACCOUNT_SESSION_EVENT, indexedAccountStore, memoryAccountStore, newKey } from "./lib/account/store.ts";
import { DEVICE_NOTICE_FEATURE, DeviceNoticeWire, deviceNotice, NOTICE_SNAPSHOT } from "./lib/deviceNoticeWire.fixture.ts";
import { GhosttyTerminal } from "./lib/ghostty/terminal.ts";
import { translate } from "./lib/i18n.ts";
import { MachineSessionRegistry } from "./lib/machineSession.ts";
import { openPage, type Page } from "./lib/page.fixture.ts";
import { SettingsProvider } from "./lib/settings.ts";
import { stubProperties, withGlobals, withTempDir } from "./lib/test-helpers.ts";
import { storeSelection } from "./lib/useSplitView.ts";
import { backoffDelay } from "./lib/ws.ts";

let closeFixture: (() => Promise<void>) | undefined;
afterEach(async () => {
  jest.useRealTimers();
  await closeFixture?.();
  closeFixture = undefined;
});

const buttonsNamed = (root: Element, label: string) =>
  [...root.querySelectorAll("button")].filter((button) => button.textContent === label);
const findButton = (root: Element, label: string): HTMLButtonElement => {
  const button = buttonsNamed(root, label)[0];
  if (!button) throw new TypeError(`Missing ${label}`);
  return button;
};
const noticeAnswers = (wire: DeviceNoticeWire) =>
  wire.sent.filter((frame) => frame.type === "notice-answer").map(parseNoticeAnswer);
const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });

async function withDeviceNotices(
  options: {
    readonly signInFeed?: boolean | ((key: string) => Response | Promise<Response>);
    readonly blockOffline?: () => boolean;
    readonly no?: number | null;
    readonly laptopId?: string;
    readonly remoteNotice?: boolean;
    readonly deskFeatures?: Parameters<DeviceNoticeWire["snapshot"]>[0];
    readonly admission?: Partial<DeviceNotice>;
    readonly decline?: () => Promise<Response>;
    readonly role?: () => DeviceRole;
    readonly ownJoins?: () => Response | Promise<Response>;
  },
  check: (fixture: {
    readonly page: Page;
    readonly laptop: DeviceNoticeWire;
    readonly desk: DeviceNoticeWire;
    readonly admission: DeviceNotice;
    readonly registeredKey: string;
    readonly blockPosted: Promise<void>;
    readonly delivered: readonly BlockRecord[];
    readonly servicePosts: readonly { readonly body: unknown; readonly status: number }[];
  }) => void | Promise<void>,
) {
  const keys = memoryAccountStore();
  const service = new FakeAccountService();
  service.opensAll = true;
  const accountId = "acct";
  const target = await newKey();
  const key = options.no === undefined ? undefined : await newKey();
  await keys.set("session", {
    account: accountId, sign_in_id: "test", provider: "github", service: "https://account.example",
    access_token: service.issueToken(accountId), refresh_token: "test", expires_at: Number.MAX_SAFE_INTEGER,
  });
  if (key !== undefined && options.no !== undefined) await keys.set("signin_key", { account: accountId, sign_in_id: "test", key, no: options.no });
  for (const no of [1, 2, 3, 4]) {
    service.registerDevice(accountId, no === 4 ? target.public_spki : no === options.no && key !== undefined ? key.public_spki : String(no).repeat(43), `Device ${no}`);
  }
  const location = new URL("http://localhost:4880/");
  const page = openPage(location.href);
  const matchMedia = () => Object.assign(new EventTarget(), { matches: false });
  const wires = new Map<string, DeviceNoticeWire>();
  const delivered: BlockRecord[] = [];
  const blockPosted = Promise.withResolvers<void>();
  const servicePosts: { readonly body: unknown; readonly status: number }[] = [];
  class Wire extends DeviceNoticeWire {
    constructor(url: string) { super(url); wires.set(new URL(url, location).searchParams.get("machine_id") ?? "local", this); }
    override send(message: string) {
      super.send(message);
      const frame: unknown = JSON.parse(message);
      if (typeof frame !== "object" || frame === null || !("type" in frame) || frame.type !== "notice-answer") return;
      const answer = parseNoticeAnswer(frame);
      if (answer.answer !== "not_me") return;
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
        type: "notice-answer-result", id: answer.id, receipts: answer.blocks.map(({ id }) => ({ outcome: "applied", id, n: 1 })),
      }) }));
    }
  }
  stubProperties(page.window, { matchMedia });
  page.window.happyDOM.setViewport({ width: 1440, height: 900 });
  stubProperties(page.window.document, { visibilityState: "visible", hasFocus: () => true });
  stubProperties(page.window.navigator, { languages: ["en-US"], userAgent: "Test", platform: "Linux", onLine: true });
  page.mirrorGlobals(["localStorage", "sessionStorage", "location", "history", "HTMLElement"]);
  page.stubGlobals({
    matchMedia,
    requestAnimationFrame: page.window.requestAnimationFrame.bind(page.window),
    cancelAnimationFrame: page.window.cancelAnimationFrame.bind(page.window),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    __HERDR_TEST_HOOKS__: false,
    WebSocket: Wire,
    EventSource: class extends EventTarget { close() {} },
    fetch: async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input, location);
      const { pathname } = url;
      if (url.origin === "https://account.example" && pathname === "/v1/admissions") {
        if (typeof options.signInFeed === "function") return options.signInFeed(target.public_spki);
        if (!options.signInFeed) return Response.json({ admissions: [] });
        return Response.json({ admissions: [], device_signins: [{ no: 4, key: target.public_spki, label: "New Mac", os: "macos", country: "KR", city: "Seoul", at: new Date().toISOString(), provider: "github" }] });
      }
      if (url.origin === "https://account.example" && pathname === "/v1/safety-records" && typeof init?.body === "string") {
        const response = options.blockOffline?.() ? new Response(null, { status: 503 }) : await service.fetch(url, init);
        servicePosts.push({ body: JSON.parse(init.body), status: response.status });
        blockPosted.resolve();
        return response;
      }
      if (url.origin === "https://account.example" && pathname === "/v1/signout") return service.fetch(url, init);
      if (pathname === "/api/devices/pending/decline" && options.decline !== undefined) return options.decline();
      if (pathname === "/api/relay/joins" && options.ownJoins !== undefined) return options.ownJoins();
      if (pathname === "/api/health") return Response.json({
        auth: { required: false, authenticated: true, role: options.role?.() ?? "drive", ...(options.ownJoins === undefined ? {} : { via: "local" }) },
        web_ui: { boot_id: null, revision: null, server_id: options.laptopId },
      });
      if (pathname === "/api/machines") return Response.json({ machines: [
        { id: "local", name: "Laptop", kind: "local", enabled: true, state: "connected", error: null, snapshot: NOTICE_SNAPSHOT },
        { id: "desk", server_id: "b".repeat(32), name: "Desk", kind: "address", enabled: true, state: "connected", error: null, snapshot: NOTICE_SNAPSHOT },
      ] });
      if ((pathname === "/api/machines/desk/account/records" || pathname === "/api/account/records") && init?.method === "POST" && typeof init.body === "string") {
        const body: unknown = JSON.parse(init.body);
        if (typeof body !== "object" || body === null || !("records" in body) || !Array.isArray(body.records)) return new Response(null, { status: 400 });
        const receipts = [];
        for (const item of body.records) {
          const record = parseSafetyRecord(item);
          if (record.kind !== "block") return new Response(null, { status: 400 });
          delivered.push(record);
          receipts.push({ outcome: "applied", id: record.id, n: 2 });
        }
        return Response.json({ receipts });
      }
      return new Response(null, { status: 404 });
    },
  });
  // The notice fixture has no panes; do not start the placeholder terminal's WASM engine.
  const spies = [
    spyOn(GhosttyTerminal.prototype, "open").mockImplementation(() => {}),
    spyOn(MachineSessionRegistry.prototype, "peek").mockImplementation(function (this: MachineSessionRegistry, id) {
      const session = this.get(id);
      session.connect();
      return session;
    }),
    spyOn(indexedAccountStore, "get").mockImplementation(keys.get),
    spyOn(indexedAccountStore, "update").mockImplementation(keys.update),
    spyOn(indexedAccountStore, "updateMany").mockImplementation(keys.updateMany),
  ];
  closeFixture = async () => {
    await page.close();
    for (const spy of spies) spy.mockRestore();
  };
  storeSelection(options.remoteNotice ? "desk" : "local", null);
  await page.render(<SettingsProvider><App /></SettingsProvider>);
  const laptop = wires.get("local");
  const desk = wires.get("desk");
  if (!laptop || !desk) throw new Error(`App sockets not connected: ${[...wires.keys()]}`);
  const admission = deviceNotice({ label: "Laptop phone", key: target.public_spki, ...options.admission });
  await act(async () => {
    laptop.open();
    desk.open();
    laptop.snapshot();
    desk.snapshot(options.deskFeatures);
    laptop.read({ type: "device-notice", notice: admission });
    desk.read({ type: "device-notice", notice: deviceNotice({ label: "Desk phone", key: target.public_spki }) });
  });
  await check({ page, get laptop() { return wires.get("local") ?? laptop; }, desk, admission, registeredKey: target.public_spki, blockPosted: blockPosted.promise, delivered, servicePosts });
}

it("one registration replaces both PCs' prompts and its older device can block it across the account", async () => {
  await withDeviceNotices({ no: 3, signInFeed: true }, async ({ page, delivered, blockPosted, servicePosts }) => {
    const card = page.one("[data-device-signin]");
    expect(card.textContent).toContain("New Mac");
    expect(card.textContent).toContain("Seoul");
    expect(page.container.querySelector('[data-testid="device-notice"]')).toBeNull();
    await act(async () => { findButton(card, "Not me").click(); await blockPosted; });
    expect(servicePosts.map(({ status }) => status)).toEqual([200]);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toEqual(delivered[1]);
    expect(await verifySafetyRecord(delivered[0]!)).toBe(true);
  });
});

it("updates a mounted notice when registration numbers this device, without a session change", async () => {
  const own = await newKey();
  const signInFeed = (key: string) => Response.json({ device_signins: [
    { key: own.public_spki, no: 3, label: "This phone" },
    { key, no: 4, label: "New Mac" },
  ].map((row) => ({ ...row, provider: "github", at: new Date().toISOString() })) });
  await withDeviceNotices({ signInFeed }, async ({ page }) => {
    const card = () => page.container.querySelector("[data-device-signin]");
    expect(card()?.textContent).toContain("This phone");
    expect(card()?.textContent).not.toContain("Not me");
    let changes = 0;
    page.window.addEventListener(ACCOUNT_SESSION_EVENT, () => { changes++; });
    await indexedAccountStore.update("signin_key", () => ({ account: "acct", sign_in_id: "test", key: own, no: null }));
    const register = spyOn(AccountService.prototype, "registerDeviceKey").mockResolvedValue({ key: own.public_spki, no: 3 });
    try { await act(async () => { await signInKey(indexedAccountStore, indexedAccountService); }); }
    finally { register.mockRestore(); }
    expect(changes).toBe(0);
    expect(card()?.textContent).toContain("New Mac");
    expect(card()?.querySelectorAll("button")).toHaveLength(2);
    expect(card()?.textContent).toContain("Not me");
  });
});

it.each([5, null])("a device numbered %s can acknowledge but cannot block an earlier registration", async (no) => {
  await withDeviceNotices({ no, signInFeed: true }, async ({ page, servicePosts }) => {
    const buttons = [...page.one("[data-device-signin]").querySelectorAll("button")];
    expect(buttons.map((node) => node.textContent)).toEqual(["That was me"]);
    await act(async () => { buttons[0]?.click(); page.window.dispatchEvent(new page.window.Event("focus")); });
    expect(page.container.querySelector("[data-device-signin]")).toBeNull();
    expect(servicePosts).toEqual([]);
  });
});

it("acknowledges the visible out-of-feed admission and later pairing, not a hidden open admission by itself", async () => {
  const older = await newKey();
  await withDeviceNotices({ signInFeed: true, admission: { key: older.public_spki, seq: 14 } }, async ({ page, laptop, admission, registeredKey }) => {
    await act(async () => laptop.read({ type: "device-notice", notice: { ...admission, id: "b".repeat(32), seq: 15, key: registeredKey, label: "Covered phone" } }));
    const cards = [...page.container.querySelectorAll('[data-testid="device-notice"]')];
    expect(cards.map((node) => node.textContent)).toEqual([expect.stringContaining("Laptop phone")]);
    expect(laptop.seen()).toEqual([{ type: "notice-seen", seq: 14 }]);
    await act(async () => laptop.read({ type: "device-notice", notice: { ...admission, id: "c".repeat(32), seq: 20, how: "code" } }));
    expect(laptop.seen()).toEqual([{ type: "notice-seen", seq: 14 }, { type: "notice-seen", seq: 20 }]);
  });
});

it("That was me decides the matching open admissions on their own PCs and frees the last journal slot", () =>
  withTempDir("ovis-signin-confirm-", async (dir) => {
    const journal = DeviceJournal.open(dir);
    const input = { kind: "admit", how: "list", account: "acct", key: null, by: null, row: "other", no: 1, label: "Other" } as const;
    for (let n = 1; n < OPEN_NOTICES_MAX; n++) journal.append(input);
    await withDeviceNotices({ no: 3, signInFeed: true, admission: { key: null } }, async ({ page, laptop, desk, registeredKey }) => {
      const notice = journal.notice(journal.append({ ...input, key: registeredKey, row: "phone", no: 4 }));
      await act(async () => laptop.read({ type: "device-notice", notice }));
      expect(journal.admitsFromList()).toBe(false);
      await act(async () => { findButton(page.one("[data-device-signin]"), "That was me").click(); });
      expect(noticeAnswers(desk)).toEqual([{ type: "notice-answer", id: deviceNotice().id, answer: "its_me" }]);
      expect(noticeAnswers(laptop)).toEqual([{ type: "notice-answer", id: notice.id, answer: "its_me" }]);
      for (const answer of noticeAnswers(laptop)) if (answer.answer === "its_me") journal.decide(answer.id);
      expect(DeviceJournal.open(dir).admitsFromList()).toBe(true);
    });
  }));

it.each(["unreadable", "malformed"] as const)("keeps the same account's last feed and its hidden open notices after a %s refresh", async (failure) => {
  let next: Promise<Response> | undefined;
  const feed = (key: string) => next ?? Response.json({ admissions: [], device_signins: [{ no: 4, key, provider: "github", at: new Date().toISOString() }] });
  await withDeviceNotices({ signInFeed: feed }, async ({ page, laptop, admission }) => {
    const first = await indexedAccountStore.get("session");
    if (!first) throw new Error("Missing fixture session");
    const pending = Promise.withResolvers<Response>();
    next = pending.promise;
    await act(async () => {
      await indexedAccountStore.update("session", () => ({ ...first, sign_in_id: "replaced", refresh_token: "other" }));
      page.window.dispatchEvent(new page.window.Event(ACCOUNT_SESSION_EVENT));
    });
    expect(page.container.querySelector("[data-device-signin]")).not.toBeNull();
    expect(page.container.querySelector('[data-testid="device-notice"]')).toBeNull();
    await act(async () => pending.resolve(failure === "unreadable" ? new Response(null, { status: 503 }) : Response.json({ device_signins: [{}] })));
    await act(async () => laptop.read({ type: "device-notice", notice: { ...admission, id: "b".repeat(32), seq: 2 } }));
    expect(page.container.querySelector("[data-device-signin]")).not.toBeNull();
    expect(page.container.querySelectorAll('[data-testid="device-notice"]')).toHaveLength(0);
    expect(laptop.seen()).toEqual([]);
  });
});

it("opening the account screen delivers the same saved block after a 503 even with an empty feed", async () => {
  let offline = true;
  await withDeviceNotices({
    no: 3, blockOffline: () => offline,
    signInFeed: (key) => Response.json({ device_signins: offline ? [{ no: 4, key, provider: "github", at: new Date().toISOString() }] : [] }),
  }, async ({ page, servicePosts, blockPosted }) => {
    await act(async () => { findButton(page.one("[data-device-signin]"), "Not me").click(); await blockPosted; });
    expect(servicePosts.map((post) => post.status)).toEqual([503]);
    offline = false;
    const confirmed = Promise.withResolvers<void>();
    const post = AccountService.prototype.postSafetyRecord;
    const sent = spyOn(AccountService.prototype, "postSafetyRecord").mockImplementation(async function (this: AccountService, ...args) {
      await post.apply(this, args);
      confirmed.resolve();
    });
    try {
      await page.render(<SettingsProvider><ShellDeviceSigninNotice /></SettingsProvider>);
      await confirmed.promise;
      expect(page.container.querySelector("[data-device-signin]")).toBeNull();
      expect(servicePosts.map((item) => item.status)).toEqual([503, 200]);
      expect(servicePosts[1]?.body).toEqual(servicePosts[0]?.body);
    } finally { sent.mockRestore(); }
  });
});

it("offers no sign-in card for a key another device already blocked", async () => {
  await withDeviceNotices({ no: 1, signInFeed: (key) => Response.json({ device_signins: [{ no: 4, key, provider: "github", at: new Date().toISOString(), revoked: true }] }) }, ({ page, laptop }) => {
    expect(page.container.querySelector("[data-device-signin]")).toBeNull();
    expect(page.container.querySelector('[data-testid="device-notice"]')).toBeNull();
    expect(laptop.seen()).toEqual([{ type: "notice-seen", seq: 1 }]);
  });
});

it.each([{ how: "code" }, { kind: "method" }] as const)("keeps a matching key's distinct PC notice visible: %o", async (admission) => {
  await withDeviceNotices({ signInFeed: true, admission }, ({ page }) => {
    expect(page.container.querySelector("[data-device-signin]")).not.toBeNull();
    expect(page.container.querySelector('[data-testid="device-notice"]')).not.toBeNull();
  });
});

it("T57, P15: Laptop's pane never shows Desk's device notice", async () => {
  await withDeviceNotices({}, ({ page, laptop, desk }) => {
    expect(page.container.querySelectorAll('div[data-testid="device-notice"]')).toHaveLength(1);
    expect(page.container.textContent).toContain("Laptop phone");
    expect(page.container.textContent).not.toContain("Desk phone");
    expect(laptop.seen()).toEqual([{ type: "notice-seen", seq: 1 }]);
    expect(desk.seen()).toEqual([]);
  });
});

it.each(["local link reconnects", "page becomes visible"])("#4457: shows a waiting join without the next poll when the %s", async (trigger) => {
  jest.useFakeTimers();
  let waiting: readonly OwnJoinRequest[] = [];
  await withDeviceNotices({ ownJoins: () => Response.json({ joins: waiting }) }, async (fixture) => {
    const { page, laptop } = fixture;
    const cards = () => page.container.querySelectorAll('[data-testid="own-join-card"]');
    expect(cards()).toHaveLength(0);
    if (trigger === "local link reconnects") {
      await act(async () => { laptop.close(); jest.advanceTimersByTime(backoffDelay(0)); });
      expect(fixture.laptop).not.toBe(laptop);
    } else {
      stubProperties(page.window.document, { hidden: true });
      await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
    }
    waiting = [{ id: "waiting-join", label: "Phone", asked_at: new Date().toISOString(), left_ms: 60_000 }];
    await act(async () => {
      if (trigger === "local link reconnects") fixture.laptop.open();
      else {
        stubProperties(page.window.document, { hidden: false });
        page.window.document.dispatchEvent(new page.window.Event("visibilitychange"));
      }
    });
    expect([...cards()].map((card) => card.getAttribute("data-join"))).toEqual(["waiting-join"]);
  });
});

it.each([
  ["locked before reconnect", "locked", true],
  ["locked while reconnect read is pending", "locked", false],
  ["own window refusal while reconnect read is pending", "own_window_required", false],
] as const)("#4457: a waiting join still appears after %s", async (_scenario, code, answerBeforeReconnect) => {
  jest.useFakeTimers();
  let readJoins: () => Response | Promise<Response> = () => Response.json({ joins: [] });
  await withDeviceNotices({ ownJoins: () => readJoins() }, async (fixture) => {
    const { page, laptop } = fixture;
    await act(async () => { laptop.close(); jest.advanceTimersByTime(backoffDelay(0)); });
    expect(fixture.laptop).not.toBe(laptop);
    const visibility = Promise.withResolvers<Response>();
    const reconnect = Promise.withResolvers<Response>();
    let reconnectReads = 0;
    readJoins = () => visibility.promise;
    const show = () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); };
    const refuse = () => { visibility.resolve(Response.json({ error: { code } }, { status: 403 })); };
    await act(async () => { show(); });
    if (answerBeforeReconnect) await act(async () => { refuse(); });
    readJoins = () => { reconnectReads++; return reconnect.promise; };
    await act(async () => { fixture.laptop.open(); });
    if (!answerBeforeReconnect) await act(async () => { refuse(); });
    await act(async () => {
      reconnect.resolve(Response.json({ joins: [{ id: "waiting-join", label: "Phone", asked_at: new Date().toISOString(), left_ms: 60_000 }] }));
    });
    const card = '[data-testid="own-join-card"]';
    expect(reconnectReads).toBe(1);
    expect([...page.container.querySelectorAll(card)].map((node) => node.getAttribute("data-join"))).toEqual(["waiting-join"]);
    readJoins = () => Response.json({ joins: [] });
    await act(async () => { show(); });
    expect(page.container.querySelectorAll(card)).toHaveLength(0);
  });
});

it.each([
  ["older", 3, 1],
  ["same order", 4, 0],
  ["newer", 5, 0],
  ["unregistered", null, 0],
  ["missing", undefined, 0],
] as const)("T51: Not me is gated by a %s sign-in key", async (_label, no, count) => {
  await withDeviceNotices(no === undefined ? {} : { no }, ({ page }) => {
    expect(buttonsNamed(page.container, "Not me")).toHaveLength(count);
  });
});

it.each([
  ["identified", { laptopId: "a".repeat(32) }, "applied", "Laptop: blocked"],
  ["unidentified", {}, "waiting", "Laptop: waiting for its answer"],
  ["identified with a flag-off roster PC", { laptopId: "a".repeat(32), deskFeatures: [] }, "applied", "Laptop: blocked"],
] as const)("G5, T51, T60, T65: %s notice PC takes one signed block and only enabled roster PCs get records POSTs", async (_label, identity, state, line) => {
  await withDeviceNotices({ no: 3, ...identity }, async ({ page, laptop, desk, delivered, servicePosts, blockPosted }) => {
    await act(async () => { findButton(page.container, "Not me").click(); await blockPosted; });

    const answers = noticeAnswers(laptop);
    expect(answers).toHaveLength(1);
    const answer = answers[0];
    expect(answer).toMatchObject({ id: deviceNotice().id, answer: "not_me" });
    if (answer?.answer !== "not_me") return;
    expect(answer.blocks).toHaveLength(1);
    for (const block of answer.blocks) expect(await verifySafetyRecord(block)).toBe(true);
    expect(noticeAnswers(desk)).toEqual([]);
    expect(servicePosts).toEqual([{ body: { record: answer.blocks[0] }, status: 200 }]);
    expect(delivered).toEqual("deskFeatures" in identity ? [] : answer.blocks);

    const card = page.one('[data-testid="device-notice"]');
    expect([...card.querySelectorAll("li")].map((row) => [row.getAttribute("data-state"), row.textContent])).toEqual(
      "deskFeatures" in identity ? [[state, line]] : [[state, line], ["waiting", "Desk: waiting for its answer"]],
    );
  });
});

it("an admission with two-step unknown keeps the one-tap Not me (T51, T60)", async () => {
  await withDeviceNotices({ no: 3, admission: { method: "google", two_step: "unknown" } }, ({ page }) => {
    const card = page.one('[data-testid="device-notice"]');
    expect(buttonsNamed(card, translate("en", "Not me")).map((button) => button.disabled)).toEqual([false]);
  });
});

it("T60: a remote notice counts the page PC’s own records receipt, not the proxy receipt", async () => {
  await withDeviceNotices({ no: 3, laptopId: "a".repeat(32), remoteNotice: true }, async ({ page, desk, laptop, delivered, blockPosted }) => {
    const card = page.one('[data-testid="device-notice"]');
    await act(async () => { findButton(card, "Not me").click(); await blockPosted; });
    expect(noticeAnswers(laptop)).toEqual([]);
    const [answer] = noticeAnswers(desk);
    if (answer?.answer !== "not_me") throw new TypeError("Missing remote notice answer");
    expect(delivered).toEqual(answer.blocks);
    expect([...card.querySelectorAll("li")].map((row) => row.textContent).sort()).toEqual([
      "Desk: waiting for its answer", "Laptop: blocked",
    ]);
  });
});

it("T51: signing out hides Not me on an open admission without a fresh notice", async () => {
  await withDeviceNotices({ no: 3 }, async ({ page }) => {
    const card = page.one('[data-testid="device-notice"]');
    const actions = () => buttonsNamed(card, "Not me");
    expect(actions()).toHaveLength(1);
    await withGlobals({ Event: page.window.Event }, () => act(async () => { await indexedAccountService.signOut(); }));
    expect(await indexedAccountService.session()).toBeUndefined();
    expect(actions()).toHaveLength(0);
  });
});

it("T53: an open admission offers It's me and Not me", async () => {
  await withDeviceNotices({ no: 3 }, ({ page }) => {
    const card = page.one('[data-testid="device-notice"]');
    const actionLabels = [...card.querySelectorAll("button")].flatMap((button) => [...button.childNodes].filter((child) => child.nodeType === 3).map((child) => child.textContent));
    expect(actionLabels).toEqual([translate("en", "It's me"), translate("en", "Not me")]);
  });
});

it("S2P-10, T53: replayed closes clear a refusal and stop a locked press from retrying", async () => {
  jest.useFakeTimers();
  await withDeviceNotices({}, async (fixture) => {
    const { page, laptop, admission } = fixture;
    const pending = deviceNotice({ id: "b".repeat(32), seq: 2, label: "Second phone" });
    const actions = () => buttonsNamed(page.container, "It's me");
    const refusals = () => page.container.querySelectorAll('[class="settings-hint its-me-refused"]');
    await act(async () => { actions()[0]!.click(); });
    await advance(5_000);
    await advance(5_000);
    expect(refusals()).toHaveLength(1);

    await act(async () => { laptop.read({ type: "device-notice", notice: pending }); });
    expect(laptop.seen()).toEqual([{ type: "notice-seen", seq: 1 }, { type: "notice-seen", seq: 2 }]);
    const second = actions()[1]!;
    await act(async () => { second.click(); });
    expect(second.disabled).toBe(true);
    expect(noticeAnswers(laptop)).toHaveLength(3);

    await act(async () => { laptop.close(); jest.advanceTimersByTime(backoffDelay(0)); });
    const reconnect = fixture.laptop;
    expect(reconnect).not.toBe(laptop);
    await act(async () => {
      reconnect.open();
      reconnect.read({ type: "features", features: [DEVICE_NOTICE_FEATURE], connection: "laptop-reconnect" });
      reconnect.read({ type: "device-notice-replay", replay: { notices: [
        { ...admission, seq: 3, open: false },
        { ...pending, seq: 4, open: false },
      ], cut: 0 } });
      reconnect.snapshot();
    });
    expect(refusals()).toHaveLength(0);
    expect(actions()).toHaveLength(0);
    expect(reconnect.seen()).toEqual([{ type: "notice-seen", seq: 4 }]);
    await advance(5_000);
    expect(noticeAnswers(reconnect)).toEqual([]);
  });
});

it.each(["refused", "locked"] as const)("S2P-10: a reconnect cut clears a %s open card after its close was trimmed", (state) =>
  withTempDir("ovis-app-notice-cut-", async (dir) => {
    jest.useFakeTimers();
    const journal = DeviceJournal.open(dir);
    const input = { kind: "admit", how: "list", account: "acct", key: null, by: null, row: "phone", no: 2, label: "Decided phone" } as const;
    const stale = journal.append(input);
    const survivor = journal.notice(journal.append({ ...input, row: "other", no: 3, label: "Still open phone" }));
    await withDeviceNotices({ admission: journal.notice(stale) }, async (fixture) => {
      const { page, laptop } = fixture;
      const actions = () => buttonsNamed(page.container, "It's me");
      const refusals = () => page.container.querySelectorAll('[class="settings-hint its-me-refused"]');
      await act(async () => { laptop.read({ type: "device-notice", notice: survivor }); });
      const press = actions()[0]!;
      await act(async () => { press.click(); });
      if (state === "refused") {
        await advance(5_000);
        await advance(5_000);
        expect(refusals()).toHaveLength(1);
      } else {
        expect(press.disabled).toBe(true);
      }
      const observer = "observer";
      const ack = laptop.seen().at(-1)?.seq;
      expect(ack).toBe(survivor.seq);
      if (ack === undefined) throw new Error("Missing observer acknowledgment");
      journal.ack(observer, ack);
      await act(async () => { laptop.close(); });
      expect(journal.decide(stale.id)).toBe(true);
      for (let i = 0; i < JOURNAL_MAX; i++) journal.append({ ...input, kind: "drop", row: "unrelated" });
      const replay = DeviceJournal.open(dir).replay(observer, (entry) => entry.row !== "unrelated");
      expect(replay).toEqual({ notices: [survivor], cut: 1 });

      await advance(backoffDelay(0));
      const reconnect = fixture.laptop;
      expect(reconnect).not.toBe(laptop);
      await act(async () => {
        reconnect.open();
        reconnect.read({ type: "features", features: [DEVICE_NOTICE_FEATURE], connection: "laptop-reconnect" });
        reconnect.read({ type: "device-notice-replay", replay });
        reconnect.snapshot();
      });
      expect(actions().map((action) => action.disabled)).toEqual([false]);
      expect(page.container.textContent).not.toContain("Decided phone");
      expect(refusals()).toHaveLength(0);
      await act(async () => {
        reconnect.read({ type: "device-notice", notice: deviceNotice({ id: "c".repeat(32), seq: ack + JOURNAL_MAX + 2, kind: "method", open: false }) });
        jest.advanceTimersByTime(5_000);
      });
      expect(actions().map((action) => action.disabled)).toEqual([false]);
      expect(noticeAnswers(reconnect)).toEqual([]);
    });
  }), 30_000);

it("T71, T72: a delayed decline reply cannot restore a key removed by a newer PC event", async () => {
  const reply = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  await withDeviceNotices({ decline: () => { started.resolve(); return reply.promise; } }, async ({ page, laptop }) => {
    const first: PendingKey = { id: "first", label: "Phone", fingerprint: "AB12-CD34", via: "relay", redeemed_at: "2026-11-20T04:00:00.000Z", slots: { used: 1, of: 5 } };
    const second: PendingKey = { ...first, id: "second", label: "Tablet" };
    const declines = () => buttonsNamed(page.container, "Decline");
    await act(async () => {
      laptop.snapshot([DEVICE_NOTICE_FEATURE, "machine-events"]);
      laptop.read({ type: "machine-event", event: { type: "pending-redemptions", pending: [first, second] } });
    });
    expect(declines()).toHaveLength(2);
    await act(async () => { declines()[0]!.click(); await started.promise; });

    await act(async () => { laptop.read({ type: "machine-event", event: { type: "pending-redemptions", pending: [] } }); });
    expect(declines()).toHaveLength(0);
    await act(async () => { reply.resolve(Response.json({ pending: [second] })); });
    expect(declines()).toHaveLength(0);
  });
});

it("T71, T72: losing drive clears the waiting keys without needing another PC event", async () => {
  let role: DeviceRole = "drive";
  await withDeviceNotices({ role: () => role }, async ({ page, laptop }) => {
    const pending: PendingKey = { id: "waiting", label: "Phone", fingerprint: "AB12-CD34", via: "relay", redeemed_at: "2026-11-20T04:00:00.000Z", slots: { used: 1, of: 5 } };
    const declines = () => buttonsNamed(page.container, "Decline");
    await act(async () => {
      laptop.snapshot([DEVICE_NOTICE_FEATURE, "machine-events"]);
      laptop.read({ type: "machine-event", event: { type: "pending-redemptions", pending: [pending] } });
    });
    expect(declines()).toHaveLength(1);

    await act(async () => { role = "watch"; page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
    expect(declines()).toHaveLength(0);
    await act(async () => { laptop.read({ type: "machine-event", event: { type: "pending-redemptions", pending: [pending] } }); });
    await act(async () => { role = "drive"; page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
    expect(declines()).toHaveLength(0);
  });
});
