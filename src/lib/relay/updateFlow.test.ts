import { afterEach, describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { MuxProtocolError, RELAY_PROTOCOL } from "../../../shared/relay-mux.ts";
import { encodeOffer, type RelayOffer } from "../../../shared/relay-offer.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { memoryStorage, stubGlobals } from "../test-helpers.ts";
import { getTransport, nativeTransport, setTransport } from "../transport.ts";
import { observedVersionOf, type RelayDevice, type RelayDeviceStore, type SavedDevice, type ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { forgetSavedPc, mountRelayShell, type RelayShellMount } from "./shell.tsx";
import type { Attempt, RelayShellState } from "./shellState.ts";
import { RelayTransport } from "./transport.ts";
import { createUpdateFlow, loadObservedVersions, observedVersions } from "./updateFlow.ts";

const ID = "12".repeat(16);
const BASE_OFFER: RelayOffer = { v: 1, server_id: ID, server_public_key: "unused", relay: "wss://relay.ovis.sh" };
const drain = async (turns = 500): Promise<void> => { for (let i = 0; i < turns; i++) await Promise.resolve(); };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  setTransport(nativeTransport);
});

function webStorage(extra: Record<string, unknown> = {}) {
  const local = memoryStorage(), session = memoryStorage();
  cleanups.push(stubGlobals({ localStorage: local, sessionStorage: session, ...extra }));
  return { local, session };
}

function memoryStore(devices = new Map<string, RelayDevice>()): ShellDeviceStore {
  return {
    get: async (id) => devices.get(id), list: async () => [...devices.values()],
    remove: async (id) => { devices.delete(id); },
    removeRow: async (id, row) => { if (devices.get(id)?.device_id !== row) return false; devices.delete(id); return true; },
    update: async (id, change) => { const next = change(devices.get(id)); devices.set(id, next); return next; },
  };
}

async function savedDevice(serverId: string): Promise<RelayDevice> {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { server_id: serverId, server_public_key: "unused", relay: "wss://relay.ovis.sh", device_id: "paired", private_key: key.privateKey, public_spki: "fixture", label: "Phone" };
}

function fakeTransport(
  offer: RelayOffer,
  serverInfo: { version: string; minSupportedClient?: string },
  opts: { onFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>; onClose?: () => void } = {},
) {
  class Admitted extends RelayTransport {
    info = { ...serverInfo };
    override get server() { return { ...this.info, relayProtocol: RELAY_PROTOCOL }; }
    override async fetch(input: RequestInfo | URL, init?: RequestInit) { return opts.onFetch ? opts.onFetch(input, init) : Response.json({ managed: false }); }
    override close() { opts.onClose?.(); super.close(); }
  }
  const t = new Admitted(offer);
  cleanups.push(() => t.close());
  return t;
}

it("keeps a PC's admitted version in its saved record across a reload, never in web storage", async () => {
  const { local, session } = webStorage();
  const store = memoryStore(new Map([[ID, await savedDevice(ID)]]));
  const opened = fakeTransport(BASE_OFFER, { version: "0.0.1" });
  const states: RelayShellState[] = [];
  const flow = createUpdateFlow("1.0.0", { show: (s) => states.push(s), accepted() {}, reload: async () => {}, failed: async (e) => { throw e; } }, store);
  cleanups.push(() => flow.cancel());
  const attempt: Attempt = { offer: BASE_OFFER, code: false, paired: true };
  await flow.admit(opened, attempt);
  expect(observedVersions().get(ID)).toEqual({ version: "0.0.1", outdated: true });
  expect(states.at(-1)).toMatchObject({ kind: "outdated", update: { phase: "manual" } });
  await loadObservedVersions(memoryStore());
  expect(observedVersions().size).toBe(0);
  await loadObservedVersions(store);
  expect(observedVersions().get(ID)).toEqual({ version: "0.0.1", outdated: true });
  opened.info.version = "1.0.0";
  await flow.admit(opened, attempt);
  await loadObservedVersions(store);
  expect(observedVersions().get(ID)).toEqual({ version: "1.0.0", outdated: false });
  expect([local.length, session.length]).toEqual([0, 0]);
});

it("moves an old web-storage version record into the saved PCs once and deletes it", async () => {
  const { local, session } = webStorage();
  const unsaved = "ab".repeat(16);
  const legacy = JSON.stringify([[ID, { version: "0.0.1", outdated: true }], [unsaved, { version: "0.0.2", outdated: true }]]);
  local.setItem("ovis-relay-versions", legacy);
  session.setItem("ovis-relay-versions", legacy);
  const devices = new Map([[ID, await savedDevice(ID)]]);
  await loadObservedVersions(memoryStore(devices));
  expect([local.length, session.length]).toEqual([0, 0]);
  const record = devices.get(ID);
  expect(record && observedVersionOf(record)).toEqual({ version: "0.0.1", outdated: true });
  expect([...observedVersions()]).toEqual([[ID, { version: "0.0.1", outdated: true }]]);
});

it("deletes an old version record it cannot read", async () => {
  const { local, session } = webStorage();
  local.setItem("ovis-relay-versions", "{not json");
  session.setItem("ovis-relay-versions", "[]");
  cleanups.push(stubGlobals({ sessionStorage: { ...session, getItem: () => { throw new DOMException("denied", "SecurityError"); } } }));
  await loadObservedVersions(memoryStore());
  expect([local.length, session.length, observedVersions().size]).toEqual([0, 0, 0]);
});

it("never installs after cancellation while an update-status read was pending", async () => {
  const held = Promise.withResolvers<Response>(), reading = Promise.withResolvers<void>();
  let reads = 0;
  const writes: string[] = [];
  const opened = fakeTransport(BASE_OFFER, { version: "0.0.1" }, {
    onFetch: async (input, init) => {
      if (init?.method === "POST") { writes.push(String(input)); return Response.json({}); }
      if (++reads === 1) return Response.json({ managed: true });
      reading.resolve();
      return held.promise;
    },
  });
  const states: RelayShellState[] = [];
  const flow = createUpdateFlow("1.0.0", { show: (s) => states.push(s), accepted() {}, reload: async () => {}, failed: async (e) => { throw e; } }, memoryStore());
  cleanups.push(() => flow.cancel());
  await flow.admit(opened, { offer: BASE_OFFER, paired: true, code: false });
  flow.update();
  await reading.promise;
  flow.cancel();
  const count = states.length;
  held.resolve(Response.json({ managed: true, available: true, latest_revision: "new" }));
  await drain(100);
  expect([writes, states.length]).toEqual([[], count]);
});

it.each([["pc-outdated", "0.0.1"], ["server-newer", "2.0.0"]] as const)("drops a %s admission cancelled while its version was being saved", async (_skew, version) => {
  webStorage({ window: globalThis });
  const store = memoryStore(new Map([[ID, await savedDevice(ID)]]));
  const writing = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const slow: RelayDeviceStore = { ...store, update: async (id, change) => { writing.resolve(); await held.promise; return store.update(id, change); } };
  const opened = fakeTransport(BASE_OFFER, { version });
  const effects: string[] = [];
  const flow = createUpdateFlow("1.0.0", {
    show: (s) => effects.push(s.kind), accepted: () => effects.push("accepted"),
    reload: async () => { effects.push("reload"); }, failed: async (e) => { throw e; },
  }, slow);
  cleanups.push(() => flow.cancel());
  const admitted = flow.admit(opened, { offer: BASE_OFFER, code: false, paired: true });
  await writing.promise;
  flow.cancel();
  held.resolve();
  await admitted;
  expect([effects, getTransport()]).toEqual([[], nativeTransport]);
});

describe("the app's own copy of the client", () => {
  const android = { platform: "android" as const, appVersion: "1.1.0", build: 15 };
  async function admitWith(server: { version: string; minSupportedClient?: string }, app: typeof android | null) {
    webStorage({ window: globalThis });
    const offer = { ...BASE_OFFER, name: "Desk" };
    const effects: string[] = [], states: RelayShellState[] = [];
    const opened = fakeTransport(offer, server, { onClose: () => effects.push("closed") });
    const flow = createUpdateFlow("1.0.0", {
      show: (s) => { effects.push(s.kind); states.push(s); }, accepted: () => effects.push("accepted"),
      reload: async () => { effects.push("reload"); }, failed: async (e) => { throw e; },
    }, memoryStore(), app);
    try { await flow.admit(opened, { offer, code: false, paired: true }); } finally { flow.cancel(); }
    return { effects, states };
  }

  it("opens a newer PC in this copy rather than reloading for one", async () => {
    expect((await admitWith({ version: "2.0.0", minSupportedClient: "0.4.20" }, android)).effects).toEqual(["accepted"]);
  });

  it("puts up Update the app for a PC that no longer supports it, and keeps no connection to it", async () => {
    const { effects, states } = await admitWith({ version: "2.0.0", minSupportedClient: "1.5.0" }, android);
    expect([effects, states, observedVersions().get(ID)]).toEqual([
      ["closed", "app-outdated"], [{ kind: "app-outdated", name: "Desk", platform: "android" }], { version: "2.0.0", outdated: false },
    ]);
  });

  it("leaves a hosted page below the PC's floor to today's one reload onto the newer hosted copy", async () => {
    expect((await admitWith({ version: "2.0.0", minSupportedClient: "1.5.0" }, null)).effects).toEqual(["closed", "reload"]);
  });
});

function shellFixture() {
  const browser = createShellTestPage();
  cleanups.push(() => browser.dispose());
  const devices = new Map<string, RelayDevice>();
  const pair = generateKeyPair();
  const offer: RelayOffer = { v: 1, server_id: deriveServerId(pair.publicKey), server_public_key: exportPublicKey(pair.publicKey), relay: "wss://relay.ovis.sh" };
  let shown: RelayShellProps | undefined;
  let apps = 0;
  const mount: RelayShellMount = {
    container: document.documentElement, entryUrl: encodeOffer(offer, "https://app.ovis.sh"), shellVersion: "1.0.0", label: "Phone",
    accountService: null, pendingPush: { get: async () => undefined, clear: async () => {} }, store: memoryStore(devices),
    renderApp: () => { apps++; return { render() {}, unmount() {} }; },
    createRoot: () => ({ render(node: ReactNode) {
      let element = node;
      while (isValidElement<{ children: ReactNode }>(element) && element.type !== RelayShell) element = element.props.children;
      if (!isValidElement<RelayShellProps>(element) || element.type !== RelayShell) throw new Error("Expected the relay shell view");
      shown = element.props;
    }, unmount() {} }),
  };
  return { offer, mount, devices, apps: () => apps, view: () => { if (!shown) throw new Error("The shell has not rendered"); return shown; } };
}

it.each(["retry", "disconnect"] as const)("enters the PC once %s gets past a fresh outdated admission, with no Ready checkpoint", async (recovery) => {
  const fixture = shellFixture();
  const first = fakeTransport(fixture.offer, { version: "0.0.1" }), next = fakeTransport(fixture.offer, { version: "1.0.0" });
  let attempts = 0, fatal: ((error: Error) => void) | undefined;
  await mountRelayShell({ ...fixture.mount, open: async (_offer, options) => { fatal = options?.onFatal; return ++attempts === 1 ? first : next; } });
  fixture.view().onPair();
  await drain();
  expect(fixture.view().state).toMatchObject({ kind: "outdated", update: { phase: "manual" } });
  if (recovery === "disconnect") fatal?.(new MuxProtocolError("timeout", "fixture disconnected"));
  fixture.view().onRetry();
  await drain();
  expect(fixture.apps()).toBe(1);
  expect(fixture.view().state.kind).not.toBe("ready");
  fatal?.(new MuxProtocolError("timeout", "fixture disconnected"));
  fixture.view().onRetry();
  await drain();
  expect(fixture.apps()).toBe(2);
});

it.each(["settings", "shell"] as const)("clears only the forgotten PC's admitted version through %s", async (path) => {
  const fixture = shellFixture();
  const otherId = "ab".repeat(16);
  const opened = fakeTransport(fixture.offer, { version: "0.0.1" });
  const other: SavedDevice = { ...await savedDevice(otherId), observed_version: { version: "0.0.2", outdated: true } };
  fixture.devices.set(otherId, other);
  fixture.devices.set(fixture.offer.server_id, { ...await savedDevice(fixture.offer.server_id), ...fixture.offer });
  await mountRelayShell({ ...fixture.mount, entryUrl: `https://app.ovis.sh/s/${fixture.offer.server_id}/`, open: async () => opened });
  expect(observedVersions().has(fixture.offer.server_id)).toBe(true);
  if (path === "settings") await forgetSavedPc(fixture.offer.server_id, fixture.mount.store);
  else { fixture.view().onForget(); await drain(); expect(fixture.view().state.kind).toBe("forgotten"); }
  expect([fixture.devices.has(fixture.offer.server_id), observedVersions().has(fixture.offer.server_id)]).toEqual([false, false]);
  expect(observedVersions().get(otherId)).toEqual({ version: "0.0.2", outdated: true });
  const kept = fixture.devices.get(otherId);
  expect(kept && observedVersionOf(kept)).toEqual({ version: "0.0.2", outdated: true });
});
