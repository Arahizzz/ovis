import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import { ACCOUNT_FEATURE, MuxProtocolError, RELAY_PROTOCOL } from "../../../shared/relay-mux.ts";
import { encodeOffer } from "../../../shared/relay-offer.ts";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { relayFailureText } from "../../components/relayFailureText.ts";
import { memoryAccountStore } from "../account/store.ts";
import { translate, type Vars } from "../i18n.ts";
import { nativeTransport, setTransport } from "../transport.ts";
import type { AccountList, AccountListView, ListWriter } from "../account/accountList.ts";
import type { RelayDevice, ShellDeviceStore, SavedDevice } from "./device.ts";
import { ADMISSION_WAIT_MS, LINK_RETRY_MAX_MS } from "./accountController.ts";
import { readSeenPcs } from "../account/seenPcs.ts";
import { keepTypedCode } from "./shellState.ts";
import { askingPc } from "../account/accountList.test-helpers.ts";
import { signCard } from "../../../shared/account-list.ts";
import { ACCOUNT_STEPS_WAIT_MS, mountRelayShell } from "./shell.tsx";
import { createShellTestPage } from "./shell.test.tsx";
import { RelayTransport, type RelayTransportOptions } from "./transport.ts";

const t = (key: string, vars?: Vars): string => translate("en", key, vars);
const OLDER_ID = "12".repeat(8);
const NEWER_ID = "34".repeat(8);
const REPLACED_ID = "56".repeat(8);
const LIST = "5c".repeat(32);

const ok = (): Response => Response.json({});
const err = (code: string, status: number, extra?: Record<string, string>, headers?: HeadersInit): (() => Response) =>
  () => Response.json({ error: { code, ...extra } }, { status, headers });
const retryAfter = (seconds?: string) => err("account_unavailable", 503, undefined, seconds === undefined ? undefined : { "retry-after": seconds });
const unverified = err("unverified_device", 403);

let waiting: (() => void)[] = [];
const changed = (): void => { for (const wake of waiting.splice(0)) wake(); };
async function until(holds: () => boolean | Promise<boolean>): Promise<void> {
  for (;;) {
    const next = new Promise<void>((resolve) => { waiting.push(resolve); });
    if (await holds()) return;
    await next;
  }
}

describe("the admission before a first link", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  const transports: RelayTransport[] = [];
  const setTimer = globalThis.setTimeout;
  beforeEach(() => { browser = createShellTestPage(); browser.setVisibility("hidden"); });
  afterEach(() => { globalThis.setTimeout = setTimer; jest.useRealTimers(); for (const transport of transports.splice(0)) transport.close(); setTransport(nativeTransport); browser.dispose(); waiting = []; });

  interface Options {
    readonly mark?: boolean;
    readonly saved?: boolean;
    readonly member?: boolean;
    readonly reopen?: boolean;
    readonly codeless?: boolean;
    readonly pcIn?: boolean;
    readonly neverAnswers?: "admission";
    readonly hold?: boolean;
    readonly forgetAtRestore?: boolean;
    readonly replaceAtRestore?: boolean;
    readonly replaceAtForget?: boolean;
    readonly holdSecondPost?: boolean;
    readonly typedConfirmed?: boolean;
    readonly holdReadAfterPair?: boolean;
    readonly endRowBeforeAnswer?: boolean;
    readonly switchAfterAdmission?: boolean;
    readonly listed?: boolean;
    readonly signedOut?: boolean;
    readonly keyChanges?: boolean;
    readonly listing?: () => Response;
    readonly admission?: () => Response | "unanswered";
    readonly links?: readonly (() => Response)[];
    readonly pcVersion?: string;
    readonly replaceAfterPair?: boolean;
    readonly holdMarkedRead?: boolean;
    readonly holdFirstLink?: boolean;
    readonly namedList?: boolean;
    readonly namedUnread?: boolean;
    readonly typedCode?: boolean;
    readonly switchAtPair?: boolean;
  }

  async function pairing(options: Options = {}) {
    const identity = generateKeyPair();
    const offer = { v: 1 as const, server_id: deriveServerId(identity.publicKey), server_public_key: exportPublicKey(identity.publicKey), relay: "wss://relay.ovis.sh", name: "Desk", ...(options.codeless ? {} : { code: "123456" }), ...(options.mark ? { admission: 1 as const } : {}) };
    const accountStore = memoryAccountStore();
    const sessionOf = (account: string) => ({ service: "https://account.ovis.sh", account, provider: "github" as const, access_token: `access-${account}`, refresh_token: `refresh-${account}`, expires_at: Date.now() + 3_600_000 });
    if (!options.signedOut) await accountStore.set("session", sessionOf("acct-test"));
    const key = await accountStore.key();
    const { code: _code, admission: _mark, ...pairedOffer } = offer;
    const older: RelayDevice = { ...pairedOffer, device_id: OLDER_ID, private_key: key.private_key, public_spki: key.public_spki, label: "Phone", ...(options.member ? { account: "acct-test" } : {}) };
    const devices = new Map<string, RelayDevice>(options.saved || options.reopen ? [[offer.server_id, older]] : []);
    const newer: RelayDevice = { ...older, device_id: REPLACED_ID };
    const gate = () => ({ held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), count: 0 });
    const readGate = gate(), secondPostGate = gate(), markedReadGate = gate(), linkGate = gate();
    let reloads = 0;
    const replaceFirst = (id: string): void => { if (options.replaceAtForget && devices.get(id)?.device_id === NEWER_ID) devices.set(id, newer); };
    const store: ShellDeviceStore = {
      get: async (id) => {
        if (options.holdReadAfterPair && events.includes("pair") && readGate.count++ === 0) { readGate.held.resolve(); await readGate.release.promise; }
        if (options.holdMarkedRead && events.includes("admission answered") && markedReadGate.count++ === 0) {
          const then = devices.get(id);
          markedReadGate.held.resolve();
          await markedReadGate.release.promise;
          return then;
        }
        return devices.get(id);
      },
      list: async () => [...devices.values()],
      remove: async (id) => { replaceFirst(id); devices.delete(id); changed(); },
      removeRow: async (id, row) => { replaceFirst(id); if (devices.get(id)?.device_id !== row) return false; devices.delete(id); changed(); return true; },
      update: async (id, change) => {
        if ((options.forgetAtRestore || options.replaceAtRestore) && devices.get(id)?.device_id === NEWER_ID) {
          let next: RelayDevice | undefined;
          try { next = change(devices.get(id)); } catch { next = undefined; }
          if (next?.device_id === OLDER_ID) { if (options.forgetAtRestore) devices.delete(id); else devices.set(id, newer); }
        }
        const device = change(devices.get(id)); devices.set(id, device); changed(); return device;
      },
    };
    const events: string[] = [], posted: string[] = [], sent: string[] = [], namings: unknown[] = [];
    const quiet: boolean[] = [], byListKey: boolean[] = [];
    const admissionGate = Promise.withResolvers<void>();
    let listed = options.listed === true, postSignal: AbortSignal | undefined;
    let apps = 0, opens = 0, linked = false, directoryReads = 0;
    const endpoint = Buffer.from(identity.publicKey).toString("hex");
    const listView = (): AccountListView => ({
      account: "acct-test", reached: true, status: { at: "following", list: LIST, standing: "in", head: namings.length === 0 ? 1 : 2, read_at: 1, trouble: null },
      devices: [{ key: key.public_spki, self: true, power: "full", role: "drive", until: null, carried: false, name: null }],
      pcs: namings.length === 0 ? [] : [{ endpoint, server_id: offer.server_id, how: "added", allows: true, name: { label: "Desk", os: null }, seq: 2, by: key.public_spki, new_at: null }],
    });
    const pcKeys = options.namedUnread ? await askingPc() : null;
    const pcCard = pcKeys === null ? null : await signCard({ key: pcKeys.key, enc: pcKeys.enc, list: LIST, endpoint, invite: null }, pcKeys.signs);
    const accountList: AccountList | undefined = !options.namedList && !options.namedUnread ? undefined : {
      sync: async () => listView(), follows: async () => true, view: listView, subscribe: () => () => {}, holdsPc: () => namings.length > 0, pcOfKey: () => null, due: () => null, shown: () => Math.floor(Date.now() / 1000),
      shadow: async () => null, dropNames: async () => {}, forget: async () => {}, pinnedElsewhere: async () => null, adopt: async () => listView(), placeAt: () => null, holdsEntry: () => false, gossip: () => null, pageAfter: () => null, compare: () => null, takeFromPeer: async () => null, knowsPc: () => false,
      kept: async () => null, keep: async () => { throw new Error("nothing is signed in this test"); }, unkeep: async () => {}, waiting: async () => null, cancel: async () => "gone" as const,
      writer: () => ({ account: "acct-test", list: LIST, keys: { key: key.public_spki },
        state: { footing: { seq: 2, hash: "ab".repeat(32) }, pcs: pcKeys === null ? {} : { [endpoint]: { key: pcKeys.key, enc: pcKeys.enc, removed: null } } } }) as unknown as ListWriter,
    };
    let ended: string | null | undefined;
    const fatal: ((error: Error) => void)[] = [];
    const timers: { readonly ms: number; readonly links: number }[] = [];
    globalThis.setTimeout = ((...timer: Parameters<typeof setTimeout>) => {
      timers.push({ ms: timer[1] ?? 0, links: sent.length }); changed();
      return setTimer(...timer);
    }) as typeof setTimeout;
    const opened: Admitted[] = [];
    class Admitted extends RelayTransport {
      closed = false;
      row: string | null | undefined;
      override close() { this.closed = true; super.close(); changed(); }
      override get server() { return { version: options.pcVersion ?? "1.0.0", relayProtocol: RELAY_PROTOCOL, features: [ACCOUNT_FEATURE] }; }
      override get deviceId() { return this.row; }
      override async renew() {}
      override async fetch(path: string, init?: RequestInit) {
        if (path === "/api/account/link" && options.holdFirstLink && linkGate.count++ === 0) { linkGate.held.resolve(); await linkGate.release.promise; }
        try { return this.answer(path, init); } finally { changed(); }
      }
      answer(path: string, init?: RequestInit) {
        switch (path) {
          case "/api/account/status": return Response.json({ account: linked || options.pcIn ? "acct-test" : null, unlinked: options.pcIn && !linked ? [NEWER_ID, OLDER_ID] : [], removals: [], enrolling: !linked && !options.pcIn });
          case "/api/account/link": {
            events.push("link");
            if (options.endRowBeforeAnswer && sent.length === 0) endRow();
            sent.push((JSON.parse(String(init?.body)) as { record: { key: string } }).record.key);
            const answers = options.links ?? [];
            const answer = answers[Math.min(sent.length, answers.length) - 1]?.() ?? ok();
            if (answer.ok) linked = true;
            return answer;
          }
          case "/api/account/enroll": return Response.json({ results: [] });
          case "/api/account/introduction": return Response.json({ pcs: [] });
          case "/api/account/list/named": {
            if (!options.namedList && !options.namedUnread) return err("not_found", 404)();
            events.push("named");
            namings.push(JSON.parse(String(init?.body)));
            return pcKeys !== null ? Response.json({ state: "waiting", standing: "waiting", key: pcKeys.key, enc: pcKeys.enc, card: pcCard }) : Response.json({ state: "added", account: "acct-test" });
          }
          default: throw new TypeError(`Unexpected PC request: ${path}`);
        }
      }
    }
    let props: RelayShellProps | undefined;
    const drawn: RelayShellProps["state"][] = [];
    const render = (node: ReactNode): void => {
      if (!isValidElement<{ readonly children?: ReactNode }>(node)) throw new TypeError("Missing shell element");
      if (node.type === RelayShell && isValidElement<RelayShellProps>(node)) { props = node.props; drawn.push(node.props.state); changed(); return; }
      render(node.props.children);
    };
    const current = (): RelayShellProps => { if (!props) throw new TypeError("Shell not rendered"); return props; };
    const confirmReady = (): boolean => current().state.kind === "confirm" && (current().state as { account?: string }).account !== "checking";
    const listedPc = { server_id: offer.server_id, label: "Desk", added_at: "2026-11-01T00:00:00Z", last_seen_at: null };
    if (options.typedConfirmed) sessionStorage.setItem("ovis-confirmed-pc", offer.server_id);
    if (options.typedCode) keepTypedCode(offer);
    if (options.pcVersion !== undefined) (window as unknown as { sessionStorage: Storage }).sessionStorage = sessionStorage;
    await mountRelayShell({
      container: Object.create(null), entryUrl: options.reopen ? `https://app.ovis.sh/s/${offer.server_id}/` : encodeOffer(offer, "https://app.ovis.sh"), shellVersion: "1.0.0", store, accountStore,
      ...(accountList === undefined ? {} : { accountList }),
      accountService: "https://account.ovis.sh",
      accountFetch: async (input, init) => {
        const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
        const bearer = new Headers(init?.headers).get("authorization");
        if (path === `/v1/pcs/${offer.server_id}` && init?.method === "PUT") {
          events.push(`list ${bearer}`);
          const answer = options.listing?.() ?? ok();
          if (answer.ok) listed = true;
          changed();
          return answer;
        }
        if (path !== "/v1/admissions" || init?.method !== "POST") {
          directoryReads++; changed();
          return Response.json({ pcs: listed ? [listedPc] : [] });
        }
        events.push(`admission ${bearer}`);
        const body = JSON.parse(String(init.body)) as { key: string; quiet?: unknown };
        posted.push(body.key);
        quiet.push(body.quiet === true);
        postSignal = init.signal ?? undefined;
        changed();
        if (options.neverAnswers === "admission") {
          return new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (signal) signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        if (options.holdSecondPost && posted.length === 2) { secondPostGate.held.resolve(); await secondPostGate.release.promise; }
        await admissionGate.promise;
        const answer = options.admission?.() ?? (listed ? Response.json({ id: "adm-1" }) : err("unknown_pc", 400, { message: "List PCs of this account only" })());
        if (answer === "unanswered") throw new TypeError("Failed to fetch");
        events.push(answer.ok ? "admission answered" : "admission refused");
        if (options.keyChanges && posted.length === 1) await accountStore.clear(() => true);
        if (options.switchAfterAdmission && answer.ok) await accountStore.set("session", sessionOf("acct-other"));
        changed();
        return answer;
      },
      createRoot: () => ({ render, unmount() {} }), renderApp: () => { apps++; changed(); return { render() {}, unmount() {} }; },
      reload: async () => { reloads++; changed(); },
      pendingPush: { get: async () => undefined, clear: async () => {} }, navigate() {}, checkPc: async () => ({ kind: "offline", reason: "relay" }),
      open: async (opening, transportOptions: RelayTransportOptions = {}) => {
        opens++;
        transportOptions.signal?.throwIfAborted();
        byListKey.push(transportOptions.accountListKey === true);
        if (opening.code !== undefined) { events.push("pair"); devices.set(offer.server_id, { ...older, device_id: NEWER_ID }); if (options.switchAtPair) await accountStore.set("session", sessionOf("acct-other")); }
        else if (transportOptions.accountListKey === true) events.push("list key");
        else if (ended !== undefined && devices.get(offer.server_id)?.device_id === ended) throw new MuxProtocolError("auth_failed", "the PC ended this row");
        else devices.set(offer.server_id, devices.get(offer.server_id) ?? older);
        if (transportOptions.onFatal) fatal.push(transportOptions.onFatal);
        const transport = new Admitted(offer); transport.row = devices.get(offer.server_id)?.device_id;
        if (options.replaceAfterPair && opening.code !== undefined) devices.set(offer.server_id, newer);
        transports.push(transport); opened.push(transport); changed(); return transport;
      },
    });
    const press = (): void => { events.push("pressed"); current().onPair(); };
    if (!options.reopen && !options.typedConfirmed) {
      await until(confirmReady);
      if (!options.hold) press();
    }
    const pcEvents = (): string[] => events.filter((event) => event === "pair" || event === "link");
    const failure = (): string | null => { const state = current().state; return state.kind === "failed" ? state.failure : null; };
    const endRow = (): void => { ended = devices.get(offer.server_id)?.device_id; for (const end of fatal.splice(0)) end(new MuxProtocolError("auth_revoked", "the PC ended this row")); };
    const switchAccount = (): Promise<void> => accountStore.set("session", sessionOf("acct-other"));
    const armed = (ms: number, links: number): Promise<void> => until(() => sent.length === links && timers.some((timer) => timer.ms === ms && timer.links === links));
    const over = (): Promise<void> => until(() => opened.length > 0 && opened.every((transport) => transport.closed));
    const enrollment = async (): Promise<string | undefined> => ((await store.get(offer.server_id)) as SavedDevice | undefined)?.account_enrollment?.state;
    const savedId = async (): Promise<string | null | undefined> => (await store.get(offer.server_id))?.device_id;
    return { current, confirmReady, drawn: () => drawn, press, switchAccount, armed, over, enrollment, savedId, directoryReads: () => directoryReads, reloads: () => reloads, namings, byListKey, devices, serverId: offer.server_id,
      markedReadHeld: markedReadGate.held.promise, releaseMarkedRead: () => markedReadGate.release.resolve(), linkHeld: linkGate.held.promise, releaseLink: () => linkGate.release.resolve(),
      readHeld: readGate.held.promise, releaseRead: () => readGate.release.resolve(), secondPostHeld: secondPostGate.held.promise, releaseSecondPost: () => secondPostGate.release.resolve(),
      events, pcEvents, posted, quiet, sent, failure, endRow, admissionGate, store, offer, apps: () => apps, opens: () => opens, postSignal: () => postSignal };
  }

  const marked = async (options: Options = {}) => {
    const run = await pairing({ mark: true, listed: true, ...options });
    if (!options.hold) run.admissionGate.resolve();
    return run;
  };
  const timedMarked = async (options: Options = {}) => {
    const run = await pairing({ mark: true, listed: true, hold: true, ...options });
    jest.useFakeTimers();
    run.press();
    run.admissionGate.resolve();
    return run;
  };

  it.each([
    ["a PC the account does not list yet", {}, ["list Bearer access-acct-test", "admission Bearer access-acct-test", "admission answered", "pair", "link"]],
    ["a PC this device has a pairing with that is not linked, which the account lists", { saved: true, listed: true }, ["admission Bearer access-acct-test", "admission answered", "pair", "link"]],
    ["a PC this device's saved pairing says it is a member of already", { saved: true, member: true, listed: true }, ["admission Bearer access-acct-test", "admission answered", "pair", "link"]],
  ] as const)("with the mark, has the post answered before any PAIR or link: %s", async (_what, options, expected) => {
    const run = await pairing({ mark: true, ...options });
    await until(() => run.posted.length === 1);
    expect(run.opens()).toBe(0);
    expect(run.postSignal()).toBeInstanceOf(AbortSignal);
    run.admissionGate.resolve();
    await until(() => run.apps() === 1 && run.sent.length === 1);
    expect(run.events.filter((event) => event !== "pressed").slice(0, expected.length)).toEqual([...expected]);
    expect(run.quiet).toEqual([true]);
  });

  it("a scanned PC that takes the account's list named is opened anew with the key the list holds: no link is sent, and the pairing that named it is gone", async () => {
    const run = await marked({ namedList: true });
    await until(() => run.byListKey.at(-1) === true);
    expect(run.events.filter((event) => event === "pair" || event === "named" || event === "link" || event === "list key")).toEqual(["pair", "named", "list key"]);
    expect(run.namings).toEqual([{ account: "acct-test", list: LIST }]);
    expect(run.byListKey).toEqual([false, false, true]);
    expect(run.sent).toEqual([]);
    expect(run.devices.has(run.serverId)).toBe(false);
    await until(() => run.apps() >= 1);
    expect(run.apps()).toBe(1);
    expect(run.drawn().some((state) => state.kind === "failed")).toBe(false);
  });

  describe("what the pairing writes in the device's record of its PCs", () => {
    const endpointOf = (offer: { readonly server_public_key: string }): string => Buffer.from(Uint8Array.from(atob(offer.server_public_key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))).toString("hex");
    it.each<readonly [string, Options, string, boolean]>([
      ["a QR code of that PC, scanned for the account: added", { mark: true, listed: true }, "added", true],
      ["a scanned code that carries no account mark pairs with the PC alone: paired, never added", { listed: true }, "paired", true],
      ["a code typed on this device and compared here: paired, never added", { mark: true, listed: true, typedConfirmed: true, typedCode: true }, "paired", true],
      ["goes to the account the pairing was confirmed for, though another tab signed in as someone else since", { mark: true, listed: true, switchAtPair: true }, "added", false],
    ])("%s", async (_name, options, expected, waitForApp) => {
      const run = await pairing(options);
      if (options.mark) run.admissionGate.resolve();
      if (waitForApp) await until(() => run.apps() === 1 && run.sent.length === 1);
      await until(() => readSeenPcs("acct-test").pcs[endpointOf(run.offer)] !== undefined);
      expect(readSeenPcs("acct-test").pcs[endpointOf(run.offer)]?.how).toBe(expected);
      if (options.switchAtPair) expect(readSeenPcs("acct-other").pcs).toEqual({});
    });
  });

  it("a scanned PC whose entry is in the list but that has not read it yet keeps the pairing, opens nothing over its session, and shows the front page", async () => {
    const run = await marked({ namedUnread: true });
    await until(() => run.current().state.kind === "list" || run.current().state.kind === "empty");
    expect(run.events.filter((event) => event === "pair" || event === "named" || event === "link" || event === "list key")).toEqual(["pair", "named", "named", "named", "named"]);
    expect([run.sent, run.byListKey.includes(true), run.apps()]).toEqual([[], false, 0]);
    const kept = run.devices.get(run.serverId) as SavedDevice | undefined;
    expect([kept?.device_id, kept?.account_enrollment, kept?.account]).toEqual([NEWER_ID, undefined, undefined]);
    expect(run.drawn().some((state) => state.kind === "failed")).toBe(false);
  }, 15_000);

  it("with the mark, ends the post itself when the person cancels while it waits, and pairs nothing", async () => {
    const run = await pairing({ mark: true, listed: true });
    await until(() => run.posted.length === 1);
    run.current().onCancel();
    expect(run.postSignal()?.aborted).toBe(true);
    run.admissionGate.resolve();
    expect(run.opens()).toBe(0);
  });

  it.each<readonly [string, Options, Parameters<typeof relayFailureText>[1]]>([
    ["no sign-in", { signedOut: true }, "sign-in-first"],
    ["400 unknown_pc", { listed: true, admission: err("unknown_pc", 400) }, "account-unlisted"],
    ["429 too_many_admissions", { listed: true, admission: err("too_many_admissions", 429) }, "account-busy"],
    ["503", { listed: true, admission: err("unavailable", 503) }, "admission-unanswered"],
    ["no answer", { listed: true, admission: () => "unanswered" }, "admission-unanswered"],
    ["400 invalid_key", { listed: true, admission: err("invalid_key", 400) }, "admission-failed"],
  ])("with the mark, sends no PAIR on %s, and says why", async (_what, options, failure) => {
    const run = await pairing({ mark: true, ...options });
    run.admissionGate.resolve();
    await until(() => run.current().state.kind === "failed");
    expect(run.failure()).toBe(failure);
    expect(run.opens()).toBe(0);
    const said = relayFailureText(t, failure, "Desk");
    expect(said.title).not.toBe(relayFailureText(t, "relay-unreachable", "Desk").title);
    expect(said.retry).toBe(failure !== "sign-in-first");
  });

  it.each([
    ["a PC the account does not list", {}],
    ["an account service that does not answer", { admission: () => "unanswered" as const }],
  ] as const)("without the mark, posts nothing and pairs and links as before: %s", async (_what, options) => {
    const run = await pairing(options);
    await until(() => run.apps() === 1 && run.sent.length === 1);
    expect(run.posted).toEqual([]);
    expect(run.events.slice(0, run.events.indexOf("pair")).filter((event) => event.startsWith("list") || event.startsWith("admission"))).toEqual([]);
    expect(run.pcEvents()).toEqual(["pair", "link"]);
  });

  it("without a code, a join by comparing digits posts an ordinary admission as before, never a quiet one", async () => {
    const run = await pairing({ codeless: true, listed: true });
    await until(() => run.posted.length === 1);
    run.admissionGate.resolve();
    expect(run.quiet).toEqual([false]);
    expect(run.events.filter((event) => event.startsWith("list"))).toEqual([]);
  });

  it("with the mark, stops when the stored sign-in changed since the press: nothing is posted under the other", async () => {
    const run = await pairing({ mark: true, listed: true, hold: true });
    run.press();
    await run.switchAccount();
    run.admissionGate.resolve();
    await until(run.confirmReady);
    expect(run.posted).toEqual([]);
    expect(run.opens()).toBe(0);
  });

  it("with the mark, posts the key the link will name when the account key changed after the post, once, and stops when that link is refused too", async () => {
    const run = await marked({ keyChanges: true, links: [unverified] });
    await until(() => run.current().state.kind === "failed");
    expect(run.posted).toHaveLength(2);
    expect(run.posted[1]).not.toBe(run.posted[0]);
    expect(run.quiet).toEqual([true, true]);
    expect(run.sent).toEqual(run.posted.slice(1));
    expect(run.failure()).toBe("unverified-device");
  });

  it("with the mark, sends no link when the post of the changed key fails, and says why", async () => {
    let posts = 0;
    const run = await marked({ keyChanges: true, admission: () => ++posts === 1 ? Response.json({ id: "adm-1" }) : err("unavailable", 503)() });
    await until(() => run.current().state.kind === "failed");
    expect(run.posted).toHaveLength(2);
    expect(run.sent).toEqual([]);
    expect(run.failure()).toBe("new-key-unvouched");
  });

  it("sends the same link again on the same session after the wait a 503 account_unavailable named, and pairs once", async () => {
    const run = await timedMarked({ links: [retryAfter("3"), ok] });
    await run.armed(3_000, 1);
    jest.advanceTimersByTime(3_000);
    await until(() => run.sent.length === 2);
    expect(run.pcEvents().filter((event) => event === "pair")).toHaveLength(1);
  });

  it("keeps a new pairing's mark on the failure screen of its refused first link", async () => {
    const run = await marked({ links: [err("link_required", 403)] });
    await until(() => run.current().state.kind === "failed");
    expect(run.current().state).toMatchObject({ kind: "failed", failure: "link-required", pairing: true });
  });

  const refusedLinks = [
    ["link_required", 403, "link-required"],
    ["account_mismatch", 409, "account-mismatch"],
    ["unverified_device", 403, "unverified-device"],
  ] as const;

  it.each(refusedLinks)("says a new marked pairing's refused link (%s) in its own words, opens no app, and forgets the row the PC ended", async (code, status, failure) => {
    const run = await marked({ links: [err(code, status, { message: "private refusal" })] });
    await until(() => run.current().state.kind === "failed");
    expect(run.failure()).toBe(failure);
    expect(run.apps()).toBe(0);
    expect(await run.store.get(run.offer.server_id)).toBeUndefined();
    const said = relayFailureText(t, failure, "Desk");
    expect(said.title).not.toBe(relayFailureText(t, "revoked", "Desk").title);
    expect(JSON.stringify(said)).not.toContain("private refusal");
  });

  it.each(refusedLinks)("opens the PC as before when an unmarked pairing's link is refused %s, and forgets its record once the PC ends the row", async (code, status) => {
    const run = await pairing({ links: [err(code, status)] });
    await until(() => run.apps() === 1 && run.sent.length === 1);
    expect(run.failure()).toBeNull();
    expect(await run.savedId()).toBe(NEWER_ID);
    run.endRow();
    await until(async () => await run.store.get(run.offer.server_id) === undefined);
  });

  it("says that the account's list removed the PC, in words of its own, with nothing to try again", async () => {
    const run = await marked({ links: [err("list_removed", 409, { message: "private refusal" })] });
    await until(() => run.current().state.kind === "failed");
    expect([run.failure(), run.apps()]).toEqual(["list-removed", 0]);
    const said = relayFailureText(t, "list-removed", "Desk");
    expect([said.title, said.retry]).toEqual(["Desk was removed from your account", false]);
    expect(said.copy).toContain("only as a new PC");
    expect(JSON.stringify(said)).not.toContain("private refusal");
  });

  it("says that the account's list removed the PC for a plain code's link too, and keeps the pairing that was made", async () => {
    const run = await pairing({ pcIn: true, listed: true, links: [err("list_removed", 409, { message: "private refusal" })] });
    run.admissionGate.resolve();
    await until(() => run.current().state.kind === "failed");
    expect([run.failure(), run.apps()]).toEqual(["list-removed", 0]);
    expect(await run.store.get(run.offer.server_id)).toMatchObject({ server_id: run.offer.server_id });
  });

  it.each([["plain", false], ["marked", true]] as const)("opens the PC as before when a PC already in an account answers the link account_mismatch (%s code)", async (_kind, mark) => {
    const run = await pairing({ mark, pcIn: true, listed: true, links: [err("account_mismatch", 409)] });
    run.admissionGate.resolve();
    await until(() => run.apps() === 1 && run.sent.length === 1);
    expect(run.failure()).toBeNull();
    expect(await run.savedId()).toBe(NEWER_ID);
  });

  it("with the mark, stops at the bound when the account service never answers the admission, and sends no PAIR", async () => {
    const run = await pairing({ mark: true, hold: true, listed: true, neverAnswers: "admission" });
    jest.useFakeTimers();
    run.press();
    await until(() => run.posted.length === 1);
    expect(run.current().state.kind).toBe("connecting");
    jest.advanceTimersByTime(ADMISSION_WAIT_MS);
    await until(() => run.current().state.kind === "failed");
    expect(run.failure()).toBe("admission-unanswered");
    expect(run.opens()).toBe(0);
  });

  it("with the mark, sends the link five times to a PC that keeps answering account_unavailable, then records the enrollment as failed", async () => {
    const run = await timedMarked({ links: [retryAfter()] });
    for (let links = 1; links < 5; links++) {
      await run.armed(3_000, links);
      jest.advanceTimersByTime(3_000);
    }
    await until(async () => await run.enrollment() === "failed");
    expect(run.sent).toHaveLength(5);
    expect(run.pcEvents().filter((event) => event === "pair")).toHaveLength(1);
  });

  it("waits no longer than its cap before sending the link again, whatever wait the PC names", async () => {
    const run = await timedMarked({ links: [retryAfter("3600"), ok] });
    await run.armed(LINK_RETRY_MAX_MS, 1);
    jest.advanceTimersByTime(LINK_RETRY_MAX_MS);
    await until(() => run.sent.length === 2);
  });

  it.each([["names no wait", undefined], ["names a wait", "1"]] as const)("without the mark, sends the link again only when the PC %s", async (_what, wait) => {
    const run = await pairing({ hold: true, links: [retryAfter(wait), ok] });
    jest.useFakeTimers();
    run.press();
    if (wait !== undefined) {
      await run.armed(1_000, 1);
      jest.advanceTimersByTime(1_000);
      await until(async () => await run.enrollment() !== "pending");
      expect([await run.enrollment(), run.sent.length]).toEqual(["complete", 2]);
    } else {
      await until(async () => await run.enrollment() === "failed");
      expect(run.sent).toHaveLength(1);
    }
  });

  it.each([["unverified_device", 403], ["account_mismatch", 409], ["pairing_ended", 409]] as const)("keeps a saved pairing reopened without a code, and opens the PC, when its link is refused %s", async (code, status) => {
    const run = await pairing({ reopen: true, links: [err(code, status)] });
    await until(() => run.apps() === 1 && run.sent.length === 1);
    expect(await run.savedId()).toBe(OLDER_ID);
  });

  it("forgets the pairing once the PC ends the row", async () => {
    const run = await pairing({ reopen: true, links: [unverified] });
    await until(() => run.apps() === 1 && run.sent.length === 1);
    run.endRow();
    await until(async () => await run.store.get(run.offer.server_id) === undefined);
  });

  it("keeps the older record of a saved pairing that paired again from a marked code whose new link was refused, and opens the PC with it", async () => {
    const run = await marked({ saved: true, links: [unverified] });
    await until(() => run.apps() === 1);
    expect(await run.savedId()).toBe(OLDER_ID);
  });

  it("keeps the older record of a saved pairing that paired again from a marked code when the PC ends the new row after a refusal with no words of its own, and opens the PC with it", async () => {
    const run = await marked({ saved: true, links: [err("key_in_use", 409)] });
    await until(() => run.sent.length === 1);
    run.endRow();
    await until(() => run.apps() === 1);
    expect(await run.savedId()).toBe(OLDER_ID);
    expect(run.failure()).toBeNull();
  });

  it("with the mark, lists a PC the account does not list once Add and pair is pressed, then posts, pairs and links", async () => {
    const run = await pairing({ mark: true });
    run.admissionGate.resolve();
    await until(() => run.apps() === 1 && run.sent.length === 1);
    expect(run.events.filter((event) => event !== "pressed").slice(0, 5)).toEqual(["list Bearer access-acct-test", "admission Bearer access-acct-test", "admission answered", "pair", "link"]);
    expect(run.events.indexOf("pressed")).toBeLessThan(run.events.indexOf("list Bearer access-acct-test"));
    expect(run.failure()).toBeNull();
  });

  it("with the mark, lists nothing for a typed code that pairs with no confirm pressed", async () => {
    const run = await pairing({ mark: true, typedConfirmed: true });
    run.admissionGate.resolve();
    await until(() => run.current().state.kind === "failed");
    expect(run.failure()).toBe("account-unlisted");
    expect(run.events.filter((event) => event.startsWith("list"))).toEqual([]);
    expect(run.opens()).toBe(0);
  });

  it("with the mark, lists nothing and posts nothing while Add and pair is not pressed", async () => {
    const run = await pairing({ mark: true, hold: true });
    run.admissionGate.resolve();
    await until(() => run.directoryReads() > 0 && run.confirmReady());
    expect([run.events, run.posted, run.opens()]).toEqual([[], [], 0]);
    run.press();
    await until(() => run.posted.length === 1);
    expect(run.events.slice(0, 3)).toEqual(["pressed", "list Bearer access-acct-test", "admission Bearer access-acct-test"]);
  });

  it("with the mark, sends no PAIR when the stored sign-in changed while the admission was out, and asks again", async () => {
    const run = await marked({ switchAfterAdmission: true });
    await until(() => run.posted.length === 1 && run.confirmReady());
    expect(run.opens()).toBe(0);
  });

  it("with the mark, sends the link no more once the stored sign-in changed while it waited to send it again", async () => {
    const run = await timedMarked({ links: [retryAfter("2"), ok] });
    await run.armed(2_000, 1);
    await run.switchAccount();
    jest.advanceTimersByTime(2_000);
    await until(async () => await run.enrollment() === "failed");
    expect(run.sent).toHaveLength(1);
  });

  it("keeps a Forget that another tab makes as a marked re-pair's refusal is handled, and writes no older record over it", async () => {
    const run = await marked({ saved: true, forgetAtRestore: true, links: [unverified] });
    await until(() => run.current().state.kind === "failed");
    expect(await run.store.get(run.offer.server_id)).toBeUndefined();
  });

  it.each([["a re-pair", true], ["a new pairing", false]] as const)("handles a marked pairing's refusal that arrives after the end of its sessions (%s)", async (_kind, saved) => {
    const run = await marked({ saved, endRowBeforeAnswer: true, links: [unverified] });
    if (saved) {
      await until(() => run.apps() === 1);
      expect(await run.savedId()).toBe(OLDER_ID);
    } else {
      await until(() => run.current().state.kind === "failed");
      expect(run.failure()).toBe("unverified-device");
      expect(await run.store.get(run.offer.server_id)).toBeUndefined();
      expect(run.opens()).toBe(2);
    }
  });

  it.each([["marked", true], ["plain", false]] as const)("sends no link and opens nothing after a Cancel while the PAIR's record is read (%s code)", async (_kind, mark) => {
    const run = await pairing({ mark, listed: true, holdReadAfterPair: true });
    run.admissionGate.resolve();
    await run.readHeld;
    run.current().onCancel();
    run.releaseRead();
    await run.over();
    expect(run.sent).toEqual([]);
    expect(run.apps()).toBe(0);
  });

  it("with the mark, sends no link again and records nothing after a Cancel while a link waits to be sent again", async () => {
    const run = await timedMarked({ links: [retryAfter("2"), ok] });
    await run.armed(2_000, 1);
    const before = await run.enrollment();
    run.current().onCancel();
    jest.advanceTimersByTime(LINK_RETRY_MAX_MS);
    await run.over();
    expect(run.sent).toHaveLength(1);
    expect(run.apps()).toBe(0);
    expect(await run.enrollment()).toBe(before);
  });

  it.each([
    ["as the refused row's record is forgotten", { replaceAtForget: true }, true],
    ["as a re-pair's older record would be written back, when the end of its sessions came first", { saved: true, endRowBeforeAnswer: true, replaceAtRestore: true }, false],
    ["right after the PAIR when the refused row's record is forgotten", { replaceAfterPair: true }, true],
  ] as const)("keeps a newer pairing another tab saves %s", async (_what, options, checkFailure) => {
    const run = await marked({ ...options, links: [unverified] });
    await until(() => run.current().state.kind === "failed");
    if (checkFailure) expect(run.failure()).toBe("unverified-device");
    expect(await run.savedId()).toBe(REPLACED_ID);
  });

  it("says a connecting screen comes after approval only once the PC accepted the pairing", async () => {
    const run = await marked();
    await until(() => run.drawn().some((state) => state.kind === "connecting" && state.approved === true));
    const connecting = run.drawn().filter((state) => state.kind === "connecting");
    expect(connecting[0]).not.toHaveProperty("approved");
    expect(connecting.at(-1)).toMatchObject({ kind: "connecting", name: "Desk", approved: true });
    expect(run.pcEvents()[0]).toBe("pair");
  });

  it("with the mark, keeps the connecting screen and its Cancel while the first link waits for the time the PC named, and opens the PC once it passes", async () => {
    const run = await timedMarked({ links: [retryAfter("15"), ok] });
    await run.armed(LINK_RETRY_MAX_MS, 1);
    jest.advanceTimersByTime(ACCOUNT_STEPS_WAIT_MS);
    expect([run.apps(), run.current().state.kind]).toEqual([0, "connecting"]);
    await until(() => run.apps() === 1);
    expect(run.sent).toHaveLength(2);
  });

  it("with the mark, does not reload for a newer PC before a re-pair's first link is answered, and keeps the older record when that link is refused", async () => {
    const run = await marked({ saved: true, pcVersion: "1.1.0", links: [unverified] });
    await until(() => run.reloads() > 0 || run.apps() > 0);
    expect(run.sent).toHaveLength(1);
    expect(await run.savedId()).toBe(OLDER_ID);
  });

  it("with the mark, a pairing cancelled while its saved record was read leaves the next pairing's refusal its own: a Forget made meanwhile stands", async () => {
    const run = await marked({ saved: true, holdMarkedRead: true, holdFirstLink: true, links: [unverified] });
    await run.markedReadHeld;
    await run.store.remove(run.offer.server_id);
    const link = new URL(encodeOffer(run.offer, "https://app.ovis.sh"));
    Object.assign(window.location, { href: link.href, hash: link.hash });
    window.dispatchEvent(new Event("hashchange"));
    await until(run.confirmReady);
    run.press();
    await run.linkHeld;
    run.releaseMarkedRead();
    // fixed wait: one turn of the event loop, for whatever the first attempt still does after its read
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    run.releaseLink();
    await until(() => run.current().state.kind === "failed" || run.apps() > 0);
    expect([run.failure(), run.apps()]).toEqual(["unverified-device", 0]);
    expect(await run.store.get(run.offer.server_id)).toBeUndefined();
  });

  it("with the mark, ends the changed key's admission when the person cancels while it is out, and sends no link", async () => {
    const run = await marked({ keyChanges: true, holdSecondPost: true });
    await run.secondPostHeld;
    run.current().onCancel();
    expect(run.postSignal()?.aborted).toBe(true);
    run.releaseSecondPost();
    await run.over();
    expect(run.sent).toEqual([]);
    expect(run.apps()).toBe(0);
  });
});
