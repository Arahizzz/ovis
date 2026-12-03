import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { accountDeviceId, newRecordId, signAccountRecord, type AddRecord } from "../../../shared/account-records.ts";
import { FakeAccountService } from "../../../shared/account-service-fake.ts";
import { exportPublicKey, generateKeyPair, importPublicKey } from "../../../shared/relay-e2ee.ts";
import { ACCOUNT_FEATURE, RELAY_PROTOCOL } from "../../../shared/relay-mux.ts";
import type { RelayOffer } from "../../../shared/relay-offer.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { EnrollmentStatus } from "../../components/EnrollmentStatus.tsx";
import { accountList as accountListOf, type AccountList, type AccountListView } from "../account/accountList.ts";
import { askingPc, postPcKeys } from "../account/accountList.test-helpers.ts";
import { enrollPc, planEnroll, rememberDevice, type PcFetch } from "../account/join.ts";
import { keepKnownPcs, knownPcs } from "../account/knownPcs.ts";
import { memoryListLock, memoryListStore } from "../account/listStore.ts";
import type { MyPc } from "../account/myPcs.ts";
import { AccountService, AccountServiceUnreachableError } from "../account/service.ts";
import { memoryAccountStore, memoryLock, newKey } from "../account/store.ts";
import { setCurrentLanguage, translate } from "../i18n.ts";
import { SettingsProvider } from "../settings.ts";
import { stubGlobals } from "../test-helpers.ts";
import { AddedToListError, ConsentChangedError, createAccountController, ListUnwritableError, PlacedInListError } from "./accountController.ts";
import { enrollmentOf, type RelayDevice, type SavedDevice, type ShellDeviceStore } from "./device.ts";
import { refusalOf } from "./firstLink.ts";
import { ACCOUNT_SENDS, NETWORK_RETRY_MS, RETRY_AFTER_MAX_MS } from "./networkRetry.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { offerOf } from "./shellState.ts";
import { RelayTransport } from "./transport.ts";
import { forgetSavedPc } from "./updateFlow.ts";

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

describe("account enrollment ownership", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  const transports: RelayTransport[] = [];
  const restores: (() => void)[] = [];
  beforeEach(() => { browser = createShellTestPage(); browser.setVisibility("hidden"); });
  afterEach(() => {
    jest.useRealTimers();
    for (const restore of restores.splice(0).reverse()) restore();
    for (const transport of transports.splice(0)) transport.close();
    browser.dispose();
    setCurrentLanguage("en");
  });

  async function fixture(heldPath: string, options: {
    readonly linking?: boolean; readonly planned?: false; readonly addAtPc?: true; readonly admitted?: number; readonly listed?: boolean;
    readonly holdRenewal?: boolean; readonly peerFetch?: PcFetch; readonly heldAccount?: string;
    readonly accountAnswer?: (route: string, sent: number, init?: RequestInit) => Response | Error | undefined | Promise<Response | Error | undefined>;
    readonly viewActive?: boolean; readonly list?: "following" | "waiting" | "unread" | "unanswered";
    readonly named?: "follows" | "unread" | "none"; readonly replaceAtRemove?: true; readonly pinned?: true;
    readonly inAccount?: boolean; readonly unlinkedRow?: true; readonly old?: { readonly key: boolean; readonly before?: boolean };
  } = {}) {
    const identity = generateKeyPair();
    const offer = { v: 1 as const, server_id: deriveServerId(identity.publicKey), server_public_key: exportPublicKey(identity.publicKey), relay: "wss://relay.invalid", name: "Desk" };
    const accountStore = memoryAccountStore();
    let ahead = 0;
    const service = new FakeAccountService(() => Date.now() + ahead);
    const token = service.issueToken("account");
    await accountStore.set("session", {
      service: "https://account.invalid", account: "account", provider: "github", access_token: token, refresh_token: "test", expires_at: Date.now() + 3_600_000,
      ...(options.old === undefined ? {} : { sign_in_id: "this-sign-in", signed_in_at: Date.now() - 30 * 86_400_000 }),
    });
    if (options.old !== undefined) {
      service.opensAll = true;
      service.pcAddProofs = options.old.before !== true;
      if (options.old.key) {
        const registered = await newKey();
        await accountStore.set("signin_key", { account: "account", sign_in_id: "this-sign-in", key: registered, no: service.registerSessionKey(token, registered.public_spki, "Phone") });
      }
      ahead = 30 * 86_400_000;
    }
    const key = await accountStore.key();
    const original: RelayDevice = { ...offer, device_id: "12".repeat(8), private_key: key.private_key, public_spki: key.public_spki, label: "Phone", account: "account" };
    const devices = new Map([[offer.server_id, original]]);
    const newer: RelayDevice = { ...original, device_id: "56".repeat(8) };
    const replaced = (id: string) => { if (options.replaceAtRemove && devices.get(id)?.device_id === original.device_id) devices.set(id, newer); };
    const store: ShellDeviceStore = {
      get: async (id) => devices.get(id), list: async () => [...devices.values()],
      remove: async (id) => { replaced(id); devices.delete(id); },
      removeRow: async (id, row) => { replaced(id); if (devices.get(id)?.device_id !== row) return false; devices.delete(id); return true; },
      update: async (id, change, source) => { source?.assert(devices.get(source.serverId)); const next = change(devices.get(id)); devices.set(id, next); return next; },
    };
    const records: AddRecord[] = [];
    for (let i = 0; i < 2; i++) {
      const peerKey = await memoryAccountStore().key();
      const record = await signAccountRecord({ v: 1, kind: "add", account: "account", key: peerKey.public_spki, label: "Other device", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: key.public_spki }, key.private_key);
      await rememberDevice(accountStore, record);
      records.push(record);
    }
    if (options.planned !== false) await planEnroll(accountStore, offer.server_id, "account");
    const requested = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const renewalRequested = Promise.withResolvers<void>();
    const renewalResponse = Promise.withResolvers<void>();
    const accountRequested = Promise.withResolvers<void>();
    const accountRelease = Promise.withResolvers<void>();
    const signOutAsked = Promise.withResolvers<void>();
    const viewChanged = Promise.withResolvers<void>();
    const putPcs: string[] = [];
    const sends: { readonly route: string; readonly at: number }[] = [];
    let accountHeld = false;
    let linked = options.inAccount ?? !options.linking;
    let introductions = 0;
    let links = 0;
    const answer = (path: string): Response => {
      switch (path) {
        case "/api/account/status": return Response.json({ account: linked ? "account" : null, unlinked: options.unlinkedRow ? [original.device_id] : [], removals: [], enrolling: options.planned !== false, ...(options.addAtPc ? { pc_add_required: true } : {}) });
        case "/api/account/link": links++; if (options.pinned) return Response.json({ error: { code: "list_followed" } }, { status: 409 }); linked = true; return Response.json({});
        case "/api/account/enroll": return Response.json({ results: records.map((r, i) => ({ id: r.id, outcome: i < (options.admitted ?? 2) ? "applied" : "refused", code: "key_held" })) });
        case "/api/account/introduction": introductions++; return Response.json({ pcs: [] });
        default: throw new TypeError("Unexpected PC request: " + path);
      }
    };
    class Admitted extends RelayTransport {
      override get server() { return { version: "1.0.0", relayProtocol: RELAY_PROTOCOL, features: [ACCOUNT_FEATURE] }; }
      override async renew() { if (!options.holdRenewal) return; renewalRequested.resolve(); await renewalResponse.promise; }
      override async fetch(path: string) { if (path === heldPath) { requested.resolve(); return response.promise; } return path === "/api/account/list/named" ? named() : answer(path); }
    }
    class Peer extends RelayTransport {
      override async fetch(path: string, init?: RequestInit) {
        if (options.peerFetch === undefined) throw new TypeError("Unexpected peer request");
        return options.peerFetch(path, init);
      }
    }
    const listStatus: AccountListView["status"] = options.list === "waiting" ? { at: "not_in", list: "5c".repeat(32), why: "not_mine", claim: "claimed" }
      : { at: "following", list: "5c".repeat(32), standing: "in", head: 1, read_at: 1, trouble: null };
    const listView: AccountListView = { account: "account", reached: true, status: listStatus, devices: [], pcs: [] };
    const unread: AccountListView = { account: null, reached: true, status: { at: "off" }, devices: [], pcs: [] };
    const unanswered: AccountListView = { account: "account", reached: false, status: { at: "off" }, devices: [], pcs: [] };
    let listRead = options.list !== "unread";
    const accountList: AccountList | undefined = options.list === undefined ? undefined : {
      sync: async () => { listRead = true; return options.list === "unanswered" ? unanswered : listView; }, follows: async () => true, view: () => options.list === "unanswered" ? unanswered : listRead ? listView : unread, subscribe: () => () => {}, holdsPc: () => false, pcOfKey: () => null, due: () => null,
      shown: () => Math.floor(Date.now() / 1000), shadow: async () => null, dropNames: async () => {}, forget: async () => {}, pinnedElsewhere: async () => null, adopt: async () => listView, writer: () => null, placeAt: () => null, holdsEntry: () => false, gossip: () => null, pageAfter: () => null, compare: () => null, takeFromPeer: async () => null, knowsPc: () => false, kept: async () => null, keep: async () => { throw new Error("nothing is signed in this test"); }, unkeep: async () => {}, waiting: async () => null, cancel: async () => "gone" as const,
    };
    const pcKeys = options.named === undefined ? null : { ...(await askingPc()), endpoint: hexOf(identity.publicKey), server_id: offer.server_id, secret: identity.secretKey };
    let realList: AccountList | undefined;
    if (options.named !== undefined) {
      service.opensAll = true;
      service.listAccounts = "*";
      await accountStore.set("session", { ...(await accountStore.get("session"))!, sign_in_id: "this-sign-in", signed_in_at: Date.now() });
      const registered = await newKey();
      await accountStore.set("signin_key", { account: "account", sign_in_id: "this-sign-in", key: registered, no: service.registerSessionKey(token, registered.public_spki, "Phone") });
      realList = accountListOf({ service: new AccountService({ store: accountStore, fetch: service.fetch, lock: memoryLock() }), accountStore, listStore: memoryListStore(), lock: memoryListLock(), genesis: () => "always", durable: async () => true, names: () => ({ label: "Phone", os: "ios" }) });
      await realList.sync();
    }
    let namings = 0;
    const named = async (): Promise<Response> => {
      namings++;
      if (options.named === "none" || pcKeys === null) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const held = service.accountList("account")!;
      const row = held.state.pcs[pcKeys.endpoint];
      if (options.named === "follows" && row !== undefined && row.removed === null && row.key === pcKeys.key) return Response.json({ state: "added", account: "account" });
      const card = await postPcKeys(service.fetch, "https://account.invalid", token, pcKeys, held.id);
      return Response.json({ state: "waiting", standing: "waiting", key: pcKeys.key, enc: pcKeys.enc, card });
    };
    const open = async (target: RelayOffer = offer) => { const transport = target.server_id === offer.server_id ? new Admitted(offer) : new Peer(target); transports.push(transport); return transport; };
    const makeController = () => createAccountController({
      container: Object.create(null), entryUrl: "https://app.ovis.invalid", renderApp: () => { throw new TypeError("No app here"); },
      store, accountStore, accountService: "https://account.invalid", accountProviders: ["github"], open, ...(realList !== undefined ? { accountList: realList } : accountList === undefined ? {} : { accountList }),
      accountFetch: async (input, init) => {
        const route = `${init?.method ?? "GET"} ${new URL(input instanceof Request ? input.url : String(input)).pathname}`;
        sends.push({ route, at: Date.now() });
        const given = await options.accountAnswer?.(route, sends.filter((s) => s.route === route).length, init);
        if (given instanceof Error) throw given;
        if (given !== undefined) return given;
        if (route === "POST /v1/signout") signOutAsked.resolve();
        if (route === options.heldAccount && !accountHeld) { accountHeld = true; accountRequested.resolve(); await accountRelease.promise; }
        if (init?.method === "PUT") putPcs.push("put");
        if (options.listed && init?.method === "GET") return Response.json({ pcs: [{ server_id: "a".repeat(32), label: "Unread PC", public_key: null, relay: offer.relay, added_at: new Date().toISOString(), last_seen_at: null }] });
        return service.fetch(input, init);
      },
    }, { active: () => options.viewActive === true, changed: async () => { viewChanged.resolve(); }, outdated: () => new Set() });
    return {
      controller: makeController(), otherController: makeController(), namings: () => namings, pcKeys, realList, store, original, requested, response, answer, open, records, putPcs, links: () => links, renewalRequested, renewalResponse, accountStore, key, service, linked: () => linked,
      accountRequested, accountRelease, signOutAsked, viewChanged: viewChanged.promise, introductions: () => introductions,
      sent: (route: string) => sends.filter((s) => s.route === route).map((s, _i, all) => s.at - (all[0]?.at ?? 0)),
    };
  }
  type Run = Awaited<ReturnType<typeof fixture>>;

  const enroll = async (run: Run, fresh = false, codeless = false, opts?: Parameters<Run["controller"]["enroll"]>[4], ctrl = run.controller) =>
    ctrl.enroll(await run.open(), run.original.server_id, fresh, codeless, opts);
  const rejectEnroll = (run: Run, fresh = false, codeless = false, opts?: Parameters<Run["controller"]["enroll"]>[4], ctrl = run.controller) =>
    enroll(run, fresh, codeless, opts, ctrl).catch((e: unknown) => e);
  const savedPc = (run: Run) => run.store.get(run.original.server_id);
  const dirIds = async (run: Run) => (await new AccountService({ store: run.accountStore, fetch: run.service.fetch }).listPcs()).map((p) => p.server_id);
  const cancelAndForget = async (run: Run, ctrl = run.controller) => { ctrl.cancelEnrollment(run.original.server_id); await forgetSavedPc(run.original.server_id, run.store); };
  const unlinked = async (run: Run): Promise<void> => {
    const own = await memoryAccountStore().key();
    const { account: _account, ...rest } = run.original;
    await run.store.update(run.original.server_id, () => ({ ...rest, private_key: own.private_key, public_spki: own.public_spki }));
  };
  const listInDirectory = (run: Run): Promise<void> => new AccountService({ store: run.accountStore, fetch: run.service.fetch }).putPc(run.original.server_id, {
    label: "Desk", relay: run.original.relay, public_key: hexOf(importPublicKey(run.original.server_public_key)),
  });
  const tokenStatus = async (run: Run, token: string): Promise<number> => (await run.service.fetch(new URL("/v1/pcs", "https://account.invalid"), { headers: { authorization: `Bearer ${token}` } })).status;
  const laterSignIn = async (run: Run) => {
    const first = (await run.accountStore.get("session"))!;
    return { first, later: { ...first, access_token: run.service.issueToken("account"), refresh_token: "later", sign_in_id: "later" } };
  };

  it("opening a saved pairing of a PC that is in the account writes nothing to the account's directory", async () => {
    const run = await fixture("unused", { planned: false });
    expect(await enroll(run)).toMatchObject({ state: "complete" });
    expect({ puts: run.putPcs, links: run.links() }).toEqual({ puts: [], links: 0 });
  });

  it("a saved pairing of a PC that left its account and waits to be added at the PC sends it no link and lists nothing", async () => {
    const run = await fixture("unused", { linking: true, planned: false, addAtPc: true });
    expect(await enroll(run)).toBe("local");
    expect({ puts: run.putPcs, links: run.links() }).toEqual({ puts: [], links: 0 });
    const row = (await savedPc(run))!;
    expect([row.account, enrollmentOf(row)]).toEqual([undefined, undefined]);
  });

  it("a new pairing with such a PC still sends its link: only the PC knows whether its own code was used", async () => {
    const run = await fixture("unused", { linking: true, addAtPc: true });
    expect(await enroll(run, true)).toMatchObject({ state: "complete" });
    expect([run.links(), run.putPcs]).toEqual([1, ["put"]]);
  });

  describe("on an account that lets its PCs in by its signed list", () => {
    const rowSays = async (run: Run): Promise<string> => renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(EnrollmentStatus, { state: enrollmentOf((await savedPc(run))!) }) }));

    it.each(["following", "waiting", "unread", "unanswered"] as const)("opening a saved pairing lists no PC and starts no enrollment, though one was planned (%s)", async (list) => {
      const run = await fixture("unused", { list, accountAnswer: (route) => route === "PUT /v1/pcs/" + run.original.server_id ? Response.json({ error: { code: "session_not_fresh", message: "" } }, { status: 403 }) : undefined });
      const asked: string[] = [];
      const opened = await run.open();
      const fetch = opened.fetch.bind(opened);
      opened.fetch = async (path: string) => { asked.push(path); return fetch(path); };
      const said = await run.controller.enroll(opened, run.original.server_id, false);
      if (list === "waiting") expect(said).toBe("local"); else expect(said).toMatchObject({ state: "complete" });
      expect({ puts: run.putPcs, links: run.links(), enrolled: asked.includes("/api/account/enroll") }).toEqual({ puts: [], links: 0, enrolled: false });
      expect(await rowSays(run)).not.toContain("incomplete");
      expect(await savedPc(run)).toMatchObject({ device_id: run.original.device_id, public_spki: run.original.public_spki });
    });

    it("where the account service did not say whether the account keeps a list, a saved pairing of a PC in no account is only left as it is: what its row says of the account is not erased", async () => {
      const run = await fixture("unused", { list: "unanswered", linking: true, planned: false });
      expect((await savedPc(run))!.account).toBe("account");
      expect(await enroll(run)).toBe("local");
      expect({ puts: run.putPcs, links: run.links() }).toEqual({ puts: [], links: 0 });
      expect(await savedPc(run)).toMatchObject({ account: "account", device_id: run.original.device_id });
    });

    it("a saved pairing whose row is not linked yet, on a PC that is in the account and still enrolling, plans no enrollment of its own (M20)", async () => {
      const run = await fixture("unused", { list: "following", inAccount: true, unlinkedRow: true });
      await run.accountStore.set("enrolls", undefined);
      await enroll(run);
      expect({ links: run.links(), plan: (await run.accountStore.get("enrolls"))?.[run.original.server_id], puts: run.putPcs }).toEqual({ links: 1, plan: undefined, puts: [] });
    });

    it("a saved pairing of a PC that is in no account sends it no link: a PC comes into such an account by the list", async () => {
      const run = await fixture("unused", { list: "following", linking: true, planned: false });
      await unlinked(run);
      const before = (await savedPc(run))!;
      expect([await enroll(run), run.putPcs, run.links(), await rowSays(run)]).toEqual(["local", [], 0, ""]);
      expect(await savedPc(run)).toMatchObject({ device_id: before.device_id, public_spki: before.public_spki, private_key: before.private_key });
    });

    it("an account that follows no list lists and enrolls as before", async () => {
      const run = await fixture("unused", { linking: true });
      await unlinked(run);
      expect(await enroll(run)).toMatchObject({ state: "complete" });
      expect({ puts: run.putPcs, links: run.links() }).toEqual({ puts: ["put"], links: 1 });
    });

    it.each([false, true])("a pairing made at a PC that lets devices in by the list alone is whole without a link (fresh=%s)", async (fresh) => {
      const run = await fixture("unused", { list: "waiting", pinned: true, inAccount: true, unlinkedRow: true, planned: false });
      await unlinked(run);
      const before = (await savedPc(run))!;
      expect([await enroll(run, fresh), run.putPcs, run.links(), await rowSays(run)]).toEqual(["local", [], 1, ""]);
      expect(await savedPc(run)).toMatchObject({ device_id: before.device_id, public_spki: before.public_spki, private_key: before.private_key });
    });
  });

  it("does not list a pairing after Forget releases a held renewal", async () => {
    const run = await fixture("unused", { linking: true, holdRenewal: true });
    const pending = rejectEnroll(run);
    await run.renewalRequested.promise;
    await forgetSavedPc(run.original.server_id, run.store);
    run.renewalResponse.resolve();
    await pending;
    expect(run.putPcs).toEqual([]);
  });

  it.each(["while that leave runs", "after that leave ends"] as const)("sends no link from another tab once this tab's leave has its snapshot, %s", async (moment) => {
    const run = await fixture("/api/account/status", { linking: true, heldAccount: "GET /v1/pcs" });
    await unlinked(run);
    const linking = rejectEnroll(run, false, false, undefined, run.otherController);
    await run.requested.promise;
    run.controller.leave();
    await run.accountRequested.promise;
    if (moment === "after that leave ends") { run.accountRelease.resolve(); await run.viewChanged; }
    run.response.resolve(run.answer("/api/account/status"));
    expect(await linking).toBeInstanceOf(DOMException);
    expect([run.linked(), (await savedPc(run))?.pending_key]).toEqual([false, undefined]);
    run.accountRelease.resolve();
    await run.viewChanged;
    expect(run.controller.state).toEqual({ kind: "signed-out", error: null });
  });

  it.each(["account", "another"] as const)("drops the account's PCs kept on this device at a leave only when they are the leaving account's (%s)", async (owner) => {
    const run = await fixture("unused");
    keepKnownPcs(owner, [{ server_id: "a".repeat(32), name: "Desk", paired: false, join: { server_public_key: "k", relay: "wss://relay.invalid" } } as unknown as MyPc]);
    expect((await run.controller.leave()).left).toBe(true);
    expect(knownPcs(owner)).toEqual(owner === "account" ? [] : [{ server_id: "a".repeat(32), name: "Desk" }]);
  });

  it.each(["renewal", "link answer"] as const)("leaves at once while an enrollment of this tab waits on its %s, and names a PC that may still take the key", async (held) => {
    const run = await fixture(held === "link answer" ? "/api/account/link" : "unused", { linking: true, holdRenewal: held === "renewal" });
    await unlinked(run);
    if (held === "renewal") await listInDirectory(run);
    const { first } = await laterSignIn(run);
    const pending = rejectEnroll(run);
    await (held === "renewal" ? run.renewalRequested.promise : run.requested.promise);
    const said = await run.controller.leave();
    await run.viewChanged;
    if (held === "renewal") {
      expect(said).toEqual({ left: true, message: null });
      expect(run.service.mailbox(run.original.server_id, "account")).toMatchObject([{ kind: "remove", account: "account", key: run.key.public_spki }]);
      expect([await savedPc(run), run.controller.state]).toEqual([undefined, { kind: "signed-out", error: null }]);
    } else {
      expect(said).toEqual({ left: true, message: expect.stringContaining("Desk") });
      expect([run.service.requests.includes("POST /v1/records"), (await savedPc(run))?.pending_key?.public_spki]).toEqual([false, run.key.public_spki]);
      expect(run.controller.state).toMatchObject({ kind: "signed-out", error: expect.stringContaining("Desk") });
    }
    expect([await run.accountStore.get("session"), await tokenStatus(run, first.access_token), (await run.accountStore.key()).public_spki !== run.key.public_spki]).toEqual([undefined, 401, true]);
    if (held === "renewal") run.renewalResponse.resolve(); else run.response.resolve(run.answer("/api/account/link"));
    await pending;
  });

  it("sends no removal for a sign-in made while this device's leave reads the directory, and keeps it", async () => {
    const run = await fixture("unused", { heldAccount: "GET /v1/pcs" });
    await listInDirectory(run);
    const { later } = await laterSignIn(run);
    run.controller.leave();
    await run.accountRequested.promise;
    await run.accountStore.set("session", later);
    run.accountRelease.resolve();
    await run.viewChanged;
    expect([
      run.service.requests.filter((r) => r === "POST /v1/records" || r === "POST /v1/signout"),
      run.service.mailbox(run.original.server_id, "account"),
      await run.accountStore.get("session"),
      await tokenStatus(run, later.access_token),
      (await run.accountStore.key()).public_spki,
      await run.accountStore.get("leaving"),
      await savedPc(run),
    ]).toEqual([[], [], later, 200, run.key.public_spki, undefined, run.original]);
  });

  it("signs out only the sign-in it was asked to when a new one lands while it waits on the lock", async () => {
    const run = await fixture("unused");
    const lock = memoryLock();
    restores.push(stubGlobals({ navigator: { ...navigator, locks: { request: (_n: string, work: () => Promise<unknown>) => lock(work) } } }));
    const holding = Promise.withResolvers<void>();
    const held = lock(() => holding.promise);
    const { first, later } = await laterSignIn(run);
    run.controller.signOut();
    await run.accountStore.set("session", later);
    holding.resolve();
    await held;
    await run.signOutAsked.promise;
    await lock(async () => undefined);
    expect([await run.accountStore.get("session"), await tokenStatus(run, later.access_token), await tokenStatus(run, first.access_token)]).toEqual([later, 200, 401]);
  });

  it.each(["same", "other"] as const)("does not save an introduced pairing after the %s controller forgets its source during a held update", async (canceller) => {
    const run = await fixture("/api/account/introduction");
    const id = generateKeyPair();
    const introduced = { server_id: deriveServerId(id.publicKey), server_public_key: exportPublicKey(id.publicKey), relay: run.original.relay, name: "Introduced" };
    const [updating, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const update = run.store.update;
    run.store.update = async (serverId, change, source) => { if (serverId === introduced.server_id) { updating.resolve(); await release.promise; } return update(serverId, change, source); };
    const pending = rejectEnroll(run);
    await run.requested.promise;
    run.response.resolve(Response.json({ pcs: [introduced] }));
    await updating.promise;
    await cancelAndForget(run, canceller === "same" ? run.controller : run.otherController);
    release.resolve();
    await pending;
    expect(await run.store.get(introduced.server_id)).toBeUndefined();
  });

  it.each(["cancel", "forget", "forget-body"] as const)("stops multi-key peer introductions after source %s during the first request", async (action) => {
    const [requested, response] = [Promise.withResolvers<void>(), Promise.withResolvers<Response>()];
    const delivered: unknown[] = [];
    const run = await fixture("unused", { peerFetch: async (path, init) => {
      if (path === "/api/account/status?fresh=1") return Response.json({ account: "account", fresh: true, removals: [], adds: [], blocked: [] });
      if (path !== "/api/account/introduce") throw new TypeError("Unexpected peer request: " + path);
      delivered.push(JSON.parse(String(init?.body)));
      if (delivered.length === 1) {
        if (action === "forget-body") {
          return new class extends Response { override async json() { requested.resolve(); return (await response.promise).json(); } }(null, { status: 404 });
        }
        requested.resolve();
        return response.promise;
      }
      return Response.json({});
    } });
    const id = generateKeyPair();
    const peer = { ...run.original, server_id: deriveServerId(id.publicKey), server_public_key: exportPublicKey(id.publicKey) };
    await run.store.update(peer.server_id, () => peer);
    if (action === "forget-body") {
      await run.accountStore.set("enrolls", { [run.original.server_id]: {
        account: "account", done: [], introduce: { keys: [run.records[0]!.key], pc: { server_id: run.original.server_id, server_public_key: run.original.server_public_key, relay: run.original.relay, name: "Desk" }, to: [peer.server_id] },
      } });
    }
    const pending = rejectEnroll(run);
    await requested.promise;
    if (action === "cancel") run.controller.cancelEnrollment(run.original.server_id);
    else await cancelAndForget(run, run.otherController);
    response.resolve(Response.json(action === "forget-body" ? { error: { code: "introduction_unknown_key" } } : {}));
    expect(await pending).toBeInstanceOf(DOMException);
    expect(delivered).toEqual([{ key: run.records[0]!.key, pcs: [{ server_id: run.original.server_id, server_public_key: run.original.server_public_key, relay: run.original.relay, name: "Desk" }] }]);
    expect((await run.accountStore.get("enrolls"))?.[run.original.server_id]?.introduce?.to).toEqual([peer.server_id]);
  });

  it.each(["en", "ja", "ko", "zh"] as const)("keeps all enrollment surfaces truthful after listing succeeds and setup fails in %s", async (language) => {
    const run = await fixture("/api/account/enroll");
    const pending = rejectEnroll(run);
    await run.requested.promise;
    run.response.resolve(Response.json({ error: { code: "account_unavailable" } }, { status: 503 }));
    await pending;
    expect(await dirIds(run)).toEqual([run.original.server_id]);
    const pc = (await run.store.list())[0]!;
    restores.push(stubGlobals({ navigator: { languages: [language] } }));
    const markup = renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(EnrollmentStatus, { state: enrollmentOf(pc) }) }));
    expect(markup).toContain(translate(language, "Account setup is incomplete."));
    expect(markup).not.toContain(translate(language, "Ready · not in the account yet"));
  });

  it("retains confirmed admissions when an introduction-only retry adds none", async () => {
    const run = await fixture("unused");
    const [introducing, release] = [Promise.withResolvers<void>(), Promise.withResolvers<Response>()];
    let introductions = 0;
    let enrollments = 0;
    const options = {
      store: run.accountStore, account: "account", serverId: run.original.server_id, pc: { ...run.original, name: "Desk" },
      fetch: async (path: string) => { enrollments++; return run.answer(path); },
      others: [{ serverId: "peer", fetch: async (path: string) => {
        if (path === "/api/account/status?fresh=1") return Response.json({ account: "account", fresh: true, removals: [], adds: [], blocked: [] });
        if (path === "/api/account/introduce") return ++introductions === 1 ? (introducing.resolve(), release.promise) : Response.json({});
        throw new TypeError("Unexpected peer request: " + path);
      } }],
    };
    const first = enrollPc(options);
    await introducing.promise;
    release.resolve(Response.json({ error: { code: "unavailable" } }, { status: 503 }));
    expect(await first).toMatchObject({ finished: false, admitted: run.records.map((r) => r.key) });
    const admittedBeforeRetry = enrollments;
    const again = await enrollPc(options);
    expect([again.finished, enrollments, again.admitted]).toEqual([true, admittedBeforeRetry, run.records.map((r) => r.key)]);
  });

  it.each([["/api/account/status", false], ["/api/account/link", true], ["/api/account/enroll", false], ["/api/account/introduction", false]] as const)("does not restore a forgotten pairing after %s returns", async (path, linking) => {
    const run = await fixture(path, { linking });
    const pending = rejectEnroll(run);
    await run.requested.promise;
    await forgetSavedPc(run.original.server_id, run.store);
    run.response.resolve(run.answer(path));
    await pending;
    expect([await savedPc(run), (await run.store.list()).map((d) => d.private_key)]).toEqual([undefined, []]);
  });

  it.each([false, true])("does not recreate or alter a forgotten pairing after failure (replacement: %s)", async (replace) => {
    const run = await fixture("/api/account/enroll");
    const pending = rejectEnroll(run);
    await run.requested.promise;
    await forgetSavedPc(run.original.server_id, run.store);
    const key = await memoryAccountStore().key();
    const replacement = { ...run.original, device_id: accountDeviceId(run.original.server_id, key.public_spki), ...key };
    if (replace) await run.store.update(run.original.server_id, () => replacement);
    run.response.resolve(Response.json({ error: { code: "account_unavailable" } }, { status: 503 }));
    await pending;
    expect(await run.store.list()).toEqual(replace ? [replacement] : []);
  });

  it.each([0, 1, 2])("reports the actual %s admitted devices instead of universal access", async (admitted) => {
    expect(await enroll(await fixture("unused", { admitted }))).toEqual({ state: "complete", admitted });
  });

  it("finishes a code pairing after one look for an introduction, with no wait", async () => {
    jest.useFakeTimers();
    const run = await fixture("unused");
    expect([await enroll(run, true), run.introductions(), enrollmentOf((await savedPc(run))!)]).toEqual([{ state: "complete", admitted: 2 }, 1, "complete"]);
  });

  it("waits a minute for an introduction after a pairing made without a code, which a member may have approved", async () => {
    jest.useFakeTimers();
    const run = await fixture("unused");
    const began = Date.now();
    let outcome: unknown;
    const pending = enroll(run, true, true).then((v) => { outcome = v; });
    for (let turn = 0; outcome === undefined && turn < 5_000; turn++) {
      if (jest.getTimerCount() > 0) jest.advanceTimersByTime(3_000);
      await crypto.subtle.digest("SHA-256", new Uint8Array(1));
    }
    await pending;
    expect([outcome, Date.now() - began, run.introductions()]).toEqual([{ state: "complete", admitted: 2 }, 60_000, 21]);
  });

  it("adds nothing to the account of a sign-in other than the one the pairing was confirmed for", async () => {
    const run = await fixture("unused");
    const { first, later } = await laterSignIn(run);
    await run.accountStore.set("session", later);
    const signal = new AbortController().signal;
    const { name: _name, ...offer } = offerOf(run.original);
    await expect(run.controller.prepare({ ...offer, code: "123456" }, signal, first)).rejects.toBeInstanceOf(ConsentChangedError);
    expect(await enroll(run, true, false, { consent: first })).toBe("local");
    expect([await run.controller.prepare({ ...offer, code: "123456" }, signal, null), await enroll(run, true, false, { consent: null }), run.putPcs, enrollmentOf((await savedPc(run))!)])
      .toEqual([{}, "local", [], undefined]);
    expect((await run.controller.prepare({ ...offer, code: "123456" }, signal, later)).accountKey).toBeDefined();
    expect(await enroll(run, true, false, { consent: later })).toEqual({ state: "complete", admitted: 2 });
  });

  describe("Add and pair, and its enrollment, from an own sign-in made 30 days ago", () => {
    const marked = (run: Run) => { const { name: _name, ...offer } = offerOf(run.original); return { ...offer, code: "123456", admission: 1 as const }; };
    const consent = async (run: Run) => (await run.accountStore.get("session"))!;

    it("with the key that sign-in registered, the listing carries its proof and the pairing goes on, with no sign-in again", async () => {
      const run = await fixture("unused", { old: { key: true } });
      expect((await run.controller.prepare(marked(run), new AbortController().signal, await consent(run))).accountKey).toBeDefined();
      expect([run.sent("POST /v1/pcs/challenge").length, run.service.pcs("account").map((p) => [p.server_id, p.listed_by_device])]).toEqual([1, [[run.original.server_id, false]]]);
    });

    describe("on an account with a signed list, from a device that is in it", () => {
      const prepared = async (opts: Parameters<typeof fixture>[1]) => {
        const run = await fixture("unused", { linking: true, planned: false, ...opts });
        await unlinked(run);
        const prep = await run.controller.prepare(marked(run), new AbortController().signal, await consent(run));
        return { run, prep };
      };

      it("names the list to the PC in place of the link: the PC is signed into the list with the card it gave over the session, and the pairing is spent", async () => {
        const { run, prep } = await prepared({ named: "follows" });
        expect(prep.accountKey).toBeDefined();
        expect(await rejectEnroll(run, true, false, { consent: await consent(run) })).toBeInstanceOf(AddedToListError);
        expect([run.links(), run.namings(), await savedPc(run), run.realList!.view().pcs.map((p) => p.server_id)]).toEqual([0, 2, undefined, [run.original.server_id]]);
        expect(run.service.accountList("account")!.state.pcs[run.pcKeys!.endpoint]).toMatchObject({ key: run.pcKeys!.key, removed: null });
      });

      it("deletes the pairing by its own row, inside the delete: a newer pairing another tab saved meanwhile stays, with its key", async () => {
        const { run } = await prepared({ named: "follows", replaceAtRemove: true });
        expect(await rejectEnroll(run, true, false, { consent: await consent(run) })).not.toBeInstanceOf(AddedToListError);
        expect((await savedPc(run))?.device_id).toBe("56".repeat(8));
      });

      it("keeps the pairing where the entry is placed and the PC has not said it read it: nothing is spent, and nothing is opened over its session", async () => {
        const { run } = await prepared({ named: "unread" });
        expect(await rejectEnroll(run, true, false, { consent: await consent(run) })).toBeInstanceOf(PlacedInListError);
        expect(run.service.accountList("account")!.state.pcs[run.pcKeys!.endpoint]).toMatchObject({ key: run.pcKeys!.key, removed: null });
        const kept = await savedPc(run) as SavedDevice | undefined;
        expect([run.links(), kept?.device_id, kept?.account_enrollment]).toEqual([0, run.original.device_id, undefined]);
      });

      it("sends no link from a device that cannot write its account's list: the pairing stays its own, and nothing is opened over it", async () => {
        const { run } = await prepared({ list: "following" });
        expect(await rejectEnroll(run, true, false, { consent: await consent(run) })).toBeInstanceOf(ListUnwritableError);
        const kept = await savedPc(run) as SavedDevice | undefined;
        expect([run.links(), kept?.device_id, kept?.account_enrollment]).toEqual([0, run.original.device_id, undefined]);
      });

      it("sends the link as before to a PC that has no such call", async () => {
        const { run } = await prepared({ named: "none" });
        expect(await enroll(run, true, false, { consent: await consent(run) })).toMatchObject({ state: "complete" });
        expect([run.links(), run.namings(), (await savedPc(run))?.device_id]).toEqual([1, 1, run.original.device_id]);
      });
    });

    it("with no key to prove, the account service refuses the listing, and the failure screen signs in again in place", async () => {
      const run = await fixture("unused", { old: { key: false } });
      const refused = await run.controller.prepare(marked(run), new AbortController().signal, await consent(run)).catch((e: unknown) => e);
      expect([refusalOf(refused), run.sent("POST /v1/pcs/challenge"), run.service.pcs("account")]).toEqual(["sign-in-first", [], []]);
    });

    it("an account service from before key proofs gives no challenge and lists the PC as before", async () => {
      const run = await fixture("unused", { old: { key: true, before: true } });
      expect((await run.controller.prepare(marked(run), new AbortController().signal, await consent(run))).accountKey).toBeDefined();
      expect([run.sent("POST /v1/pcs/challenge").length, run.service.pcs("account").map((p) => p.server_id)]).toEqual([1, [run.original.server_id]]);
    });

    it("the enrollment of a pairing just made from that confirm lists the PC with the key's proof, and completes", async () => {
      jest.useFakeTimers();
      const run = await fixture("unused", { old: { key: true } });
      expect([await enroll(run, true, false, { consent: await consent(run) }), run.sent("POST /v1/pcs/challenge").length, run.service.pcs("account").map((p) => p.server_id)])
        .toEqual([{ state: "complete", admitted: 2 }, 1, [run.original.server_id]]);
    });

    it("opening a saved pairing signs nothing: its enrollment lists the PC with no proof, as before while the service's list rule is off", async () => {
      jest.useFakeTimers();
      const run = await fixture("unused", { old: { key: true } });
      run.service.listProofRequired = false;
      expect([await enroll(run), run.sent("POST /v1/pcs/challenge"), run.service.pcs("account").map((p) => p.server_id)])
        .toEqual([{ state: "complete", admitted: 2 }, [], [run.original.server_id]]);
    });
  });

  it("says its session is settled only once the link and the renewal are done, and before the rest of the enrollment", async () => {
    const run = await fixture("/api/account/enroll", { linking: true, holdRenewal: true });
    let settled = 0;
    const enrolling = enroll(run, true, false, { settled: () => { settled++; } });
    await run.renewalRequested.promise;
    expect([run.linked(), settled]).toEqual([true, 0]);
    run.renewalResponse.resolve();
    await run.requested.promise;
    expect(settled).toBe(1);
    run.response.resolve(run.answer("/api/account/enroll"));
    expect([await enrolling, settled]).toEqual([{ state: "complete", admitted: 2 }, 1]);
  });

  it("says its session is settled when the enrollment ends before any link, as one that joins no account does", async () => {
    const run = await fixture("unused");
    let settled = 0;
    expect(await enroll(run, true, false, { consent: null, settled: () => { settled++; } })).toBe("local");
    await Promise.resolve();
    expect(settled).toBe(1);
  });

  it("reports no admitted devices when directory peers cannot be read", async () => {
    expect(await enroll(await fixture("unused", { listed: true }))).toEqual({ state: "complete", admitted: 0 });
  });

  describe("a request to the account service the connection dropped under", () => {
    const dropped = () => new TypeError("Failed to fetch");
    const spinTurns = async (n = 200) => { for (let t = 0; t < n; t++) await crypto.subtle.digest("SHA-256", new Uint8Array(1)); };
    const settle = async (done: () => boolean) => { for (let t = 0; !done() && t < 5_000; t++) await crypto.subtle.digest("SHA-256", new Uint8Array(1)); expect(done()).toBe(true); };
    const onFakeClock = async <T>(pending: Promise<T>): Promise<T> => {
      let over = false;
      void pending.then(() => { over = true; }, () => { over = true; });
      for (let t = 0; !over && t < 5_000; t++) { if (jest.getTimerCount() > 0) jest.advanceTimersToNextTimer(); await crypto.subtle.digest("SHA-256", new Uint8Array(1)); }
      return pending;
    };
    const putRoute = (run: Run) => `PUT /v1/pcs/${run.original.server_id}`;
    const savedState = async (run: Run) => enrollmentOf((await savedPc(run))!);
    const dropFirstPut = (route: string, sent: number) => (route.startsWith("PUT ") && sent === 1 ? dropped() : undefined);
    const waitFirstPut = (run: Run) => settle(() => run.sent(putRoute(run)).length === 1 && jest.getTimerCount() > 0);
    const setVis = (v: "visible" | "hidden") => { browser.setVisibility(v); document.dispatchEvent(new Event("visibilitychange")); };
    const grant = (run: Run) => Response.json({ access_token: run.service.issueToken("account"), refresh_token: crypto.randomUUID(), expires_in: 3600, account: "account", provider: "github" });
    const expiring = (run: Run, inMs: number) => run.accountStore.update("session", (s) => (s === undefined ? undefined : { ...s, expires_at: Date.now() + inMs }));
    const loseFirstRefresh = (run: Run, route: string, sent: number) =>
      route !== "POST /v1/token" ? undefined : sent === 1 ? (grant(run), dropped()) : Response.json({ error: { code: "invalid_grant" } }, { status: 400 });

    beforeEach(() => { jest.useFakeTimers(); browser.setVisibility("visible"); });

    const runHiddenDrop = async (duringHidden: () => Promise<void>, expectedSecondAt: number) => {
      browser.setVisibility("hidden");
      const run = await fixture("unused", { accountAnswer: dropFirstPut });
      let over = false;
      const pending = enroll(run).finally(() => { over = true; });
      await waitFirstPut(run);
      await duringHidden();
      expect([run.sent(putRoute(run)), over]).toEqual([[0], false]);
      setVis("visible");
      expect([await pending, run.sent(putRoute(run))]).toEqual([{ state: "complete", admitted: 2 }, [0, expectedSecondAt]]);
    };

    const refreshHeldAfterFirstPut = async () => {
      const refresh = Promise.withResolvers<Response>();
      const run = await fixture("unused", { accountAnswer: (route, sent) => route === "POST /v1/token" ? refresh.promise : dropFirstPut(route, sent) });
      await expiring(run, 60_000 + NETWORK_RETRY_MS[0] / 2);
      return { refresh, run };
    };

    it("lists the PC once the connection is back, after a pause", async () => {
      const run = await fixture("unused", { accountAnswer: dropFirstPut });
      expect(await onFakeClock(enroll(run))).toEqual({ state: "complete", admitted: 2 });
      expect([run.sent(putRoute(run)), await dirIds(run), await savedState(run)]).toEqual([[0, NETWORK_RETRY_MS[0]], [run.original.server_id], "complete"]);
    });

    it("sends it again as soon as the browser is online again", async () => {
      const run = await fixture("unused", { accountAnswer: dropFirstPut });
      const pending = enroll(run);
      await waitFirstPut(run);
      window.dispatchEvent(new Event("online"));
      expect([await pending, run.sent(putRoute(run))]).toEqual([{ state: "complete", admitted: 2 }, [0, 0]]);
    });

    it("sends nothing while the page is hidden, and sends it again once the page is shown", async () => {
      await runHiddenDrop(async () => {
        for (const step of [NETWORK_RETRY_MS[0], 10 * 60_000]) { jest.advanceTimersByTime(step); await spinTurns(); }
      }, NETWORK_RETRY_MS[0] + 10 * 60_000);
    });

    it("reads the account's PCs again rather than count an unanswered read as a PC it cannot check", async () => {
      const run = await fixture("unused", { accountAnswer: (route, sent) => route === "GET /v1/pcs" && sent === 1 ? dropped() : undefined });
      expect([await onFakeClock(enroll(run)), run.sent("GET /v1/pcs")]).toEqual([{ state: "complete", admitted: 2 }, [0, NETWORK_RETRY_MS[0]]]);
    });

    it("waits as long as a busy service's retry-after asks, and the browser being online does not cut it short", async () => {
      const run = await fixture("unused", { accountAnswer: (route, sent) => route.startsWith("PUT ") && sent === 1 ? Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": "30" } }) : undefined });
      const pending = enroll(run);
      await waitFirstPut(run);
      window.dispatchEvent(new Event("online"));
      await settle(() => jest.getTimerCount() > 0);
      expect(run.sent(putRoute(run))).toEqual([0]);
      expect([await onFakeClock(pending), run.sent(putRoute(run))]).toEqual([{ state: "complete", admitted: 2 }, [0, 30_000]]);
    });

    it("does not send it again when a busy service asks for a longer wait than it is given, and the setup fails as before", async () => {
      const run = await fixture("unused", { accountAnswer: (route) => route.startsWith("PUT ") ? Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": String(RETRY_AFTER_MAX_MS / 1000 + 1) } }) : undefined });
      await expect(enroll(run)).rejects.toMatchObject({ status: 429, retryAfterMs: RETRY_AFTER_MAX_MS + 1_000 });
      expect([run.sent(putRoute(run)), jest.getTimerCount(), await savedState(run)]).toEqual([[0], 0, "failed"]);
    });

    it("sends it no more than its bound when the connection stays down, then leaves the setup failed with nothing left to send", async () => {
      const run = await fixture("unused", { accountAnswer: (route) => route.startsWith("PUT ") ? dropped() : undefined });
      await expect(onFakeClock(enroll(run))).rejects.toBeInstanceOf(AccountServiceUnreachableError);
      expect([run.sent(putRoute(run)), run.sent(putRoute(run)).length, jest.getTimerCount()]).toEqual([[0, NETWORK_RETRY_MS[0], NETWORK_RETRY_MS[0] + NETWORK_RETRY_MS[1]], ACCOUNT_SENDS, 0]);
      jest.advanceTimersByTime(60 * 60_000);
      window.dispatchEvent(new Event("online"));
      await settle(() => true);
      expect([run.sent(putRoute(run)).length, await savedState(run)]).toEqual([ACCOUNT_SENDS, "failed"]);
    });

    it("does not send a token refresh again whose answer was lost, so the sign-in it rotated is not ended", async () => {
      const run = await fixture("unused", { accountAnswer: (route, sent) => loseFirstRefresh(run, route, sent) });
      await expiring(run, 0);
      await expect(onFakeClock(enroll(run))).rejects.toBeInstanceOf(AccountServiceUnreachableError);
      expect([run.sent("POST /v1/token"), run.sent(putRoute(run)), await run.accountStore.get("session") === undefined]).toEqual([[0], [], false]);
    });

    it("counts every HTTP send of the listing against its bound, the one after a refused token too", async () => {
      const run = await fixture("unused", { accountAnswer: (route, sent) =>
        route === "POST /v1/token" ? grant(run) : !route.startsWith("PUT ") ? undefined : sent % 2 === 1 ? dropped() : Response.json({ error: { code: "unauthorized" } }, { status: 401 }) });
      await expect(onFakeClock(enroll(run))).rejects.toBeInstanceOf(AccountServiceUnreachableError);
      expect([run.sent(putRoute(run)).length, run.sent("POST /v1/token").length]).toEqual([ACCOUNT_SENDS, 1]);
    });

    it("sends nothing for a pairing forgotten while the token refresh before a send again was out", async () => {
      const { refresh, run } = await refreshHeldAfterFirstPut();
      const pending = rejectEnroll(run);
      await waitFirstPut(run);
      jest.advanceTimersByTime(NETWORK_RETRY_MS[0]);
      await settle(() => run.sent("POST /v1/token").length === 1);
      await cancelAndForget(run);
      refresh.resolve(grant(run));
      expect(await onFakeClock(pending)).toBeInstanceOf(DOMException);
      expect(run.sent(putRoute(run))).toEqual([0]);
    });

    it("waits for a busy service's retry-after given as a date", async () => {
      const run = await fixture("unused", { accountAnswer: (route, sent) => route.startsWith("PUT ") && sent === 1
        ? Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": new Date(Date.now() + 30_000).toUTCString() } }) : undefined });
      expect(await onFakeClock(enroll(run))).toEqual({ state: "complete", admitted: 2 });
      const [, again] = run.sent(putRoute(run));
      expect(again).toBeGreaterThan(29_000);
      expect(again).toBeLessThanOrEqual(30_000);
    });

    it("sends nothing when the browser is online again while the page is hidden, and sends once it is shown", () =>
      runHiddenDrop(async () => { window.dispatchEvent(new Event("online")); await spinTurns(); }, 0));

    it("reads nothing more after a token refresh whose answer was lost, so the sign-in shown stays", async () => {
      const run = await fixture("unused", { viewActive: true, accountAnswer: (route, sent) => loseFirstRefresh(run, route, sent) });
      await run.controller.load(null);
      expect(run.controller.state?.kind).toBe("signed-in");
      await expiring(run, 0);
      await expect(enroll(run)).rejects.toBeInstanceOf(AccountServiceUnreachableError);
      expect([run.sent("POST /v1/token"), await run.accountStore.get("session") === undefined, run.controller.state?.kind, await savedState(run)]).toEqual([[0], false, "signed-in", "failed"]);
    });

    it("ends a listing that is out when its pairing is forgotten, and nothing is listed", async () => {
      const held = Promise.withResolvers<void>();
      let ended = false;
      const run = await fixture("unused", { accountAnswer: async (route, _sent, init) => {
        if (!route.startsWith("PUT ")) return undefined;
        await new Promise<void>((resolve) => { init?.signal?.addEventListener("abort", () => { ended = true; resolve(); }, { once: true }); void held.promise.then(() => resolve()); });
        return ended ? new DOMException("The operation was aborted", "AbortError") : undefined;
      } });
      const pending = rejectEnroll(run);
      await settle(() => run.sent(putRoute(run)).length === 1);
      await cancelAndForget(run);
      held.resolve();
      expect(await pending).toBeInstanceOf(DOMException);
      expect([ended, await dirIds(run)]).toEqual([true, []]);
    });

    it("ends at once when its pairing is forgotten while the token refresh before a send is out", async () => {
      const refresh = Promise.withResolvers<Response>();
      const run = await fixture("unused", { accountAnswer: (route) => route === "POST /v1/token" ? refresh.promise : undefined });
      await expiring(run, 0);
      let ended = false;
      const pending = rejectEnroll(run).finally(() => { ended = true; });
      await settle(() => run.sent("POST /v1/token").length === 1);
      run.controller.cancelEnrollment(run.original.server_id);
      await settle(() => ended);
      refresh.resolve(grant(run));
      expect(await pending).toBeInstanceOf(DOMException);
      expect(run.sent(putRoute(run))).toEqual([]);
    });

    it.each([
      ["while it waited", false],
      ["while its pairing was read before a send again", true],
    ] as const)("sends nothing again once the sign-in changed %s", async (_when, duringRead) => {
      const run = await fixture("unused", { accountAnswer: dropFirstPut });
      const pending = rejectEnroll(run);
      await waitFirstPut(run);
      const { later } = await laterSignIn(run);
      if (!duringRead) await run.accountStore.set("session", later);
      else {
        const get = run.store.get;
        let armed = true;
        run.store.get = async (id) => { if (armed) { armed = false; await run.accountStore.set("session", later); } return get(id); };
      }
      expect(await onFakeClock(pending)).toMatchObject({ name: "SignedOutError" });
      expect(run.sent(putRoute(run))).toEqual([0]);
    });

    it("reads nothing more once a token refresh before the directory read lost its answer, so the sign-in shown stays", async () => {
      const run = await fixture("unused", { viewActive: true, accountAnswer: async (route, sent) => {
        if (route.startsWith("PUT ")) { await expiring(run, 0); return undefined; }
        return loseFirstRefresh(run, route, sent);
      } });
      await run.controller.load(null);
      expect(run.controller.state?.kind).toBe("signed-in");
      await rejectEnroll(run);
      expect([run.sent("POST /v1/token"), run.sent("GET /v1/pcs").length, await run.accountStore.get("session") === undefined, run.controller.state?.kind]).toEqual([[0], 1, false, "signed-in"]);
    });

    it("sends nothing again from a page hidden while the token refresh before it was out, and sends once it is shown", async () => {
      const { refresh, run } = await refreshHeldAfterFirstPut();
      let over = false;
      const pending = enroll(run).finally(() => { over = true; });
      await waitFirstPut(run);
      jest.advanceTimersByTime(NETWORK_RETRY_MS[0]);
      await settle(() => run.sent("POST /v1/token").length === 1);
      setVis("hidden");
      refresh.resolve(grant(run));
      await spinTurns();
      expect([run.sent(putRoute(run)), over]).toEqual([[0], false]);
      setVis("visible");
      expect([await pending, run.sent(putRoute(run))]).toEqual([{ state: "complete", admitted: 2 }, [0, NETWORK_RETRY_MS[0]]]);
    });

    it("sends nothing again for a pairing forgotten while it waited", async () => {
      const run = await fixture("unused", { accountAnswer: (route) => route.startsWith("PUT ") ? dropped() : undefined });
      const pending = rejectEnroll(run);
      await waitFirstPut(run);
      await cancelAndForget(run);
      expect(await onFakeClock(pending)).toBeInstanceOf(DOMException);
      expect([run.sent(putRoute(run)), await savedPc(run)]).toEqual([[0], undefined]);
    });
  });
});
