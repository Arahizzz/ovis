import { afterEach, expect, it, jest, spyOn } from "bun:test";
import { act } from "react";
import type { DeviceNotice } from "../../shared/account-devices-api.ts";
import { parseSafetyRecord, type BlockRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { LOCAL_MACHINE, type Machine } from "../../shared/machines.ts";
import { ACCOUNT_SIGN_OUT_EVENT, AccountService } from "../lib/account/service.ts";
import { ACCOUNT_SESSION_EVENT, indexedAccountStore, memoryAccountStore, newKey, type AccountKey, type AccountSession, type AccountStore } from "../lib/account/store.ts";
import { deviceNotice, DeviceNoticeWire } from "../lib/deviceNoticeWire.fixture.ts";
import { MachineSession, MachineSessionRegistry } from "../lib/machineSession.ts";
import { openPage, reactProps, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { HerdrSocket } from "../lib/ws.ts";
import { useAccountDeviceNotices } from "./AccountDeviceNotices.tsx";

function openNoticePage(...wires: DeviceNoticeWire[]): Page {
  const page = openPage();
  Object.defineProperty(page.window.document, "hasFocus", { configurable: true, value: () => true });
  page.stubGlobals({ WebSocket: noticeSockets(...wires) });
  return page;
}

const buttonsNamed = (root: HTMLElement, label: string) => [...root.querySelectorAll("button")].filter((button) => button.textContent === label);
const noticeButton = (root: HTMLElement, label: string) => {
  const button = buttonsNamed(root, label)[0];
  if (!button) throw new Error(`Missing button: ${label}`);
  return button;
};
const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const refused403 = () => Response.json({ error: { code: "signer_not_older", message: "x" } }, { status: 403 });
const unavailable503 = () => new Response(null, { status: 503 });

function spyStore(store: AccountStore, updateMany?: typeof store.updateMany) {
  return [
    spyOn(indexedAccountStore, "get").mockImplementation(store.get),
    spyOn(indexedAccountStore, "update").mockImplementation(store.update),
    spyOn(indexedAccountStore, "updateMany").mockImplementation(updateMany ?? store.updateMany),
  ];
}

// DOM click does not return the handler promise. Wait for the real signature before flushing its result.
async function pressNotMe(button: HTMLButtonElement): Promise<void> {
  const signed = Promise.withResolvers<ArrayBuffer>();
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const spy = spyOn(crypto.subtle, "sign").mockImplementation((...args) => {
    const result = sign(...args);
    signed.resolve(result);
    return result;
  });
  try {
    await act(async () => { button.click(); await signed.promise; });
  } finally { spy.mockRestore(); }
}

function noticeSockets(...wires: DeviceNoticeWire[]) {
  return class {
    constructor(url: string) {
      const route = new URL(url);
      route.searchParams.delete("receipt_resume_id"); // identifies the browser, not the destination PC
      const wire = wires.find((candidate) => candidate.url === route.href);
      if (!wire) throw new Error(`Unexpected WebSocket: ${url}`);
      return wire;
    }
  };
}

it.each([
  ["T51, T60: retry the exact signed block after a lost response", "lost response"],
  ["T51, T60: retry the exact signed block after a 503 after dismissal", "503 after dismissal"],
  ["T51, T60: retry the exact signed block after a wrong record ID", "wrong record ID"],
  ["T51, T60, T65: show unopened and flag-off roster PCs without posting to them", "roster"],
  ["T51, T60, T65: a flag-off route outranks an unopened route to the same PC listed after it", "roster twin after"],
  ["T51, T60, T65: a flag-off route outranks an unopened route to the same PC listed before it", "roster twin before"],
] as const)("%s", async (_title, failure) => {
  const showRoster = failure.startsWith("roster");
  const dismissWhilePending = failure === "503 after dismissal";
  const notice = deviceNotice({ key: (await newKey()).public_spki });
  const wire = new DeviceNoticeWire("ws://localhost/ws");
  const posted: BlockRecord[] = [];
  const pcPosts: string[] = [];
  const onPc: string[] = [];
  const started = Promise.withResolvers<void>();
  const pendingReply = Promise.withResolvers<Response>();
  const roster = [
    { id: "study", name: "Study", server_id: "b".repeat(32) },
    { id: "studio", name: "Studio", server_id: "c".repeat(32) },
    { id: "lab", name: "Lab", server_id: "d".repeat(32) },
  ] as const;
  const twin = { id: "lab-relay", name: "Lab", server_id: "d".repeat(32) };
  const machines: readonly Machine[] = [
    { id: LOCAL_MACHINE, name: "Desk", kind: "local", enabled: true, state: "connected", error: null, snapshot: null },
    ...(showRoster ? [
      ...(failure === "roster twin before" ? [twin] : []), ...roster,
      ...(failure === "roster twin after" ? [twin] : []), { id: "other", name: "Other", server_id: "e".repeat(32) },
    ].map((machine): Machine => ({ ...machine, kind: "relay", enabled: true, state: "connected", error: null, snapshot: null })) : []),
  ];
  const wires = new Map([
    [wire.url, wire],
    ...(["studio", "lab"] as const).map((id) => [`ws://localhost/ws?pc=${id}`, new DeviceNoticeWire(`ws://localhost/ws?pc=${id}`)] as const),
  ]);
  const session = { account: "acct", provider: "github", service: "https://account.example", sign_in_id: "test", access_token: "access", refresh_token: "refresh", expires_at: Date.now() + 3600_000 } as const;
  const store = memoryAccountStore();
  await store.set("session", session);
  await store.set("signin_key", { account: session.account, sign_in_id: session.sign_in_id, no: 1, key: await newKey() });
  const page = openNoticePage(...wires.values());
  const spies = [
    ...spyStore(store),
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url === `${session.service}/v1/pcs` && init?.method === "GET") {
        return Response.json({ pcs: showRoster ? [...roster, { id: "attic", name: "Attic", server_id: "f".repeat(32) }].map((row) => ({
          server_id: row.server_id, label: row.name, added_at: new Date(0).toISOString(), last_seen_at: null,
        })) : [] });
      }
      if (url === `${session.service}/v1/devices`) return Response.json({ methods_version: 0, devices: [] });
      if (url.startsWith("/api/machines/") && init?.method === "POST") {
        pcPosts.push(url);
        const record = parseSafetyRecord(JSON.parse(String(init.body)).records[0]);
        return Response.json({ receipts: [{ outcome: "applied", id: record.id, n: 2 }] });
      }
      expect(url).toBe(`${session.service}/v1/safety-records`);
      const record = parseSafetyRecord(JSON.parse(String(init?.body)).record);
      if (record.kind !== "block") throw new TypeError("Expected a block");
      posted.push(record);
      if (posted.length === 1) {
        started.resolve();
        if (failure === "503 after dismissal") return pendingReply.promise;
        if (failure === "wrong record ID") return Response.json({ id: "another-record" });
        if (failure === "lost response") throw new TypeError("The account response was lost");
      }
      return Response.json({ id: record.id });
    }, { preconnect: fetch.preconnect })),
    spyOn(wire, "send").mockImplementation((message) => {
      DeviceNoticeWire.prototype.send.call(wire, message);
      const outgoing = JSON.parse(message);
      if (outgoing.type !== "notice-answer") return;
      const record = parseSafetyRecord(outgoing.blocks[0]);
      onPc.push(record.id);
      wire.read({ type: "notice-answer-result", id: notice.id, receipts: [{ outcome: "applied", id: record.id, n: 2 }] });
    }),
  ];
  const socket = new HerdrSocket(wire.url);
  const machineSessions = new MachineSessionRegistry((id) => new MachineSession(id, {
    socket: id === LOCAL_MACHINE ? socket : new HerdrSocket(`ws://localhost/ws?pc=${id}`),
  }));
  function Probe() {
    return useAccountDeviceNotices({ machines, machineSessions, selectedMachineId: LOCAL_MACHINE, pageServerId: "a".repeat(32) }).notices;
  }
  try {
    machineSessions.get(LOCAL_MACHINE);
    if (showRoster) {
      for (const [id, capable] of [["studio", true], ["lab", false]] as const) {
        machineSessions.get(id).socket.connect();
        const connection = wires.get(`ws://localhost/ws?pc=${id}`)!;
        connection.open();
        if (capable) connection.snapshot(); else connection.snapshot([]);
      }
    }
    await page.render(<SettingsProvider><Probe /></SettingsProvider>);
    socket.connect();
    wire.open();
    await act(async () => { wire.snapshot(); wire.read({ type: "device-notice", notice }); });
    const root = page.container;
    const notMe = noticeButton(root, "Not me");
    if (showRoster) {
      await pressNotMe(notMe);
      expect(pcPosts).toEqual(["/api/machines/studio/account/records"]);
      const lines = [...root.querySelectorAll("li")].map((node) => node.textContent ?? "");
      expect(lines).toContain("Study: not reached; it applies the block at its next check");
      expect(lines).toContain("Lab: needs an Ovis update to block");
      expect(lines.filter((line) => line.startsWith("Lab:"))).toHaveLength(1);
      expect(lines).toContain("Attic: not reached; it applies the block at its next check");
      expect(lines.some((line) => line.startsWith("Other:"))).toBe(false);
      return;
    }
    if (dismissWhilePending) {
      await act(async () => { notMe.click(); await started.promise; });
      await act(async () => { page.one('button[aria-label="Dismiss"]').click(); });
      expect(root.querySelectorAll('[data-testid="device-notice"]')).toHaveLength(0);
      await act(async () => { pendingReply.resolve(unavailable503()); });
      expect(root.querySelectorAll('[data-testid="device-notice"]')).toHaveLength(0);
    } else {
      await pressNotMe(notMe);
      expect(root.querySelectorAll('[data-state="applied"]')).toHaveLength(1);
    }
    expect(root.querySelectorAll('[data-account-delivery="failed"]')).toHaveLength(1);

    // The PC already applied the block. Its decision and a disconnected notice feed must not drop the account retry.
    await act(async () => { wire.read({ type: "device-notice", notice: { ...notice, open: false } }); wire.close(); });
    await act(async () => { noticeButton(root, "Try again").click(); });

    const [pcRecordId] = onPc;
    if (pcRecordId === undefined) throw new TypeError("The PC did not receive a block");
    expect(posted.map((record) => record.id)).toEqual([pcRecordId, pcRecordId]);
    expect(posted[0]).toEqual(posted[1]);
    expect(onPc).toHaveLength(1);
    expect(root.querySelectorAll('[data-state="applied"]')).toHaveLength(dismissWhilePending ? 0 : 1);
    expect(root.querySelectorAll('[data-account-delivery="failed"]')).toHaveLength(0);
    expect(buttonsNamed(root, "Try again")[0]).toBeUndefined();
  } finally {
    await page.render(null);
    machineSessions.closeAll();
    await page.close();
    for (const spy of spies) spy.mockRestore();
  }
});

const itsMeMachines: readonly Machine[] = [
  { id: "local", name: "Desk", kind: "local", enabled: true, state: "connected", error: null, snapshot: null },
  { id: "lab", name: "Lab", kind: "relay", enabled: true, state: "connected", error: null, snapshot: null },
];
const itsMeSession = {
  service: "https://account.ovis.sh", account: "acct", provider: "github",
  access_token: "access", refresh_token: "refresh", sign_in_id: "this-sign-in",
} as const;

let itsMePage: Page | undefined;
let sessions: MachineSessionRegistry | undefined;

afterEach(async () => {
  jest.useRealTimers();
  await itsMePage?.render(null);
  sessions?.retainMachines(new Set());
  await itsMePage?.close();
  itsMePage = undefined;
  sessions = undefined;
  jest.restoreAllMocks();
});

async function setupItsMe({
  session = { ...itsMeSession, expires_at: Date.now() + 60_000 },
  admission = deviceNotice({ row: "new-phone" }),
  localOnly = false,
  seed = true,
}: {
  readonly session?: AccountSession;
  readonly admission?: ReturnType<typeof deviceNotice>;
  readonly localOnly?: boolean;
  readonly seed?: boolean;
} = {}) {
  jest.useFakeTimers();
  const desk = new DeviceNoticeWire("ws://localhost/ws?pc=desk");
  const lab = new DeviceNoticeWire("ws://localhost/ws?pc=lab");
  const view = itsMePage = openNoticePage(desk, lab);
  const store = memoryAccountStore();
  await store.set("session", session);
  if (!localOnly && session.sign_in_id !== undefined) {
    await store.set("signin_key", { account: session.account, sign_in_id: session.sign_in_id, no: 1, key: await newKey() });
  }
  spyOn(indexedAccountStore, "get").mockImplementation(store.get);
  const registry = new MachineSessionRegistry((id) => new MachineSession(id, { socket: new HerdrSocket(id === "local" ? desk.url : lab.url) }));
  sessions = registry;
  const machines = localOnly ? itsMeMachines.filter(({ id }) => id === "local") : itsMeMachines;
  for (const machine of machines) registry.get(machine.id).socket.connect();
  desk.open();
  if (!localOnly) lab.open();
  function Notices({ selected }: { selected: string }) {
    return useAccountDeviceNotices({ machines, machineSessions: registry, selectedMachineId: selected, pageServerId: undefined }).notices;
  }
  await view.render(<SettingsProvider><Notices selected="local" /></SettingsProvider>);
  const select = (selected: string) => view.render(<SettingsProvider><Notices selected={selected} /></SettingsProvider>);
  const actions = () => buttonsNamed(view.container, "It's me");
  const button = () => noticeButton(view.container, "It's me");
  const refusal = () => [...view.container.querySelectorAll("p")].filter((node) => node.textContent === "Desk did not accept It's me from this device.");
  const answers = (wire = desk) => wire.sent.filter(({ type }) => type === "notice-answer");
  const reopenOn = async (wire = desk) => {
    await act(async () => { wire.read({ type: "device-notice", notice: { ...admission, open: false } }); });
    await act(async () => { wire.read({ type: "device-notice", notice: admission }); });
  };
  if (seed) await act(async () => {
    desk.snapshot();
    desk.read({ type: "device-notice", notice: admission });
    if (!localOnly) { lab.snapshot(); lab.read({ type: "device-notice", notice: admission }); }
  });
  return { desk, lab, session, store, view, admission, select, actions, button, refusal, answers, reopenOn };
}

it("a device is never shown the notice of its own admission: one about this sign-in's key stays off, another key's shows", async () => {
  const { desk, store, view } = await setupItsMe({ seed: false });
  const own = (await store.get("signin_key"))!;
  const other = (await newKey()).public_spki;
  const shown = () => view.container.querySelectorAll('[data-testid="device-notice"]');
  await act(async () => { desk.snapshot(); desk.read({ type: "device-notice", notice: deviceNotice({ row: "phone-joined-row", key: own.key.public_spki }) }); });
  expect(shown()).toHaveLength(0);
  await act(async () => { desk.read({ type: "device-notice", notice: deviceNotice({ id: "b".repeat(32), seq: 2, row: "tablet", key: other }) }); });
  expect(shown()).toHaveLength(1);
});

it("keeps the admission visible without It's me while a listed key needs Allow", async () => {
  const { view, actions } = await setupItsMe({ admission: deviceNotice({ row: "waiting-phone", approval_required: true }) });
  expect(view.container.querySelectorAll('[data-testid="device-notice"]')).toHaveLength(1);
  expect(actions()).toHaveLength(0);
});

it("T53, T57: It's me uses only the admission PC's socket and retries only until that PC confirms", async () => {
  const fetched = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(null, { status: 500 }), { preconnect: fetch.preconnect }));
  const { desk, lab, view, admission, select, actions, answers } = await setupItsMe({ seed: false });
  const confirmation = deviceNotice({ ...admission, id: "b".repeat(32), seq: 2, kind: "confirm", how: "its_me", open: false });
  const answer = { type: "notice-answer", id: admission.id, answer: "its_me" };

  await act(async () => { desk.snapshot(); lab.snapshot(); desk.read({ type: "device-notice", notice: deviceNotice({ ...admission, account: "another-account" }) }); });
  expect(actions()).toHaveLength(0);
  await act(async () => { desk.read({ type: "device-notice", notice: admission }); });
  expect(actions()).toHaveLength(1);
  const [button] = actions();
  await act(async () => { button!.click(); });
  expect(button!.disabled).toBe(true);
  expect(answers(desk)).toEqual([answer]);
  // away to Lab and back while it is out: still one answer out for this PC's notice
  await select("lab");
  await select("local");
  const [again] = actions();
  expect(again).not.toBe(button);
  expect(again!.disabled).toBe(true);
  const notMe = noticeButton(view.container, "Not me");
  expect(notMe.disabled).toBe(true);
  await act(async () => { again!.click(); notMe.click(); });
  for (const action of [again!, notMe]) {
    const { onClick } = reactProps(action);
    if (typeof onClick !== "function") throw new Error("Missing notice click handler");
    await act(async () => { await onClick(); });
  }
  expect(answers(desk)).toEqual([answer]);
  expect(answers(lab)).toEqual([]);
  await act(async () => { lab.read({ type: "device-notice", notice: confirmation }); jest.advanceTimersByTime(5_000); });
  expect(answers(desk)).toEqual([answer, answer]);
  expect(answers(lab)).toEqual([]);
  await act(async () => { desk.read({ type: "device-notice", notice: confirmation }); });
  expect(actions()).toHaveLength(0);
  await advance(10_000);
  expect(answers(desk)).toEqual([answer, answer]);
  expect(fetched.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("records"))).toEqual([]);
});

it.each([
  ["a confirm for another admission on the same PC leaves it waiting, and it is sent once more", "other", 2],
  ["a confirm on the first try sends it no second time", "first", 1],
] as const)("T53, P15: %s; no attempt goes to a records route", async (_name, reply, sentTimes) => {
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(null, { status: 500 }), { preconnect: fetch.preconnect }));
  const { desk, view, admission, button: findButton, answers } = await setupItsMe({ localOnly: true });
  const confirm = deviceNotice({ ...admission, id: "b".repeat(32), seq: 2, kind: "confirm", how: "its_me", open: false, ...(reply === "other" ? { row: "another-phone" } : {}) });
  const button = findButton();
  await act(async () => { button.click(); });
  await act(async () => { desk.read({ type: "device-notice", notice: confirm }); });
  await advance(5_000);
  await advance(5_000);
  expect(answers()).toHaveLength(sentTimes);
  expect(view.container.querySelectorAll('[data-testid="device-notice"]')).toHaveLength(reply === "other" ? 1 : 0);
  if (reply === "other") expect(button.disabled).toBe(false);
});

it("T53: an It's me refusal survives switching PCs and clears on the next press", async () => {
  const { desk, view, admission, select, button, refusal, answers } = await setupItsMe();
  const notMe = () => noticeButton(view.container, "Not me");
  await act(async () => { button().click(); });
  expect(refusal()).toHaveLength(0);
  expect(notMe().disabled).toBe(true);
  await advance(5_000);
  expect(answers()).toHaveLength(2);
  expect(refusal()).toHaveLength(0);
  await select("lab");
  await advance(5_000);
  expect(button().disabled).toBe(false);
  expect(view.container.querySelectorAll('[class="settings-hint its-me-refused"]')).toHaveLength(0);
  await select("local");
  expect(refusal()).toHaveLength(1);
  expect(button().disabled).toBe(false);
  expect(notMe().disabled).toBe(false);
  await act(async () => { button().click(); });
  expect(refusal()).toHaveLength(0);
  expect(answers()).toHaveLength(3);
  await act(async () => { desk.read({ type: "device-notice", notice: { ...admission, open: false } }); });
  await advance(5_000);
  await advance(5_000);
  expect(refusal()).toHaveLength(0);
  expect(buttonsNamed(view.container, "It's me")).toHaveLength(0);
});

it.each([
  ["a sign-out and a sign-in to the same account after the refusal", "after"],
  ["a new sign-in that began while the request still waited", "during"],
] as const)("T53: an It's me refusal belongs to its sign-in: %s shows none", async (_name, when) => {
  const { session, store, button, refusal } = await setupItsMe();
  const signInAgain = async () => {
    await store.set("session", { ...session, refresh_token: "refresh-2", sign_in_id: "a-later-sign-in" });
    itsMePage?.window.dispatchEvent(new itsMePage.window.Event(ACCOUNT_SIGN_OUT_EVENT));
  };
  await act(async () => { button().click(); });
  await advance(5_000);
  if (when === "during") await act(signInAgain);
  await advance(5_000);
  if (when === "after") { expect(refusal()).toHaveLength(1); await act(signInAgain); }
  expect(refusal()).toHaveLength(0);
});

it.each([
  ["S2P-6: a refusal goes with its notice even while another PC is shown: the same id opened again shows none", true],
  ["S2P-6: an It's me still out when its notice closes records no refusal, also once the same id opens again", false],
] as const)("%s", async (_title, waitBeforeSwitch) => {
  const { select, button, refusal, reopenOn } = await setupItsMe();
  await act(async () => { button().click(); });
  await advance(5_000);
  if (waitBeforeSwitch) { await advance(5_000); expect(refusal()).toHaveLength(1); }
  await select("lab");
  await reopenOn();
  if (!waitBeforeSwitch) await advance(5_000);
  await select("local");
  expect(refusal()).toHaveLength(0);
});

it("S2P-7: reopening offscreen releases the old press without letting it unlock the new press", async () => {
  const { desk, lab, admission, select, button, view, answers, reopenOn } = await setupItsMe();
  const answer = { type: "notice-answer", id: admission.id, answer: "its_me" };
  await act(async () => { button().click(); });
  expect(answers()).toEqual([answer]);
  await advance(1_000);
  await select("lab");
  await reopenOn();
  await select("local");
  expect(button().disabled).toBe(false);
  await act(async () => { button().click(); });
  expect(answers()).toEqual([answer, answer]);
  // Only the first press's deadline has passed. The second press still owns the lock.
  await advance(4_000);
  expect(button().disabled).toBe(true);
  expect(answers()).toEqual([answer, answer]);
  expect(answers(lab)).toEqual([]);
  const confirmation = deviceNotice({ ...admission, id: "b".repeat(32), seq: 2, kind: "confirm", how: "its_me", open: false });
  await act(async () => { desk.read({ type: "device-notice", notice: confirmation }); });
  expect(view.container.querySelectorAll('[data-testid="device-notice"]')).toHaveLength(0);
});

it("S2P-7: a closed press sends no retry, even after its notice reopens", async () => {
  const { button, answers, reopenOn } = await setupItsMe();
  await act(async () => { button().click(); });
  expect(answers()).toHaveLength(1);
  await reopenOn();
  await advance(5_000);
  expect(answers()).toHaveLength(1);
});

it.each([
  ["S2P-8: a close and reopen in one render batch drops the old refusal", "batched", "a".repeat(32)],
  ["S2P-L3: closing a notice with a colon in its ID drops only that notice's refusal", "separate", "admission:phone"],
] as const)("%s", async (_title, delivery, id) => {
  const { desk, lab, admission, select, button, refusal, reopenOn } = await setupItsMe({ admission: deviceNotice({ id, row: "new-phone" }) });
  await act(async () => { button().click(); });
  await advance(5_000);
  await advance(5_000);
  expect(refusal()).toHaveLength(1);
  await select("lab");
  expect(button().disabled).toBe(false);
  if (delivery === "separate") { await act(async () => { button().click(); }); expect(button().disabled).toBe(true); }
  if (delivery === "batched") {
    await act(async () => {
      desk.read({ type: "device-notice", notice: { ...admission, open: false } });
      desk.read({ type: "device-notice", notice: admission });
    });
  } else {
    await reopenOn();
    expect(button().disabled).toBe(true);
    const confirmation = deviceNotice({ ...admission, id: "b".repeat(32), seq: 2, kind: "confirm", how: "its_me", open: false });
    await act(async () => { lab.read({ type: "device-notice", notice: confirmation }); });
  }
  await select("local");
  expect(refusal()).toHaveLength(0);
  expect(button().disabled).toBe(false);
});

it("S2P-9, T53: replacing the sign-in ID before the first timeout prevents a resend with the same refresh token", async () => {
  const { session, store, button, refusal, answers } = await setupItsMe();
  await act(async () => { button().click(); });
  expect(answers()).toHaveLength(1);
  await act(async () => { await store.set("session", { ...session, sign_in_id: "a-later-sign-in" }); });
  await advance(5_000);
  expect(answers()).toHaveLength(1);
  expect(button().disabled).toBe(false);
  expect(refusal()).toHaveLength(0);
});

it.each([
  ["a different sign-in ID with the same refresh token", { ...itsMeSession }, { ...itsMeSession, sign_in_id: "a-later-sign-in" }, 2],
  ["neither a sign-in ID nor a refresh token", { service: itsMeSession.service, account: itsMeSession.account, provider: itsMeSession.provider, access_token: "access", refresh_token: "" }, undefined, 1],
] as const)("S2P-L2, S2P-9: records no refusal for %s", async (_name, initial, replacement, sent) => {
  const expires_at = Date.now() + 60_000;
  const { session, store, button, refusal, answers } = await setupItsMe({ session: { ...initial, expires_at } });
  await act(async () => { button().click(); });
  await advance(5_000);
  expect(answers()).toHaveLength(sent);
  if (replacement !== undefined) await act(async () => {
    await store.set("session", { ...replacement, expires_at });
    itsMePage?.window.dispatchEvent(new itsMePage.window.Event(ACCOUNT_SIGN_OUT_EVENT));
  });
  await advance(5_000);
  expect(button().disabled).toBe(false);
  if (replacement !== undefined) await act(async () => {
    await store.set("session", session);
    itsMePage?.window.dispatchEvent(new itsMePage.window.Event(ACCOUNT_SIGN_OUT_EVENT));
  });
  expect(refusal()).toHaveLength(0);
});

type NotMeOptions = {
  service: (record: BlockRecord) => Response | Promise<Response>;
  capable?: boolean;
  holdStore?: Promise<void>;
  failStore?: boolean;
  token?: () => Response | Promise<Response>;
  drawn?: boolean;
  own?: AccountKey;
  notice?: DeviceNotice;
  devices?: () => Response | Promise<Response>;
};

async function withNotMePage<T>(options: NotMeOptions, fn: (ctx: Awaited<ReturnType<typeof createNotMePage>>) => Promise<T>): Promise<T> {
  const ctx = await createNotMePage(options);
  try { return await fn(ctx); } finally { await ctx.restore(); }
}

async function createNotMePage(options: NotMeOptions) {
  const session = { account: "acct", provider: "github", service: "https://account.example", sign_in_id: "test", access_token: "access", refresh_token: "refresh", expires_at: options.token === undefined ? Date.now() + 3600_000 : Date.now() } as const;
  const notice = options.notice ?? deviceNotice({ key: (await newKey()).public_spki });
  const wire = new DeviceNoticeWire("ws://localhost/ws");
  const store = memoryAccountStore();
  await store.set("session", session);
  await store.set("signin_key", { account: session.account, sign_in_id: session.sign_in_id, no: 1, key: options.own ?? await newKey() });
  const page = openNoticePage(wire);
  const order: string[] = [];
  const spies = [
    ...spyStore(store, async (names, change) => {
      const keeping = (names as readonly string[]).includes("unsent_blocks");
      if (keeping && options.failStore === true) throw new DOMException("full", "QuotaExceededError");
      if (keeping && options.holdStore !== undefined) await options.holdStore;
      await store.updateMany(names, change);
      if (keeping) order.push("stored");
    }),
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url === `${session.service}/v1/pcs`) return Response.json({ pcs: [] });
      if (url === `${session.service}/v1/devices`) return options.devices?.() ?? Response.json({ methods_version: 0, devices: [] });
      if (url === `${session.service}/v1/token` && options.token !== undefined) { order.push("token"); return options.token(); }
      expect(url).toBe(`${session.service}/v1/safety-records`);
      const record = parseSafetyRecord(JSON.parse(String(init?.body)).record) as BlockRecord;
      order.push(`service ${record.id}`);
      return options.service(record);
    }, { preconnect: fetch.preconnect })),
    spyOn(wire, "send").mockImplementation((message) => {
      DeviceNoticeWire.prototype.send.call(wire, message);
      const outgoing = JSON.parse(message);
      if (outgoing.type !== "notice-answer") return;
      const record = parseSafetyRecord(outgoing.blocks[0]);
      order.push(`pc ${record.id}`);
      wire.read({ type: "notice-answer-result", id: notice.id, receipts: [{ outcome: "applied", id: record.id, n: 2 }] });
    }),
  ];
  const machines: readonly Machine[] = [{ id: LOCAL_MACHINE, name: "Desk", kind: "local", enabled: true, state: "connected", error: null, snapshot: null }];
  let registry: MachineSessionRegistry | undefined;
  let live: HerdrSocket | undefined;
  const mount = async () => {
    const socket = new HerdrSocket(wire.url);
    live = socket;
    registry = new MachineSessionRegistry(() => new MachineSession(LOCAL_MACHINE, { socket }));
    const sessions = registry;
    function Probe() {
      const drawn = useAccountDeviceNotices({ machines, machineSessions: sessions, selectedMachineId: LOCAL_MACHINE, pageServerId: "a".repeat(32) });
      return options.drawn === false ? null : drawn.notices;
    }
    sessions.get(LOCAL_MACHINE);
    await page.render(<SettingsProvider><Probe /></SettingsProvider>);
    socket.connect();
    wire.readyState = 0;
    await act(async () => { wire.open(); if (options.capable === false) wire.snapshot([]); else wire.snapshot(); });
  };
  const unmount = async () => { await page.render(null); registry?.closeAll(); };
  const remount = async () => { await unmount(); await mount(); };
  const root = () => page.container;
  const button = (label: string) => buttonsNamed(root(), label)[0];
  const deliverAndPressNotMe = async () => {
    await mount();
    await act(async () => { wire.read({ type: "device-notice", notice }); });
    await pressNotMe(noticeButton(root(), "Not me"));
  };
  const failedCount = () => root().querySelectorAll('[data-account-delivery="failed"]').length;
  const servicePosts = (id?: string) => order.filter((step) => id === undefined ? step.startsWith("service ") : step === `service ${id}`);
  const firstRecordId = () => order.find((step) => step.startsWith("service "))?.slice("service ".length);
  const unsentKeys = async () => Object.keys(await store.get("unsent_blocks") ?? {});
  const dispatch = (name: string) => act(async () => { page.window.dispatchEvent(new page.window.Event(name)); });
  const signOut = (clearUnsent = false) => act(async () => {
    await store.set("session", undefined);
    if (clearUnsent) await store.set("unsent_blocks", undefined);
    page.window.dispatchEvent(new page.window.Event(ACCOUNT_SIGN_OUT_EVENT));
  });
  const signInAs = async (overrides: Partial<AccountSession>) => {
    await act(async () => {
      await store.set("session", { ...session, ...overrides });
      page.window.dispatchEvent(new page.window.Event(ACCOUNT_SESSION_EVENT));
    });
    await act(async () => {});
  };
  const restore = async () => {
    await unmount();
    await page.close();
    for (const spy of spies) spy.mockRestore();
  };
  return {
    store, session, notice, wire, page, order, socket: () => live,
    mount, unmount, remount, root, button, restore, deliverAndPressNotMe,
    failedCount, servicePosts, firstRecordId, unsentKeys, dispatch, signOut, signInAs,
    setCapable: (on: boolean) => { options.capable = on; },
  };
}

it("S32-1, T51: the signed block is stored before it goes to any PC or the service; a reload sends it again with the same id", async () => {
  const stored = Promise.withResolvers<void>();
  let answer = 503;
  await withNotMePage({ holdStore: stored.promise, service: (record) => answer === 200 ? Response.json({ id: record.id }) : new Response(null, { status: answer }) }, async (p) => {
    await p.deliverAndPressNotMe();
    expect(p.order).toEqual([]);
    await act(async () => { stored.resolve(); });
    expect(p.order[0]).toBe("stored");
    const id = p.firstRecordId();
    expect(p.order.filter((step) => step.startsWith("pc ") || step.startsWith("service ")).every((step) => step.endsWith(id ?? "?"))).toBe(true);
    await p.unmount();
    answer = 200;
    await p.mount();
    expect(p.servicePosts(id)).toHaveLength(2);
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("S32-1: while no PC here offers the account release, a reload sends nothing and keeps the queue", async () => {
  await withNotMePage({ service: unavailable503 }, async (p) => {
    await p.deliverAndPressNotMe();
    const before = p.order.length;
    await p.unmount();
    p.setCapable(false);
    await p.mount();
    expect(p.order.slice(before).filter((step) => step.startsWith("service "))).toEqual([]);
    expect(p.failedCount()).toBe(0);
    expect(await p.unsentKeys()).toHaveLength(1);
  });
});

it("S32-1: signing out takes the unsent line and its Try again away", async () => {
  await withNotMePage({ service: unavailable503 }, async (p) => {
    await p.deliverAndPressNotMe();
    await p.remount();
    expect(p.button("Try again")).toBeDefined();
    await p.dispatch(ACCOUNT_SIGN_OUT_EVENT);
    expect(p.button("Try again")).toBeUndefined();
  });
});

it("S32-1: a final refusal from the service shows the line with no Try again, and leaves the queue only when its owner presses OK", async () => {
  await withNotMePage({ service: refused403 }, async (p) => {
    await p.deliverAndPressNotMe();
    expect(p.failedCount()).toBe(1);
    expect(p.button("Try again")).toBeUndefined();
    expect(Object.values(await p.store.get("unsent_blocks") ?? {}).map((entry) => entry.refused)).toEqual([true]);
    await act(async () => { p.button("OK")!.click(); });
    expect(p.failedCount()).toBe(0);
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("F6: Not me claims the account's number of the device, not the PC's own admission number, so the account service keeps the block too", async () => {
  const fake = new FakeAccountService();
  fake.opensAll = true;
  const keys = await Promise.all([newKey(), newKey(), newKey(), newKey()]);
  const tokens = keys.map(() => fake.issueToken("acct"));
  expect(keys.map((key, at) => fake.registerSessionKey(tokens[at]!, key.public_spki, `Device ${at + 1}`))).toEqual([1, 2, 3, 4]);
  const asFirst = (path: string, init: RequestInit = {}) => fake.fetch(new Request(`https://account.example${path}`, {
    ...init, headers: { "content-type": "application/json", authorization: `Bearer ${tokens[0]}` },
  }));
  const delivered = Promise.withResolvers<Response>();
  await withNotMePage({
    own: keys[0], notice: deviceNotice({ key: keys[3]!.public_spki, no: 5 }),
    devices: () => asFirst("/v1/devices"),
    service: (record) => { const answer = asFirst("/v1/safety-records", { method: "POST", body: JSON.stringify({ record }) }); delivered.resolve(answer); return answer; },
  }, async (p) => {
    await p.deliverAndPressNotMe();
    await act(async () => { await delivered.promise; });
    expect(p.root().querySelectorAll('[data-state="applied"]')).toHaveLength(1);
    expect(p.failedCount()).toBe(0);
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
    const rows = (await (await asFirst("/v1/devices")).json() as { devices: { no: number; removed: boolean }[] }).devices;
    expect(rows.map((row) => [row.no, row.removed])).toEqual([[1, false], [2, false], [3, false], [4, true]]);
  });
});

it("S32-1: a refused token refresh is no refusal of the block: it stays stored and Try again stays", async () => {
  await withNotMePage({ token: () => Response.json({ error: { code: "forbidden", message: "x" } }, { status: 403 }), service: (record) => Response.json({ id: record.id }) }, async (p) => {
    await p.deliverAndPressNotMe();
    expect(p.servicePosts()).toEqual([]);
    expect(p.order).toContain("token");
    expect(p.button("Try again")).toBeDefined();
    expect(await p.unsentKeys()).toHaveLength(1);
  });
});

it("S32-1: a final refusal answered after a sign-out is shown at the next sign-in to that account, and leaves only on its OK", async () => {
  let first = true;
  const held = Promise.withResolvers<Response>();
  await withNotMePage({ service: () => { if (first) { first = false; return unavailable503(); } return held.promise; } }, async (p) => {
    await p.deliverAndPressNotMe();
    await p.remount();
    await p.signOut();
    await act(async () => { held.resolve(refused403()); await held.promise; });
    expect(p.failedCount()).toBe(0);
    expect(Object.values(await p.store.get("unsent_blocks") ?? {}).map((entry) => entry.refused)).toEqual([true]);
    await p.signInAs({ sign_in_id: "a-later-sign-in" });
    expect(p.failedCount()).toBe(1);
    expect(p.button("Try again")).toBeUndefined();
    expect(await p.unsentKeys()).toHaveLength(1);
    await act(async () => { p.button("OK")!.click(); });
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("S32-1: a final refusal the page never draws (the App behind its access gate) stays in the store", async () => {
  await withNotMePage({ drawn: false, service: refused403 }, async (p) => {
    await p.store.set("unsent_blocks", { r1: { account: p.session.account, sign_in_id: p.session.sign_in_id, records: [{ id: "r1" } as unknown as BlockRecord], refused: true } });
    await p.mount();
    await act(async () => {});
    expect(await p.unsentKeys()).toEqual(["r1"]);
  });
});

it("S32-1: a final refusal drawn on a seen page stays queued until its owner presses OK", async () => {
  await withNotMePage({ service: refused403 }, async (p) => {
    await p.store.set("unsent_blocks", { r1: { account: p.session.account, sign_in_id: p.session.sign_in_id, records: [{ id: "r1" } as unknown as BlockRecord], refused: true } });
    await p.mount();
    await act(async () => {});
    expect(p.failedCount()).toBe(1);
    await act(async () => { p.page.window.document.dispatchEvent(new p.page.window.Event("visibilitychange")); });
    expect(await p.unsentKeys()).toEqual(["r1"]);
    await act(async () => { p.button("OK")!.click(); });
    expect(p.failedCount()).toBe(0);
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("S32-1: Try again asks again right before the record goes out, after a token refresh", async () => {
  const fresh = () => Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600, account: "acct", provider: "github" });
  let hold: { asked: ReturnType<typeof Promise.withResolvers<void>>; answer: ReturnType<typeof Promise.withResolvers<Response>> } | undefined;
  await withNotMePage({
    service: unavailable503,
    token: () => { if (hold === undefined) return fresh(); hold.asked.resolve(); return hold.answer.promise; },
  }, async (p) => {
    await p.deliverAndPressNotMe();
    const retry = noticeButton(p.root(), "Try again");
    await p.store.update("session", (current) => current === undefined ? undefined : { ...current, expires_at: Date.now() });
    const posts = p.servicePosts().length;
    const held = { asked: Promise.withResolvers<void>(), answer: Promise.withResolvers<Response>() };
    hold = held;
    await act(async () => {
      retry.click();
      await held.asked.promise;
      p.wire.snapshot([]);
      held.answer.resolve(fresh());
    });
    expect(p.servicePosts()).toHaveLength(posts);
    expect(await p.unsentKeys()).toHaveLength(1);
  });
});

it("S32-1: a sign-in again to the same account on the open page sends the waiting block, with the same id", async () => {
  let answer = 503;
  await withNotMePage({ service: (record) => answer === 200 ? Response.json({ id: record.id }) : new Response(null, { status: answer }) }, async (p) => {
    await p.deliverAndPressNotMe();
    const id = p.firstRecordId();
    await p.signOut();
    answer = 200;
    await p.signInAs({ sign_in_id: "a-later-sign-in" });
    expect(p.servicePosts(id)).toHaveLength(2);
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("S32-1: another account signed in on the open page (no sign-out event: its sign-in simply ended) never sees the waiting line", async () => {
  await withNotMePage({ service: unavailable503 }, async (p) => {
    await p.deliverAndPressNotMe();
    await p.remount();
    expect(p.button("Try again")).toBeDefined();
    await p.signInAs({ account: "another-account", sign_in_id: "b" });
    expect(p.button("Try again")).toBeUndefined();
    expect(p.failedCount()).toBe(0);
  });
});

it.each([
  ["Try again on the press's own line sends nothing once no PC offers the account release", "withdrawn"],
  ["once the PC withdrew the account release, Try again sends nothing, also after the PC disconnects", "disconnected"],
  ["an explicit withdrawal holds through a reconnect that has listed nothing yet", "reconnected"],
] as const)("S32-1: %s", async (_title, state) => {
  await withNotMePage({ service: unavailable503 }, async (p) => {
    await p.deliverAndPressNotMe();
    const retry = noticeButton(p.root(), "Try again");
    const posts = p.servicePosts().length;
    await act(async () => { p.wire.snapshot([]); });
    if (state !== "withdrawn") await act(async () => { p.wire.close(); });
    if (state === "reconnected") await act(async () => { p.socket()?.connect(); p.wire.readyState = 0; p.wire.open(); });
    await act(async () => { retry.click(); });
    expect(p.servicePosts()).toHaveLength(posts);
    expect(await p.unsentKeys()).toHaveLength(1);
  });
});

it("S32-1: a final refusal met on an in-session Try again keeps the line once, with no Try again", async () => {
  let answer: Response = unavailable503();
  await withNotMePage({ service: () => answer }, async (p) => {
    await p.deliverAndPressNotMe();
    const retry = noticeButton(p.root(), "Try again");
    answer = refused403();
    await act(async () => { retry.click(); });
    expect(p.failedCount()).toBe(1);
    expect(p.button("Try again")).toBeUndefined();
    expect(await p.unsentKeys()).toHaveLength(1);
    await act(async () => { p.button("OK")!.click(); });
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("S32-2 (kept): an earlier sign-in's unsent block is not dropped by this sign-in's load", async () => {
  await withNotMePage({ service: (record) => Response.json({ id: record.id }) }, async (p) => {
    await p.store.set("unsent_blocks", { old: { account: p.session.account, sign_in_id: "earlier", records: [{ id: "old" } as unknown as BlockRecord] } });
    await p.mount();
    expect(await p.unsentKeys()).toEqual(["old"]);
  });
});

it("S32-1: a block this browser could not store is not sent: it says so and offers Try again", async () => {
  await withNotMePage({ failStore: true, service: (record) => Response.json({ id: record.id }) }, async (p) => {
    await p.deliverAndPressNotMe();
    expect(p.order.filter((step) => step.startsWith("pc ") || step.startsWith("service "))).toEqual([]);
    expect([...p.root().querySelectorAll("p")].filter((node) => node.textContent?.includes("The block was not sent. Try again."))).toHaveLength(1);
    expect(p.button("Try again")).toBeDefined();
  });
});

it("S32-1: a replay that answers after sign-out brings no line and no entry back", async () => {
  const answer = Promise.withResolvers<Response>();
  let first = true;
  await withNotMePage({ service: () => { if (first) { first = false; return unavailable503(); } return answer.promise; } }, async (p) => {
    await p.deliverAndPressNotMe();
    await p.remount();
    await p.signOut(true);
    await act(async () => { answer.resolve(unavailable503()); await answer.promise; });
    expect(p.failedCount()).toBe(0);
    expect(await p.store.get("unsent_blocks")).toBeUndefined();
  });
});

it("S32-1: a final refusal on a Try again after the notice was dismissed is still said once", async () => {
  let status = 503;
  await withNotMePage({ service: () => Response.json({ error: { code: status === 403 ? "signer_not_older" : "unavailable", message: "x" } }, { status }) }, async (p) => {
    await p.deliverAndPressNotMe();
    await act(async () => { p.page.one('button[aria-label="Dismiss"]').click(); });
    status = 403;
    await act(async () => { p.button("Try again")!.click(); });
    expect(p.failedCount()).toBe(1);
    expect(p.button("Try again")).toBeUndefined();
  });
});

it("S32-1: when the PC stops offering the account release, the unsent line and its Try again go", async () => {
  await withNotMePage({ service: unavailable503 }, async (p) => {
    await p.deliverAndPressNotMe();
    await p.remount();
    expect(p.button("Try again")).toBeDefined();
    await act(async () => { p.wire.snapshot([]); });
    expect(p.button("Try again")).toBeUndefined();
    expect(p.failedCount()).toBe(0);
  });
});

it.each([
  ["a later sign-in to the same account sends it again with the same id", "same", 2],
  ["another account signed in on this browser never sends it", "other", 1],
] as const)("S32-1: after a sign-out, %s", async (_name, who, posts) => {
  let answer = 503;
  await withNotMePage({ service: (record) => answer === 200 ? Response.json({ id: record.id }) : new Response(null, { status: answer }) }, async (p) => {
    await p.deliverAndPressNotMe();
    const id = p.firstRecordId();
    await p.unmount();
    const before = (await p.store.get("session"))!;
    await new AccountService({ store: p.store, fetch: (async () => Response.json({})) as unknown as typeof fetch }).signOut();
    await p.store.set("session", { ...before, sign_in_id: "a-later-sign-in", ...(who === "other" ? { account: "another-account" } : {}) });
    answer = 200;
    await p.mount();
    expect(p.servicePosts(id)).toHaveLength(posts);
    expect(await p.unsentKeys()).toEqual(who === "same" ? [] : [id ?? "?"]);
  });
});
