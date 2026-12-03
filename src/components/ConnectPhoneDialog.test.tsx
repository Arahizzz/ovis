import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test";
import qrcode from "qrcode-generator";
import { act, type ComponentProps, type ReactNode } from "react";

import { exportPublicKey, generateKeyPair } from "../../shared/relay-e2ee.ts";
import { decodeOffer, encodeOffer } from "../../shared/relay-offer.ts";
import type { PairedDevice, PortalStatus, RelayStatus, RemoteAccess, TailscaleAccess } from "../../shared/protocol.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";
import type { PhonePlan } from "../lib/phone.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { indexedAccountStore } from "../lib/account/store.ts";
import { pcAccountStatus, type PcAccountStatus } from "../lib/account/join.ts";
import { fakeIndexedDB } from "../lib/indexedDB.fake.ts";
import type { RelayState } from "../lib/useRelay.ts";
import type { Machine } from "../../shared/machines.ts";
import type { AddPcPreset } from "../lib/actions.ts";
import { PhonePanel } from "./PhonePanel.tsx";
import { RelayPairing } from "./RelayPanel.tsx";

const { ACCOUNT_QR_HIDDEN_MS, ACCOUNT_QR_MAX_MS, closedBySignIn, CodeRoute, ConnectPhoneDialog, connectTabs, TAILSCALE_POLL_MS, localWays, openingTab, ReachablePcList, RelayRoute, RelayTab, sameNameRelayDevice, signInLink, TailscaleTab, SshTab, useFoundPcs } = await import("./ConnectPhoneDialog.tsx");
const { announcePairingCode, QR_CODE_ENDED_CHANNEL, useRelay } = await import("../lib/useRelay.ts");
const { ACCOUNT_QR_ALONE_MS, ACCOUNT_QR_LATE_MS, ACCOUNT_QR_POLL_MS, accountQrFindings, accountQrNoticeWaiting, addedBy, accountQrPending, resetAccountQrWatch, unvouched } = await import("../lib/accountQrWatch.ts");

const SERVER_ID = "0123456789abcdef0123456789abcdef";
const APP = "https://app.ovis.example";
const OFFER_URL = encodeOffer({ v: 1, server_id: SERVER_ID, server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.ovis.example", code: "482913", name: "Workstation" }, APP);
const ONLINE: RelayStatus = { phase: "online", relay: "wss://relay.ovis.example", app: APP, sessions: 0, blocked: null, error: null };
const SERVED = { kind: "served", url: "https://workstation.example.ts.net" } as const;
const relayState = (status: RelayStatus = ONLINE): RelayState => ({ status, unsupported: false, readFailed: false, pending: false, request: async () => status, reread: () => {} });
const baseDialogProps = (overrides: Partial<ComponentProps<typeof ConnectPhoneDialog>> = {}): ComponentProps<typeof ConnectPhoneDialog> => ({
  plan: SERVED, tailscale: SERVED, pairUrl: SERVED.url, relay: relayState(), readOnly: false, closesGate: false, canPair: true,
  signedIn: false, joinBySignIn: false, account: null, onAddPc: () => {}, machines: [], onConnectMachine: () => {}, onClose: () => {}, ...overrides,
});

// Dialogs (including the revoke confirmation) render through portals into the page body.
const all = <E extends Element = HTMLElement,>(selector: string, scope: Element = document.body) => [...scope.querySelectorAll<E>(selector)];
const one = <E extends Element = HTMLElement,>(selector: string, scope: Element = document.body): E => {
  const matches = all<E>(selector, scope);
  if (matches.length !== 1 || !matches[0]) throw new Error("Expected one element matching " + selector + ", found " + matches.length);
  return matches[0];
};
const text = (node: Element): string => node.textContent ?? "";
const matchingButton = (label: string, scope: Element = document.body) => {
  const found = all<HTMLButtonElement>("button", scope).filter((node) => text(node).trim() === label);
  if (found.length !== 1 || !found[0]) throw new Error("Expected one button: " + label);
  return found[0];
};
const click = async (node: HTMLElement) => { await act(async () => { node.click(); }); };
const flushActs = async (rounds = 3) => { for (let i = 0; i < rounds; i += 1) await act(async () => {}); };
const inputs = (scope?: Element) => all<HTMLInputElement>("input", scope);
const forms = (scope?: Element) => all<HTMLFormElement>("form", scope);
const submitForm = (page: Page, form: HTMLFormElement) => {
  form.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
};
const qrCodes = (scope?: Element) => all<SVGSVGElement>('svg.qr[role="img"]', scope);
const qrModules = (url: string) => {
  const code = qrcode(0, "M");
  code.addData(url);
  code.make();
  const size = code.getModuleCount();
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => code.isDark(y, x) ? x + "," + y : "").filter(Boolean)).flat().join(" ");
};
const drawnModules = (svg: SVGSVGElement) => [...(one("path", svg).getAttribute("d") ?? "").matchAll(/M(\d+) (\d+)h1v1h-1z/g)]
  .map((match) => (Number(match[1]) - 4) + "," + (Number(match[2]) - 4)).join(" ");
const inRelayShell = (page: Page) => {
  const meta = page.window.document.createElement("meta");
  meta.name = "ovis-shell";
  meta.content = "relay";
  page.window.document.head.append(meta);
};
const relaySwitch = 'button[role="switch"][aria-label="Ovis relay"]';

describe("relayPending", () => {
  it("is pending only until the relay's first state comes or its read fails, so a relay that never answers hides nothing", async () => {
    const { relayPending } = await import("./ConnectPhoneDialog.tsx");
    const unread = { ...relayState(), status: null };
    expect([relayPending(unread), relayPending({ ...unread, readFailed: true }), relayPending({ ...unread, unsupported: true }), relayPending(relayState())])
      .toEqual([true, false, false, false]);
  });
});

describe("Connect a phone on a phone", () => {
  let page: Page;
  let requests: string[], assigned: string[], extraCandidates: object[], addressAsked: unknown[];
  let pairStarts: { code: string; gate: Promise<void>; refused?: true }[];
  let offersAsked: (string | null)[], offerGates: Promise<void>[], offerRoads: Promise<void>[];
  const relayCodes = new Map<string, string>();
  let tailnetAnswer: Promise<void>, tailnetOutdated: boolean, tailnetRelay: string | null, tailnetServerId: string | null;
  let candidatesRefused: string | null, portalNow: PortalStatus | null, addressRefusal: string | null;
  let addressGate: Promise<void> | null, addressAnswer: unknown;
  let pending: string, pendingOwn: boolean, offersOut: number;
  let accessNow: RemoteAccess, serveReply: () => Response, openReply: () => Response;
  let codeApp: string | undefined;

  beforeEach(() => {
    accessNow = tailscaleAccess({ state: "stopped" });
    serveReply = () => Response.json({ error: { code: "tailscale_serve_refused", message: "refused" } }, { status: 409 });
    openReply = () => new Response(null, { status: 204 });
    pending = "482913"; pendingOwn = false; offersOut = 0; codeApp = undefined;
    pairStarts = []; offersAsked = []; offerGates = []; offerRoads = []; requests = []; assigned = [];
    relayCodes.clear();
    tailnetAnswer = Promise.resolve(); tailnetOutdated = true; tailnetRelay = "online"; tailnetServerId = null;
    extraCandidates = []; candidatesRefused = null; addressAsked = []; portalNow = null;
    addressRefusal = null; addressGate = null; addressAnswer = undefined;
    page = openPage("https://workstation.example.ts.net/");
    page.mirrorGlobals(["HTMLElement", "Event", "CustomEvent"]);
    page.stubGlobals({ Capacitor: undefined });
    stubProperties(page.window, { isSecureContext: true });
    stubProperties(page.window.navigator, {
      languages: ["en"],
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1",
      maxTouchPoints: 5,
    });
    stubProperties(page.window.location, { assign: (url: string) => { assigned.push(url); } });
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input instanceof Request ? input.url : input), "https://workstation.example.ts.net").pathname;
      requests.push(path);
      const expires_at = new Date(Date.now() + 600_000).toISOString();
      if (path === "/api/relay/offer") {
        const own = new Headers(input instanceof Request ? input.headers : init?.headers).get("x-ovis-no-account-only");
        const road = offerRoads.shift();
        if (road !== undefined) await road;
        offersAsked.push(own);
        if ((own === "1") !== pendingOwn) { pendingOwn = own === "1"; pending = String(600_000 + offersAsked.length); }
        const code = pending;
        offersOut += 1;
        await offerGates.shift();
        offersOut -= 1;
        const url = code === "482913" ? OFFER_URL : encodeOffer({ ...decodeOffer(OFFER_URL)!, code }, APP);
        relayCodes.set(qrModules(url), code);
        return Response.json({ url, expires_at });
      }
      if (path === "/api/devices/pair/start") {
        const held = pairStarts.shift();
        if (held === undefined) return Response.json({ code: pending, expires_at });
        await held.gate;
        return held.refused
          ? Response.json({ error: { code: "pairing_unavailable", message: "refused" } }, { status: 503 })
          : Response.json({ code: held.code, expires_at });
      }
      if (path === "/api/machines/tailnet") {
        await tailnetAnswer;
        return Response.json({ pcs: [{ name: "winvm", url: "https://winvm.tail.ts.net:8443", relay: tailnetRelay, outdated: tailnetOutdated, server_id: tailnetServerId }] });
      }
      if (path === "/api/machines/ssh-candidates") {
        if (candidatesRefused !== null) return Response.json({ error: { code: candidatesRefused, message: "refused" } }, { status: 403 });
        return Response.json({ pcs: [
          { name: "nuc12", destination: "nuc12", detail: "rise@100.127.218.1", source: "ssh_config" },
          { name: "winvm", destination: "winvm.tail.ts.net", detail: "winvm.tail.ts.net", source: "tailscale", tailnet: "winvm.tail.ts.net" },
          ...extraCandidates,
        ] });
      }
      if (path === "/api/machines/address") {
        addressAsked.push(JSON.parse(String(init?.body)));
        if (addressGate) await addressGate;
        if (addressRefusal !== null) return Response.json({ error: { code: addressRefusal, message: "the server's own words" } }, { status: 400 });
        if (addressAnswer !== undefined) return Response.json(addressAnswer, { status: 201 });
        return Response.json({ machine: { id: "desk", name: "desk.tail.ts.net", kind: "address", address: "https://desk.tail.ts.net:7317", enabled: true, state: "connecting", error: null, snapshot: null } }, { status: 201 });
      }
      if (path === "/api/portal") return portalNow === null ? Response.json({ error: { code: "not_found" } }, { status: 404 }) : Response.json(portalNow);
      if (path === "/api/access") return Response.json(accessNow);
      if (path === "/api/access/tailscale/serve") return serveReply();
      if (path === "/api/access/tailscale/open") return openReply();
      if (path === "/api/relay/code") { pending = "777111"; pendingOwn = false; return Response.json({ code: "7K3QD-M2XHA", expires_at, server_id: SERVER_ID, ...(codeApp === undefined ? {} : { app: codeApp }) }); }
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    };
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(fetch, { preconnect: globalThis.fetch.preconnect }));
  });

  afterEach(async () => {
    await page.close();
    mock.restore();
  });

  const mount = (node: ReactNode) => page.render(<SettingsProvider>{node}</SettingsProvider>);
  const mountDialogProps = (overrides: Partial<ComponentProps<typeof ConnectPhoneDialog>> = {}) => mount(<ConnectPhoneDialog {...baseDialogProps(overrides)} />);
  const shown = () => qrCodes().map((qr) => relayCodes.get(drawnModules(qr)));
  const until = async (reached: () => boolean, what: string) => {
    for (let turn = 0; turn < 2000; turn += 1) {
      if (reached()) return;
      await act(async () => { await new Promise<void>((resolve) => { setImmediate(resolve); }); });
    }
    throw new Error(`Never came: ${what}`);
  };
  const onlyTheRelayTabs = (out = 0) => pendingOwn && shown().length === 1 && shown()[0] === pending && offersOut === out;
  const gate = (after: number) => {
    for (let passed = 0; passed < after; passed += 1) offerGates.push(Promise.resolve());
    const d = Promise.withResolvers<void>();
    offerGates.push(d.promise);
    return () => d.resolve();
  };
  const holdOnTheWay = () => {
    const d = Promise.withResolvers<void>();
    offerRoads.push(d.promise);
    return () => d.resolve();
  };
  const count = (path: string) => requests.filter((p) => p === path).length;
  const button = (label: string) => {
    const found = all<HTMLButtonElement>("button").filter((node) => text(node).trim() === label);
    expect(found.map(text)).toEqual([label]);
    return found[0]!;
  };
  const buttons = () => all<HTMLButtonElement>("button").map((node) => text(node).trim());
  const pairCodes = () => all('p[class*="devices-code"]').map(text);

  it("shows the Tailscale address with Copy address and no QR code until Show QR code", async () => {
    await mount(<PhonePanel url={SERVED.url} phone />);
    expect(qrCodes()).toHaveLength(0);
    expect(buttons()).toContain("Copy address");
    await click(button("Show QR code"));
    expect(qrCodes()).toHaveLength(1);
  });

  it("keeps the desktop's Tailscale QR code up front", async () => {
    await mount(<PhonePanel url={SERVED.url} />);
    expect(qrCodes()).toHaveLength(1);
    expect(buttons()).not.toContain("Show QR code");
  });

  it("shows a pairing code large, with its QR code behind Show QR code", async () => {
    await mount(<CodeRoute pairUrl={SERVED.url} startAtOnce phone />);
    expect(requests).toContain("/api/devices/pair/start");
    expect(qrCodes()).toHaveLength(0);
    expect(all('p[class*="devices-code"]').map((node) => [node.className, text(node)])).toEqual([["devices-code devices-code-large", "482 913"]]);
    await click(button("Show QR code"));
    expect(qrCodes()).toHaveLength(1);
  });

  it("a code asked for by a dialog closed meanwhile never replaces the newer code the reopened one shows", async () => {
    const old = Promise.withResolvers<void>();
    pairStarts = [{ code: "111111", gate: old.promise }, { code: "222222", gate: Promise.resolve() }];
    await mount(<CodeRoute pairUrl={SERVED.url} startAtOnce />);
    await page.render(null);
    await mount(<CodeRoute pairUrl={SERVED.url} startAtOnce />);
    await flushActs();
    expect(pairCodes()).toEqual(["222 222"]);
    await act(async () => { old.resolve(); });
    await flushActs();
    expect(pairCodes()).toEqual(["222 222"]);
  });

  it("asks the PC for no code until it is pressed, and shows that code alone where no address is known", async () => {
    await mount(<CodeRoute pairUrl={null} startAtOnce={false} compact />);
    expect(count("/api/devices/pair/start")).toBe(0);
    expect(buttons()).toContain("Get a pairing code");
    await click(button("Get a pairing code"));
    await flushActs();
    expect(count("/api/devices/pair/start")).toBe(1);
    expect([qrCodes().length, all('[class="compact-pair-qr-empty"]').length]).toEqual([0, 0]);
  });

  it("keeps the desktop's pairing code QR code up front", async () => {
    await mount(<CodeRoute pairUrl={SERVED.url} startAtOnce />);
    expect(qrCodes()).toHaveLength(1);
  });

  it("keeps two relay QR codes on screen from replacing each other's code without end", async () => {
    await mount(<><RelayPairing /><RelayPairing /></>);
    await flushActs(5);
    expect(count("/api/relay/offer")).toBeLessThanOrEqual(3);
    expect(qrCodes()).toHaveLength(2);
    expect(all("p").filter((node) => text(node).includes("This code expired."))).toHaveLength(0);
  });

  it("takes the guide's relay QR code down once the relay tab's QR code has its code, and starts no code for it again", async () => {
    await mount(<RelayPairing />);
    await until(() => shown().join() === "482913" && offersOut === 0, "the guide's QR code with the pending code");
    await mount(<><RelayPairing /><RelayPairing qrOnly /></>);
    await until(() => onlyTheRelayTabs() && offersAsked.length === 3, "the relay tab's QR code alone, with the PC's code");
    expect([offersAsked, pending]).toEqual([[null, "1", "1"], "600002"]);
    expect(all("p").filter((node) => text(node).includes("This code expired."))).toHaveLength(1);
    expect(buttons().filter((label) => label === "New code")).toHaveLength(2);
  });

  it("leaves the relay tab's QR code up with the PC's code when the guide's relay QR code is shown after it", async () => {
    await mount(<RelayPairing qrOnly />);
    await until(onlyTheRelayTabs, "the relay tab's QR code with its code");
    const first = pending;
    await mount(<><RelayPairing qrOnly /><RelayPairing /></>);
    await until(() => onlyTheRelayTabs() && offersAsked.length === 4, "the relay tab's QR code alone, with the code the PC has now");
    expect([offersAsked, pending === first]).toEqual([["1", null, "1", "1"], false]);
  });

  it("shows nothing for an offer answered after the relay tab's code took the QR code down; the relay tab's QR code asks for its code again", async () => {
    await mount(<RelayPairing />);
    await until(() => shown().join() === "482913" && offersOut === 0, "the guide's QR code with the pending code");
    pending = "246801";
    const arrive = gate(1);
    await mount(<><RelayPairing /><RelayPairing /></>);
    await until(() => offersAsked.length === 3, "the guide's second offer reaching the PC");
    await mount(<><RelayPairing /><RelayPairing /><RelayPairing qrOnly /></>);
    await until(() => onlyTheRelayTabs(1), "the relay tab's QR code alone, with its code");
    const before = offersAsked.length;
    await act(async () => { arrive(); });
    await until(() => offersAsked.length > before && offersOut === 0, "the relay tab's QR code asking for its code again");
    expect([offersAsked.slice(before), onlyTheRelayTabs(), shown().includes("246801")]).toEqual([["1"], true, false]);
  });

  it("has the relay tab's QR code ask again when the PC got another relay QR code's offer after its own and answered it late: the QR code left up shows the PC's code", async () => {
    await mount(<RelayPairing qrOnly />);
    await until(onlyTheRelayTabs, "the relay tab's QR code with its code");
    await mount(<><RelayPairing qrOnly /><RelayPairing /></>);
    await until(() => onlyTheRelayTabs() && offersAsked.includes(null), "the relay tab's QR code alone again");
    const settled = offersAsked.length;
    const tabArrives = gate(1), guideArrives = gate(0);
    await mount(<><RelayPairing qrOnly /><RelayPairing /><RelayPairing /></>);
    await until(() => offersOut === 2, "the relay tab's and the guide's offers reaching the PC");
    expect([offersAsked.slice(settled), pendingOwn]).toEqual([[null, "1", null], false]);
    const guides = pending;
    await mount(<><RelayPairing qrOnly /><RelayPairing /></>);
    await act(async () => { tabArrives(); });
    await until(() => offersOut === 1 && shown().length === 1 && shown()[0] !== guides, "the relay tab's QR code up alone, the guide's answer still on its way");
    const before = offersAsked.length;
    await act(async () => { guideArrives(); });
    await until(() => offersAsked.length > before, "the relay tab's QR code asking for its code again");
    await until(onlyTheRelayTabs, "the relay tab's QR code alone, with the code the PC has now");
    expect(shown().includes(guides)).toBe(false);
  });

  it("has the relay tab's QR code ask again when a relay QR code that shows a newer code comes down for it", async () => {
    await mount(<RelayPairing qrOnly />);
    await until(onlyTheRelayTabs, "the relay tab's QR code with its code");
    await mount(<><RelayPairing qrOnly /><RelayPairing /></>);
    await until(() => onlyTheRelayTabs() && offersAsked.includes(null), "the relay tab's QR code alone again");
    const settled = offersAsked.length;
    const tabArrives = gate(1);
    await mount(<><RelayPairing qrOnly /><RelayPairing /><RelayPairing /></>);
    await until(() => offersOut === 1 && shown().includes(pending), "the guide's QR code with the PC's code, the relay tab's answer still on its way");
    expect([offersAsked.slice(settled), pendingOwn]).toEqual([[null, "1", null], false]);
    const before = offersAsked.length;
    await act(async () => { tabArrives(); });
    await until(() => offersAsked.length > before, "the relay tab's QR code asking for its code again");
    await until(onlyTheRelayTabs, "the relay tab's QR code alone, with the code the PC has now");
  });

  it("has the relay tab's QR code ask again when another relay QR code's offer is answered after that QR code is gone", async () => {
    await mount(<RelayPairing qrOnly />);
    await until(onlyTheRelayTabs, "the relay tab's QR code with its code");
    const tabs = pending;
    const arrive = gate(0);
    await mount(<><RelayPairing qrOnly /><RelayPairing /></>);
    await until(() => offersOut === 1, "the guide's offer reaching the PC");
    await mount(<RelayPairing qrOnly />);
    expect([shown(), pendingOwn]).toEqual([[tabs], false]);
    const before = offersAsked.length;
    await act(async () => { arrive(); });
    await until(() => offersAsked.length > before, "the relay tab's QR code asking for its code again");
    await until(onlyTheRelayTabs, "the relay tab's QR code alone, with the code the PC has now");
    expect([offersAsked.slice(before), pending === tabs]).toEqual([["1"], false]);
  });

  it("has the relay tab's QR code ask again when another relay QR code's first offer reaches the PC after the one it asked for in its place", async () => {
    const reach = holdOnTheWay();
    await mount(<RelayPairing />);
    await until(() => count("/api/relay/offer") === 1, "the guide's offer asked for");
    await mount(<><RelayPairing /><RelayPairing /></>);
    await until(() => shown().join() === "482913,482913", "both relay QR codes with the pending code");
    await mount(<><RelayPairing /><RelayPairing /><RelayPairing qrOnly /></>);
    await until(() => onlyTheRelayTabs() && offersAsked.length === 4, "the relay tab's QR code alone, with its code");
    const tabs = pending;
    await act(async () => { reach(); });
    await until(() => offersAsked.length > 4, "the guide's first offer reaching the PC");
    await until(onlyTheRelayTabs, "the relay tab's QR code alone, with the code the PC has now");
    expect([offersAsked, pending === tabs]).toEqual([[null, null, "1", "1", null, "1"], false]);
  });

  it("asks for nothing on an answer of the relay tab's own offer that its QR code has asked for again since", async () => {
    const first = gate(0), second = gate(0);
    await mount(<RelayPairing qrOnly />);
    await until(() => offersOut === 1, "the relay tab's offer reaching the PC");
    pending = "246801";
    pendingOwn = false;
    await act(async () => { announcePairingCode({ code: pending, expires_at: new Date(Date.now() + 600_000).toISOString() }); });
    await until(() => offersOut === 2, "the relay tab's second offer reaching the PC");
    await act(async () => { first(); });
    await act(async () => { second(); });
    await until(onlyTheRelayTabs, "the relay tab's QR code with the code the PC has");
    expect(offersAsked).toEqual(["1", "1"]);
  });

  it("a code to type starts a new six-digit code, and the pairing code shown beside it follows", async () => {
    await mount(<><RelayPairing /><CodeRoute pairUrl={SERVED.url} startAtOnce={false} /></>);
    await flushActs();
    expect(pairCodes()).toEqual([]);
    await click(button("Get a pairing code"));
    await flushActs();
    expect(pairCodes()).toEqual(["482 913"]);
    await click(button("Show a code to type"));
    await flushActs();
    expect(pairCodes()).toEqual(["777 111"]);
  });

  it("never shows as digits the code of a QR code shown alone, and drops the code it showed, which that one replaced", async () => {
    await mount(<CodeRoute pairUrl={SERVED.url} startAtOnce />);
    expect(pairCodes()).toEqual(["482 913"]);
    const expires_at = new Date(Date.now() + 600_000).toISOString();
    await act(async () => { announcePairingCode({ code: "135790", expires_at, qrOnly: true }); });
    expect([pairCodes(), qrCodes().length]).toEqual([[], 0]);
    await act(async () => { announcePairingCode({ code: "246801", expires_at }); });
    expect(pairCodes()).toEqual(["246 801"]);
  });

  it("names the app to type the code in beside the QR code only when it is this PC's own", async () => {
    const hint = async (app: string | undefined) => {
      codeApp = app;
      await mount(<RelayPairing compact />);
      await flushActs();
      const hints = all("p").map(text).filter((line) => line.startsWith("Type the code in"));
      await mount(null);
      return hints;
    };
    expect(await hint("https://app.example.test")).toEqual(["Type the code in app.example.test."]);
    expect(await hint("https://app.ovis.sh")).toEqual([]);
    expect(await hint("https://app-ap.ovis.sh")).toEqual([]);
    expect(await hint(undefined)).toEqual([]);
  });

  it("names the app the code is looked up by under the full panel's code to type", async () => {
    const hint = async (app: string | undefined) => {
      codeApp = app;
      await mount(<RelayPairing />);
      await flushActs();
      await click(button("Show a code to type"));
      await flushActs();
      const hints = all("p").map(text).flatMap((line) => /^On the other device, open ([^,]+),/.exec(line)?.[1] ?? []);
      await mount(null);
      return hints;
    };
    expect(await hint("https://app.example.test")).toEqual(["app.example.test"]);
    expect(await hint(undefined)).toEqual(["app.ovis.sh"]);
  });

  it("pairs this phone through the relay in one tap: its own offer opens in this browser", async () => {
    await mount(<RelayRoute relay={relayState()} readOnly={false} phone pairHere />);
    expect(qrCodes()).toHaveLength(0);
    expect(buttons()).toContain("Copy link");
    const before = count("/api/relay/offer");
    await click(button("Use the relay on this phone"));
    expect(count("/api/relay/offer")).toBe(before + 1);
    expect(assigned).toEqual([OFFER_URL]);
    await click(button("Show QR code"));
    expect(qrCodes()).toHaveLength(1);
  });

  it("opens its own offer as a PC of the app inside the native app", async () => {
    const calls: unknown[][] = [];
    page.stubGlobals({ Capacitor: { isNativePlatform: () => true, PluginHeaders: [{ name: "HerdrShell" }], nativePromise: async (...args: unknown[]) => { calls.push(args); } } });
    await mount(<RelayRoute relay={relayState()} readOnly={false} phone pairHere />);
    await click(button("Use the relay on this phone"));
    expect(calls).toEqual([["HerdrShell", "open", { url: OFFER_URL, scope: `${APP}/s/${SERVER_ID}/`, name: "Workstation" }]]);
    expect(assigned).toEqual([]);
  });

  it("only hints at a relay device with this phone's name, and still offers the relay", async () => {
    await mount(<RelayRoute relay={relayState()} readOnly={false} phone pairHere sameName="iPhone · Safari" />);
    expect(all('p[class="settings-hint"]').map(text).filter((hint) => hint.includes("iPhone · Safari"))).toHaveLength(1);
    expect(buttons()).toContain("Use the relay on this phone");
  });

  it("does not pair a PC whose window is only as narrow as a phone", async () => {
    await mount(<RelayRoute relay={relayState()} readOnly={false} phone />);
    expect(buttons()).not.toContain("Use the relay on this phone");
    expect(qrCodes()).toHaveLength(0);
  });

  it("makes no pairing code while the relay's state is still read, nor as the dialog opens on Tailscale: the relay tab's Pair with a code makes one on a press", async () => {
    const machines = [{ id: "local", kind: "local", name: "Desk", server_id: SERVER_ID } as unknown as Machine];
    const render = (relay: RelayState) => mountDialogProps({ plan: { kind: "here", url: "https://desk.example.com" }, pairUrl: "https://desk.example.com", relay, machines });
    await render({ ...relayState(), status: null });
    await flushActs(4);
    expect([all('[data-testid="connect-pending"]').length, count("/api/devices/pair/start")]).toEqual([1, 0]);
    await render(relayState());
    await until(() => all('[data-tab-panel="tailscale"]').length === 1, "the Tailscale tab");
    await flushActs(4);
    expect([count("/api/devices/pair/start"), qrCodes().length]).toEqual([0, 0]);
    await click(one('[data-tab="relay"]'));
    await flushActs(4);
    expect(count("/api/devices/pair/start")).toBe(0);
    const code = () => one('[data-testid="pair-with-code"]', one('[data-tab-panel="relay"]'));
    await click(matchingButton("Get a pairing code", code()));
    await until(() => /\d{3} \d{3}/.test(text(code())), "the relay tab's code");
    expect(count("/api/devices/pair/start")).toBe(1);
  });

  it("keeps the Tailscale tab to its PCs, with no QR code, no code and no field to type in, and its tabs above the body that scrolls", async () => {
    await mountDialogProps({ asked: "tailscale", relay: { ...relayState(), unsupported: true } });
    await until(() => all('[class="connect-found-row"]').length > 0, "the tailnet PCs");
    const panel = one('div[data-tab-panel="tailscale"]');
    expect([qrCodes(panel).length, all('[class="compact-pair-code"]', panel).length, inputs(panel).length]).toEqual([0, 0, 0]);
    expect(requests).not.toContain("/api/devices/pair/start");
    expect(all("[data-tab]", one('div[class*="connect-phone-body"]'))).toHaveLength(0);
    expect(all("button[data-tab]").map((each) => each.getAttribute("data-tab"))).toEqual(["tailscale", "ssh"]);
  });

  it("puts the list of PCs under the relay tab's QR code only where Add PC over SSH adds to the account", async () => {
    Object.defineProperty(page.window.navigator, "maxTouchPoints", { configurable: true, value: 0 });
    const machines = [{ id: "local", kind: "local", name: "Desk", server_id: SERVER_ID } as unknown as Machine];
    const render = (addsOverSsh: boolean) => mountDialogProps({ asked: "relay", machines, addsOverSsh, accountPcs: [] });
    const lists = () => all('section[class="connect-reachable"]');
    await render(false);
    await until(() => all('[data-tab-panel="relay"]').length > 0, "the relay tab");
    await flushActs(4);
    expect(lists()).toHaveLength(0);
    expect(all('[data-testid="pair-with-code"]', one('div[data-tab-panel="relay"]')).length).toBeGreaterThan(0);
    await render(true);
    await until(() => lists().length === 1 && all('[class="connect-found-row"]', lists()[0]!).length > 0, "the relay tab's list");
    const panel = one('div[data-tab-panel="relay"]');
    const last = panel.lastElementChild;
    const list = 'section[class="connect-reachable"]';
    expect(last ? [last, ...all(list, last)].filter((part) => part.matches(list)) : []).toHaveLength(1);
    expect(all('[data-testid="pair-with-code"]', panel)).toHaveLength(0);
    expect(qrCodes(panel).length).toBeGreaterThan(0);
    expect(all('div[data-tab-panel="tailscale"] [class="connect-reachable"]')).toHaveLength(0);
  });

  describe("the Tailscale tab's step, one press each and never a terminal step until a serve is refused", () => {
    let polls: { tick: () => void; cleared: boolean }[];
    const mountStep = async (step: PhonePlan, platform: string) => {
      polls = [];
      const realInterval = globalThis.setInterval, realClear = globalThis.clearInterval;
      Object.assign(window, {
        setInterval: (tick: () => void, ms: number) => ms !== TAILSCALE_POLL_MS ? realInterval(tick, ms) : (polls.push({ tick, cleared: false }), -polls.length),
        clearInterval: (id: number) => { if (id < 0) polls[-id - 1]!.cleared = true; else realClear(id); },
      });
      await mountDialogProps({ plan: step, tailscale: step, platform, pairUrl: null });
      await flushActs(4);
      expect(one('[data-tab="tailscale"]').getAttribute("aria-pressed")).toBe("true");
    };
    const panel = () => one('[data-tab-panel="tailscale"]');
    const commands = () => all("code", panel()).map(text);
    const served = (url: string): RemoteAccess => tailscaleAccess({ state: "running", serving_url: url });
    const command: PhonePlan = { kind: "command", command: "tailscale serve --bg --https=8443 http://127.0.0.1:7317", url: "https://workstation.example.ts.net:8443" };

    it("Open with Tailscale has the PC serve itself: the step is done and gone, and no QR code or code takes its place", async () => {
      serveReply = () => Response.json(served("https://workstation.example.ts.net:8443"));
      await mountStep(command, "darwin");
      expect([commands(), qrCodes()]).toEqual([[], []]);
      await click(button("Open with Tailscale"));
      await until(() => all("[data-tailscale]", panel()).length === 0, "the step gone once the PC is served");
      expect(count("/api/access/tailscale/serve")).toBe(1);
      expect([commands(), qrCodes(), count("/api/devices/pair/start")]).toEqual([[], [], 0]);
      expect(polls.every((poll) => poll.cleared)).toBe(true);
    });

    it("a refused serve shows one line and the command as the way left, with the operator command where Linux refused for want of it", async () => {
      serveReply = () => Response.json({ error: { code: "tailscale_serve_refused", message: "refused", operator: true } }, { status: 409 });
      await mountStep(command, "linux");
      await click(button("Open with Tailscale"));
      await until(() => all('[data-testid="tailscale-serve-refused"]', panel()).length === 1, "the refusal");
      expect(commands()).toEqual([command.kind === "command" ? command.command : "", "sudo tailscale set --operator=$USER"]);
      expect(qrCodes()).toEqual([]);
      serveReply = () => Response.json({ error: { code: "tailscale_serve_refused", message: "refused" } }, { status: 409 });
      await click(button("Open with Tailscale"));
      await until(() => commands().length === 1, "the refusal without the operator command");
    });

    it("a serve refused for want of this PC's Tailscale login shows one line and no command", async () => {
      serveReply = () => Response.json({ error: { code: "tailscale_owner_unknown", message: "unknown" } }, { status: 409 });
      await mountStep(command, "darwin");
      await click(button("Open with Tailscale"));
      await until(() => all('[data-testid="tailscale-owner-unknown"]', panel()).length === 1, "the owner line");
      expect(text(one('[data-testid="tailscale-owner-unknown"]', panel()))).toBe("This PC's Tailscale login can't be confirmed, so it can't be opened. Check the sign-in in the Tailscale app.");
      expect([commands(), qrCodes(), all('[data-testid="tailscale-serve-refused"]', panel())]).toEqual([[], [], []]);
    });

    it("with no Tailscale, links to its download for this PC's platform and shows no command", async () => {
      await mountStep({ kind: "missing" }, "win32");
      expect(all("a", panel()).filter((node) => text(node).trim() === "Get Tailscale").map((node) => node.getAttribute("href")))
        .toEqual(["https://tailscale.com/download/windows"]);
      expect(commands()).toEqual([]);
    });

    it("with Tailscale off, Open Tailscale opens the app, and the tab moves on by itself once Tailscale is on, then is served in one press", async () => {
      await mountStep({ kind: "stopped" }, "darwin");
      expect(commands()).toEqual([]);
      await click(button("Open Tailscale"));
      await until(() => count("/api/access/tailscale/open") === 1, "the app opened");
      expect(polls.filter((poll) => !poll.cleared)).toHaveLength(1);
      accessNow = tailscaleAccess({ state: "running", serve_command: command.kind === "command" ? command.command : null, serve_url: "https://workstation.example.ts.net:8443" });
      await act(async () => { polls.find((poll) => !poll.cleared)!.tick(); });
      await until(() => buttons().includes("Open with Tailscale"), "the serve step");
      expect(commands()).toEqual([]);
      serveReply = () => Response.json(served("https://workstation.example.ts.net:8443"));
      await click(button("Open with Tailscale"));
      await until(() => all("[data-tailscale]", panel()).length === 0, "the step gone once the PC is served");
      await page.render(null);
      expect(polls.every((poll) => poll.cleared)).toBe(true);
    });

    it("on Linux, with Tailscale off, says in one line to turn it on, with no button or command, and reads again when the window comes back", async () => {
      await mountStep({ kind: "stopped" }, "linux");
      expect(text(panel())).toContain("Turn on Tailscale and sign in.");
      expect([buttons().includes("Open Tailscale"), commands()]).toEqual([false, []]);
      accessNow = tailscaleAccess({ state: "running", serve_command: "tailscale serve --bg --https=443 http://127.0.0.1:7317", serve_url: SERVED.url });
      await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
      await until(() => buttons().includes("Open with Tailscale"), "the serve step after focus");
    });
  });

  describe("the SSH tab holds what Direct held, but the same-Wi-Fi line; the code is the relay tab's", () => {
    const mountDialog = async (options: { relay?: RelayState; tab?: "ssh" | "relay" } = {}) => {
      await mountDialogProps({ relay: options.relay ?? relayState() });
      await click(one(`[data-tab="${options.tab ?? "ssh"}"]`));
      await flushActs(4);
      return () => one(`[data-tab-panel="${options.tab ?? "ssh"}"]`);
    };

    it("is the three tabs Ovis relay, Tailscale and SSH, with no Direct tab", async () => {
      await mountDialog();
      expect(all("button[data-tab]").map((each) => [each.getAttribute("data-tab"), text(each)]))
        .toEqual([["relay", "Ovis relay"], ["tailscale", "Tailscale"], ["ssh", "SSH"]]);
    });

    it("SSH: user@host first, Add by address a text link to the https address and its code, no same-Wi-Fi line and no code of this PC", async () => {
      const panel = await mountDialog();
      expect(all("label", panel()).map(text)).toEqual(["Add another PC from this one"]);
      expect(inputs(panel()).map((each) => each.placeholder)).toEqual(["user@host"]);
      expect(['[data-testid="direct-lan"]', '[data-testid="connect-phone-scan"]', '[data-testid="pair-with-code"]'].map((s) => all(s, panel()).length)).toEqual([0, 0, 0]);
      const link = () => matchingButton("Add by address", panel());
      expect([link().className, link().getAttribute("aria-expanded")]).toEqual(["connect-address-link", "false"]);
      await click(link());
      expect(link().getAttribute("aria-expanded")).toBe("true");
      expect(inputs(panel()).map((each) => each.getAttribute("autocomplete"))).toEqual(["off", "off", "one-time-code"]);
      await click(link());
      await page.type(inputs(panel())[0]!, "https://desk.tail.ts.net");
      await act(async () => { submitForm(page, forms(panel())[0]!); });
      expect(inputs(panel()).map((each) => each.getAttribute("value"))).toEqual(["", "https://desk.tail.ts.net", null]);
    });

    it("the relay tab: Pair with a code makes this PC's six-digit code on a press", async () => {
      const panel = await mountDialog({ tab: "relay" });
      const code = () => one('[data-testid="pair-with-code"]', panel());
      expect(text(code())).toContain("Pair with a code");
      await click(matchingButton("Get a pairing code", code()));
      await until(() => /\d{3} \d{3}/.test(text(code())), "the relay tab's code");
    });

    it("with no relay tab, Pair with a code sits under SSH instead, and makes its code on a press", async () => {
      const panel = await mountDialog({ relay: { ...relayState(), unsupported: true } });
      const code = () => one('[data-testid="pair-with-code"]', panel());
      expect(requests).not.toContain("/api/devices/pair/start");
      await click(matchingButton("Get a pairing code", code()));
      await until(() => text(code()).includes("482 913"), "the code under SSH");
    });

    it("Portal: always a row at the foot of the SSH tab; not installed, one line and How to install, and nothing to press", async () => {
      const help = "https://github.com/devswha/ovis/blob/main/docs/guide.md#behind-a-reverse-proxy";
      const base = { supported: true, min_version: "v2.6.1", phase: "idle", relay: null, url: null, short_url: null, blocked: null, error: null, output: null, auth: { method: "none", issuer: null, allow: [] }, auth_methods: [] };
      for (const [status, line, link] of [
        [{ ...base, version: null, usable: false }, "Portal is not installed on this PC.", "How to install"],
        [{ ...base, version: "v2.5.0", usable: false }, "Update Portal on this PC to v2.6.1 or later.", "How to install"],
        [{ ...base, version: "v2.7.3", usable: true, blocked: "token_required" }, "Portal needs an access token on this PC.", "How to set up"],
      ] as const) {
        portalNow = status as unknown as PortalStatus;
        const panel = await mountDialog();
        await until(() => all('[data-testid="portal-row"]', panel()).length === 1, `Portal's row: ${line}`);
        const row = one('[data-testid="portal-row"]', panel());
        expect(text(row)).toBe(`Portal${line}${link}`);
        expect(all("a", row).map((each) => each.getAttribute("href"))).toEqual([help]);
        expect(all<HTMLButtonElement>("button", row)).toHaveLength(0);
        await page.render(null);
      }
    });

    it("Portal: one row at the foot of the SSH tab where this PC has it, its controls behind a press", async () => {
      portalNow = { supported: true, usable: true, blocked: null, phase: "running", url: "https://desk.portal.example", short_url: null, relay: "https://relay.example", auth: { method: "none", issuer: null, allow: [] }, auth_methods: ["none"], error: null, output: null } as unknown as PortalStatus;
      const panel = await mountDialog();
      await until(() => all('[data-testid="portal-row"]', panel()).length === 1, "Portal's row");
      const row = () => one('[data-testid="portal-row"]', panel());
      expect(text(row())).toContain("https://desk.portal.example");
      const toggle = () => matchingButton("Settings", row());
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      await click(toggle());
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      expect(text(row())).toContain("Stop");
      await page.render(null);
      portalNow = null;
      const without = await mountDialog();
      await flushActs(4);
      expect(all('[data-testid="portal-row"]', without())).toHaveLength(0);
    });
  });

  it("offers only the ways this window can use: the relay to its owner on a direct page, Tailscale and SSH where PCs are added from", () => {
    const off = relayState({ ...ONLINE, phase: "off" });
    expect(connectTabs({ sshOffered: true, relay: off, readOnly: false })).toEqual(["relay", "tailscale", "ssh"]);
    expect(connectTabs({ sshOffered: false, relay: relayState(), readOnly: false })).toEqual(["relay"]);
    expect(connectTabs({ sshOffered: true, relay: { ...off, unsupported: true }, readOnly: false })).toEqual(["tailscale", "ssh"]);
    expect(connectTabs({ sshOffered: false, relay: relayState(), readOnly: true })).toEqual([]);
    inRelayShell(page);
    expect(connectTabs({ sshOffered: false, relay: relayState(), readOnly: false })).toEqual([]);
  });

  it("opens on its first way, the relay only where the page has the account; a waiting notice on the relay tab only where it can show it", () => {
    const tabs = ["relay", "tailscale", "ssh"] as const;
    expect([
      openingTab({ tabs, noticeWaiting: false, hasAccount: true }),
      openingTab({ tabs, noticeWaiting: false, hasAccount: false }),
      openingTab({ tabs: ["relay"], noticeWaiting: false, hasAccount: false }),
      openingTab({ tabs, noticeWaiting: true, hasAccount: true }),
      openingTab({ tabs: ["tailscale", "ssh"], noticeWaiting: true, hasAccount: true }),
      openingTab({ tabs: [], noticeWaiting: false, hasAccount: true }),
    ]).toEqual(["relay", "tailscale", "relay", "relay", "tailscale", null]);
  });

  it("opens on the Ovis relay tab when the setup checklist's Connect your phone asked for it, account or not; Tailscale only when picked", async () => {
    const { askAddConnection, takeAddConnection } = await import("../lib/addConnectionRequest.ts");
    let asked = 0;
    const heard = () => { asked += 1; };
    window.addEventListener("ovis:add-connection", heard);
    try { askAddConnection("relay"); } finally { window.removeEventListener("ovis:add-connection", heard); }
    const tab = takeAddConnection();
    expect([asked, tab, takeAddConnection()]).toEqual([1, "relay", null]);
    expect(openingTab({ tabs: ["relay", "tailscale", "ssh"], noticeWaiting: false, hasAccount: false, asked: tab })).toBe("relay");
    expect(openingTab({ tabs: ["tailscale", "ssh"], noticeWaiting: false, hasAccount: false, asked: tab })).toBe("tailscale");
  });

  it("a sign-in to the account this PC is already in closes the sheet and leaves Settings open, unless the setup checklist opened the sheet", () => {
    expect([closedBySignIn(true, null), closedBySignIn(true, "relay"), closedBySignIn(false, null), closedBySignIn(false, "relay")])
      .toEqual(["sheet", "settings", "nothing", "nothing"]);
  });

  it("the QR code of a PC in an account opens its page in the hosted app with this page's sign-in, and carries nothing else", () => {
    expect(signInLink("https://app.ovis.sh", SERVER_ID, "github")).toBe(`https://app.ovis.sh/s/${SERVER_ID}/#sign-in=github`);
    expect(signInLink("https://app.ovis.sh/some/path?x=1", SERVER_ID, null)).toBe(`https://app.ovis.sh/s/${SERVER_ID}/`);
  });

  it("pairs a device without signing in with the code wherever the window may pair, and with no address offers the one Tailscale step that makes one", () => {
    const owner = { readOnly: false, canPair: true, portal: null };
    expect(localWays({ ...owner, plan: { kind: "missing" } })).toEqual({ address: null, tailscaleStep: { kind: "missing" }, code: true, portal: false, any: true });
    const command = { kind: "command", command: "tailscale serve --bg --https=443 http://127.0.0.1:7317", url: "https://desk.example.ts.net" } as const;
    expect(localWays({ ...owner, plan: command }).tailscaleStep).toEqual(command);
    const served = localWays({ ...owner, plan: { kind: "served", url: "https://desk.example.ts.net" } });
    expect([served.address, served.tailscaleStep, served.code]).toEqual(["https://desk.example.ts.net", null, true]);
    const portal = { supported: true, phase: "running", usable: true, blocked: null } as unknown as PortalStatus;
    expect(localWays({ ...owner, portal, plan: { kind: "unknown" } })).toEqual({ address: null, tailscaleStep: null, code: true, portal: true, any: true });
    expect(localWays({ readOnly: true, canPair: true, portal: null, plan: { kind: "stopped" } }).any).toBe(false);
    expect(localWays({ readOnly: false, canPair: false, portal: null, plan: { kind: "unknown" } }).any).toBe(false);
    inRelayShell(page);
    expect(localWays({ ...owner, plan: { kind: "missing" } })).toEqual({ address: null, tailscaleStep: null, code: true, portal: false, any: true });
  });

  const ssh = (destination: string, extra: Partial<Machine> = {}): Machine => ({ id: destination, name: destination, kind: "ssh", target: { destination }, enabled: true, state: "disconnected", error: null, snapshot: null, ...extra });
  function Tailscale({ machines, onAddPc }: { machines: readonly Machine[]; onAddPc: (preset?: AddPcPreset) => void }) {
    return <TailscaleTab found={useFoundPcs(machines)} onAddPc={onAddPc} />;
  }
  function Reachable({ machines, accountPcs, onAddPc }: { machines: readonly Machine[]; accountPcs: ReadonlySet<string>; onAddPc: (preset?: AddPcPreset) => void }) {
    return <ReachablePcList found={useFoundPcs(machines)} accountPcs={accountPcs} onAddPc={onAddPc} />;
  }
  function Ssh({ machines, onAddPc, onConnectMachine }: { machines: readonly Machine[]; onAddPc: (preset?: AddPcPreset) => void; onConnectMachine: (machine: Machine) => void }) {
    return <SshTab found={useFoundPcs(machines)} machines={machines} onAddPc={onAddPc} onConnectMachine={onConnectMachine} />;
  }
  function Both({ machines, onAddPc = () => undefined }: { machines: readonly Machine[]; onAddPc?: (preset?: AddPcPreset) => void }) {
    const found = useFoundPcs(machines);
    return <><TailscaleTab found={found} onAddPc={onAddPc} /><SshTab found={found} machines={machines} onAddPc={onAddPc} onConnectMachine={() => undefined} /></>;
  }

  it("lists only the PCs of the Tailscale login: Connect opens Add PC with that address, an added one says so", async () => {
    tailnetOutdated = false; tailnetRelay = null;
    const added: (AddPcPreset | undefined)[] = [];
    await mount(<Tailscale machines={[]} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    expect(requests).toContain("/api/machines/ssh-candidates");
    expect(text(document.body)).not.toContain("nuc12");
    await click(one<HTMLButtonElement>('[aria-label="Connect winvm"]'));
    expect(added).toEqual([{ destination: "winvm.tail.ts.net", name: "winvm" }]);
    await page.render(null);
    await mount(<Tailscale machines={[ssh("winvm.tail.ts.net", { state: "connected" })]} onAddPc={() => undefined} />);
    await flushActs();
    expect(all<HTMLButtonElement>('[aria-label="Connect winvm"]')).toHaveLength(0);
    expect(text(document.body)).toContain("Added");
  });

  it("lists an ssh config host written as a tailnet IP by its Tailscale name and MagicDNS name, and adds it under that name at that IP", async () => {
    tailnetOutdated = false;
    extraCandidates = [{ name: "100.123.228.51", destination: "100.123.228.51", detail: "devswha@100.123.228.51", source: "ssh_config", tailnet: "old-desktop.tail.ts.net" }];
    const added: (AddPcPreset | undefined)[] = [];
    await mount(<Tailscale machines={[]} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    const row = all('[class="connect-found-row"]').find((node) => text(node).includes("old-desktop"))!;
    expect([text(one('[class="connect-found-name"]', row)), text(one('[class="connect-found-detail"]', row))])
      .toEqual(["old-desktop", "100.123.228.51 · old-desktop.tail.ts.net"]);
    await click(one<HTMLButtonElement>('[aria-label="Connect old-desktop"]'));
    expect(added).toEqual([{ destination: "100.123.228.51", name: "old-desktop" }]);
  });

  it("Connect opens SSH without requesting a relay add even when the Tailscale peer is online", async () => {
    tailnetOutdated = false;
    const onAdd = mock(() => {});
    await mount(<Tailscale machines={[]} onAddPc={onAdd} />);
    await flushActs();
    requests.length = 0;
    await click(one<HTMLButtonElement>('[aria-label="Connect winvm"]'));
    await flushActs();
    expect(onAdd).toHaveBeenCalledWith({ destination: "winvm.tail.ts.net", name: "winvm" });
    expect(requests).not.toContain("/api/machines/tailnet");
  });

  it("holds a Tailscale PC's Connect until its Ovis is known, so an older one is not added meanwhile", async () => {
    const answer = Promise.withResolvers<void>();
    tailnetAnswer = answer.promise;
    tailnetOutdated = false;
    await mount(<Tailscale machines={[]} onAddPc={() => undefined} />);
    await flushActs();
    expect(one<HTMLButtonElement>('[aria-label="Connect winvm"]').disabled).toBe(true);
    await act(async () => { answer.resolve(); });
    await flushActs();
    expect(one<HTMLButtonElement>('[aria-label="Connect winvm"]').disabled).toBe(false);
  });

  it("tells a Tailscale PC with an older Ovis, one row with the ssh config host that reaches it, to update it there instead of offering Connect", async () => {
    extraCandidates = [{ name: "lab", destination: "lab", detail: "rise@winvm.tail.ts.net", source: "ssh_config", tailnet: "winvm.tail.ts.net" }];
    await mount(<Tailscale machines={[]} onAddPc={() => undefined} />);
    await flushActs();
    expect(all<HTMLButtonElement>('[aria-label="Connect winvm"]')).toHaveLength(0);
    expect(all("span").filter((node) => text(node) === "Update Ovis on that PC to 0.5 first.")).toHaveLength(1);
  });

  it("lists one row per Tailscale PC: the config aliases the server resolved to it go under its machine name, Connect opening the first", async () => {
    tailnetOutdated = false;
    extraCandidates = [
      { name: "mymac", destination: "mymac", detail: "me@100.64.0.7", source: "ssh_config", tailnet: "macbookpro.tail.ts.net", user: "me" },
      { name: "macbook", destination: "macbook", detail: "me@macbookpro.tail.ts.net", source: "ssh_config", tailnet: "macbookpro.tail.ts.net", user: "me" },
    ];
    const added: (AddPcPreset | undefined)[] = [];
    await mount(<Tailscale machines={[]} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    const rows = all('[class="connect-found-row"]');
    expect(rows.map((row) => text(one('[class="connect-found-name"]', row)))).toEqual(["winvm", "macbookpro"]);
    expect(one("ul").className).toBe("connect-found-list connect-reach-list");
    expect(all('[class="connect-found-detail"] wbr', rows[1]!).length).toBeGreaterThan(2);
    await click(one<HTMLButtonElement>('[aria-label="Connect macbookpro"]'));
    expect(added).toEqual([{ destination: "mymac", name: "macbookpro" }]);
    await page.render(null);
    await mount(<Tailscale machines={[ssh("macbook")]} onAddPc={() => undefined} />);
    await flushActs();
    expect(all<HTMLButtonElement>('[aria-label="Connect macbookpro"]')).toHaveLength(0);
  });

  it("lists in the relay tab the Tailscale PCs and ssh config hosts as one list, each with its way: Add opens Add PC for that host", async () => {
    tailnetOutdated = false; tailnetServerId = "srv_winvm";
    extraCandidates = [
      { name: "mymac", destination: "mymac", detail: "me@100.64.0.7", source: "ssh_config", tailnet: "macbookpro.tail.ts.net", user: "me" },
      { name: "macbook", destination: "macbook", detail: "me@macbookpro.tail.ts.net", source: "ssh_config", tailnet: "macbookpro.tail.ts.net", user: "me" },
    ];
    const added: (AddPcPreset | undefined)[] = [];
    await mount(<Reachable machines={[]} accountPcs={new Set(["srv_winvm"])} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    const rows = all('[class="connect-found-row"]');
    const cell = (row: Element, className: string) => text(one(`[class="${className}"]`, row));
    expect(rows.map((row) => [cell(row, "connect-found-name"), cell(row, "connect-found-detail")])).toEqual([
      ["nuc12", "SSH config · rise@100.127.218.1"],
      ["winvm", "Tailscale · winvm.tail.ts.net"],
      ["macbookpro", "Tailscale · mymac · me@macbookpro.tail.ts.net"],
    ]);
    expect(one("ul").className).toBe("connect-found-list connect-reach-list");
    expect(all('[class="connect-found-detail"] wbr', rows[2]!).length).toBeGreaterThan(2);
    expect(text(rows[1]!)).toContain("In your account");
    expect(all<HTMLButtonElement>('[aria-label="Add winvm"]')).toHaveLength(0);
    await click(one<HTMLButtonElement>('[aria-label="Add macbookpro"]'));
    await click(one<HTMLButtonElement>('[aria-label="Add nuc12"]'));
    expect(added).toEqual([{ destination: "mymac", name: "macbookpro" }, { destination: "nuc12", name: "nuc12" }]);
    const field = one<HTMLInputElement>("input");
    expect(field.placeholder).toBe("user@host");
    await page.type(field, "root@hosthatch ");
    await act(async () => { submitForm(page, one<HTMLFormElement>("form")); });
    expect(added.at(-1)).toEqual({ destination: "root@hosthatch" });
    await page.type(one<HTMLInputElement>("input"), "https://desk.tail.ts.net:7317");
    await act(async () => { submitForm(page, one<HTMLFormElement>("form")); });
    expect([added.length, text(one('[role="alert"]'))]).toEqual([3, "Enter an SSH address, such as user@host."]);
    await page.type(one<HTMLInputElement>("input"), "me@desk");
    expect(all('[role="alert"]')).toHaveLength(0);
  });

  it("in the relay tab's list, keeps an alias on another port of a Tailscale PC a row of its own: Add on the PC opens the PC", async () => {
    tailnetOutdated = false;
    extraCandidates = [{ name: "winvm-wsl", destination: "winvm-wsl", detail: "rise@winvm.tail.ts.net", source: "ssh_config", tailnet: "winvm.tail.ts.net", user: "rise", port: 2222 }];
    const added: (AddPcPreset | undefined)[] = [];
    await mount(<Reachable machines={[]} accountPcs={new Set()} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    expect(all('[class="connect-found-row"]').map((row) => text(one('[class="connect-found-detail"]', row))))
      .toEqual(["SSH config · rise@100.127.218.1", "Tailscale · winvm.tail.ts.net", "Tailscale · rise@winvm.tail.ts.net:2222"]);
    await click(one<HTMLButtonElement>('[aria-label="Add winvm"]'));
    await click(one<HTMLButtonElement>('[aria-label="Add winvm-wsl"]'));
    expect(added).toEqual([{ destination: "winvm.tail.ts.net", name: "winvm" }, { destination: "winvm-wsl", name: "winvm-wsl" }]);
  });

  it("in the relay tab's list, says what keeps a PC from being added: here already, or an older Ovis", async () => {
    tailnetOutdated = true;
    await mount(<Reachable machines={[ssh("nuc12")]} accountPcs={new Set()} onAddPc={() => undefined} />);
    await flushActs();
    const rows = all('[class="connect-found-row"]');
    expect(rows.map((row) => row.getAttribute("data-reachable-state"))).toEqual(["added", "outdated"]);
    expect(text(rows[0]!)).toContain("Added");
    expect(text(rows[1]!)).toContain("Update Ovis on that PC to 0.5 first.");
    expect(all('button[aria-label^="Add "]')).toHaveLength(0);
  });

  it("in the relay tab's list, offers Add again for a PC saved here whose own Ovis is not in the account, on the PC already saved", async () => {
    tailnetOutdated = false;
    const added: (AddPcPreset | undefined)[] = [];
    await mount(<Reachable machines={[ssh("nuc12", { server_id: "srv_nuc" })]} accountPcs={new Set()} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    expect(all('[class="connect-found-row"]')[0]!.getAttribute("data-reachable-state")).toBe("open");
    await click(one<HTMLButtonElement>('[aria-label="Add nuc12"]'));
    expect(added).toEqual([{ destination: "nuc12", name: "nuc12", machine_id: "nuc12" }]);
  });

  const openByAddress = () => click(matchingButton("Add by address"));
  const typeAddress = (value: string) => page.type(inputs()[1]!, value);
  const typeOtp = (value: string) => page.type(one<HTMLInputElement>('input[autocomplete="one-time-code"]'), value);
  const submitAddress = async () => { await act(async () => { submitForm(page, forms()[1]!); }); };

  it("takes user@host in its field, and another PC's https address behind Add by address with the code that PC shows, opening it here", async () => {
    const added: (AddPcPreset | undefined)[] = [];
    const connected: Machine[] = [];
    await mount(<Ssh machines={[]} onAddPc={(preset) => { added.push(preset); }} onConnectMachine={(machine) => { connected.push(machine); }} />);
    await flushActs();
    const kind = () => all("[data-address-kind]").map((node) => node.getAttribute("data-address-kind"));
    expect(kind()).toEqual([]);
    await openByAddress();
    expect(kind()).toEqual(["ovis"]);
    expect(text(one('[data-address-kind="ovis"]'))).toBe("The code is on that PC under Pair with a code.");
    await typeAddress("https://desk.tail.ts.net:7317");
    expect(inputs()[2]!.getAttribute("autocomplete")).toBe("one-time-code");
    addressRefusal = "address_pc_wrong_code";
    await typeOtp("123450 ");
    await submitAddress();
    expect(addressAsked).toEqual([{ address: "https://desk.tail.ts.net:7317", code: "123450" }]);
    expect(text(one('[role="alert"]'))).toBe("That code is wrong, spent or expired. Show a new code on that PC and type it.");
    expect([one<HTMLInputElement>('input[autocomplete="one-time-code"]').value, connected]).toEqual(["123450 ", []]);
    addressRefusal = null;
    await typeOtp("123456");
    await submitAddress();
    expect(addressAsked.at(-1)).toEqual({ address: "https://desk.tail.ts.net:7317", code: "123456" });
    expect(connected.map((machine) => [machine.id, machine.kind])).toEqual([["desk", "address"]]);
    expect([one<HTMLInputElement>('input[autocomplete="one-time-code"]').value, added]).toEqual(["", []]);
    for (const written of ["https:desk.tail.ts.net", "HTTP:/desk"]) {
      await page.type(inputs()[0]!, written);
      await act(async () => { submitForm(page, forms()[0]!); });
      expect(inputs()[1]!.value).toBe(written);
    }
    expect(added).toEqual([]);
    await page.type(inputs()[0]!, " dev@10.0.0.5 ");
    expect(kind()).toContain("ssh");
    await act(async () => { submitForm(page, forms()[0]!); });
    expect(added).toEqual([{ destination: "dev@10.0.0.5" }]);
  });

  it("words every refusal of an address in the app's language, and pairs once however often Connect is pressed", async () => {
    await mount(<Ssh machines={[]} onAddPc={() => undefined} onConnectMachine={() => undefined} />);
    await flushActs();
    await openByAddress();
    await typeAddress("https://desk.tail.ts.net");
    await typeOtp("123456");
    const words: Record<string, string> = {
      address_pc_address: "Enter only that PC's Ovis address, starting with https://",
      address_pc_target: "That address cannot be another PC's Ovis.",
      address_pc_code: "Type the six-digit code that PC shows.",
      address_pc_wrong_code: "That code is wrong, spent or expired. Show a new code on that PC and type it.",
      address_pc_waiting: "That PC refuses codes for a while after wrong ones. Wait a minute, then try again.",
      address_pc_unreachable: "No PC answered at that address. Check it, and that Ovis runs there.",
      address_pc_not_ovis: "No Ovis that pairs devices answered at that address. Update Ovis there, or check the address.",
      address_pc_added: "That PC is already added.",
      address_pc_self: "That address is this PC's own Ovis.",
      invalid_body: "That PC could not be added. Try again.",
    };
    for (const [refusal, said] of Object.entries(words)) {
      addressRefusal = refusal;
      await submitAddress();
      expect([refusal, text(one('[role="alert"]'))]).toEqual([refusal, said]);
    }
    addressAsked = [];
    const gate = Promise.withResolvers<void>();
    addressGate = gate.promise;
    await act(async () => { submitForm(page, forms()[1]!); submitForm(page, forms()[1]!); });
    await act(async () => { gate.resolve(); });
    await flushActs();
    expect(addressAsked).toHaveLength(1);
  });

  it("sends a pairing code only from a secure page, never one typed for another address, and takes it as that PC shows it", async () => {
    const mountDirect = async () => { await mount(<Ssh machines={[]} onAddPc={() => undefined} onConnectMachine={() => undefined} />); await flushActs(); await openByAddress(); };
    (window as { isSecureContext: boolean }).isSecureContext = false;
    await mountDirect();
    await typeAddress("https://desk.tail.ts.net");
    expect([inputs()[2]!.disabled, one<HTMLButtonElement>('[type="submit"]', forms()[1]!).disabled]).toEqual([true, true]);
    expect(text(document.body)).toContain("Needs HTTPS or localhost.");
    await typeOtp("123456");
    await submitAddress();
    expect(addressAsked).toEqual([]);
    await page.render(null);
    (window as { isSecureContext: boolean }).isSecureContext = true;
    await mountDirect();
    await typeAddress("https://desk.tail.ts.net");
    await typeOtp("012 345");
    await typeAddress("https://other.tail.ts.net");
    expect(one<HTMLInputElement>('input[autocomplete="one-time-code"]').value).toBe("");
    await typeOtp("012 345");
    await submitAddress();
    expect(addressAsked).toEqual([{ address: "https://other.tail.ts.net", code: "012345" }]);
  });

  it("drops an answer for an address that was changed meanwhile, and words a malformed one", async () => {
    const connected: string[] = [];
    await mount(<Ssh machines={[]} onAddPc={() => undefined} onConnectMachine={(machine) => { connected.push(machine.id); }} />);
    await flushActs();
    const alerts = () => all('[role="alert"]').map(text);
    await openByAddress();
    await typeAddress("https://alpha.tail.ts.net");
    let d = Promise.withResolvers<void>();
    addressGate = d.promise;
    addressRefusal = "address_pc_wrong_code";
    await typeOtp("123456");
    await submitAddress();
    await typeAddress("https://beta.tail.ts.net");
    await act(async () => { d.resolve(); });
    await flushActs();
    expect(alerts()).toEqual([]);
    addressRefusal = null;
    d = Promise.withResolvers<void>();
    addressGate = d.promise;
    await typeOtp("123456");
    await submitAddress();
    await typeAddress("https://gamma.tail.ts.net");
    await act(async () => { d.resolve(); });
    await flushActs();
    expect(connected).toEqual([]);
    addressGate = null;
    addressAnswer = {};
    await typeOtp("123456");
    await submitAddress();
    expect([alerts(), connected]).toEqual([["That PC could not be added. Try again."], []]);
  });

  it("offers the ssh config hosts and the PCs saved in herdr one press each, and no outside guide link (the docs keep it)", async () => {
    const added: (AddPcPreset | undefined)[] = [], connected: string[] = [];
    await mount(<Ssh machines={[ssh("build-box", { herdr_profile_id: "p1", action_required: "connect" })]} onAddPc={(preset) => { added.push(preset); }} onConnectMachine={(machine) => { connected.push(machine.id); }} />);
    await flushActs();
    expect(buttons()).toEqual(["Connect", "Add by address", "build-box", "nuc12"]);
    await click(button("nuc12"));
    expect(added).toEqual([{ destination: "nuc12", name: "nuc12" }]);
    await click(button("build-box"));
    expect([connected, all("a")]).toEqual([["build-box"], []]);
  });

  it("in SSH, says an added host is added and an older-Ovis Tailscale host needs an update, in words, and offers neither", async () => {
    extraCandidates = [{ name: "lab", destination: "lab", detail: "rise@winvm.tail.ts.net", source: "ssh_config", tailnet: "winvm.tail.ts.net" }];
    await mount(<Ssh machines={[ssh("nuc12")]} onAddPc={() => undefined} onConnectMachine={() => undefined} />);
    await flushActs();
    expect(buttons()).toEqual(["Connect", "Add by address", "lab"]);
    expect(button("lab").disabled).toBe(true);
    expect(text(document.body)).toContain("nuc12 · Added");
    expect(text(document.body)).toContain("lab: Update Ovis on that PC to 0.5 first.");
  });

  it("reads the found PCs once for both tabs, so they agree, and the one Try again, the Tailscale tab's, reads them again for both", async () => {
    candidatesRefused = "boom";
    extraCandidates = [{ name: "lab", destination: "lab", detail: "rise@winvm.tail.ts.net", source: "ssh_config", tailnet: "winvm.tail.ts.net" }];
    await mount(<Both machines={[]} />);
    await flushActs();
    const reads = () => count("/api/machines/ssh-candidates") + count("/api/machines/tailnet");
    const retries = () => all<HTMLButtonElement>("button").filter((node) => text(node).includes("Try again"));
    expect([reads(), retries().length]).toEqual([2, 1]);
    candidatesRefused = null;
    await click(retries()[0]!);
    await flushActs();
    expect([reads(), retries().length]).toEqual([4, 0]);
    expect(all("span").filter((node) => text(node) === "Update Ovis on that PC to 0.5 first.")).toHaveLength(1);
    expect(text(document.body)).toContain("lab: Update Ovis on that PC to 0.5 first.");
  });

  it("says where the list can be seen when the server keeps it from this window, and still takes a typed address", async () => {
    const hint = "See the PCs this PC knows on this PC itself, or from a device paired with it directly.";
    const added: (AddPcPreset | undefined)[] = [];
    candidatesRefused = "owner_only";
    await mount(<Both machines={[]} onAddPc={(preset) => { added.push(preset); }} />);
    await flushActs();
    expect(all("p").filter((node) => text(node) === hint)).toHaveLength(1);
    await page.type(one<HTMLInputElement>("input"), "mymac");
    await act(async () => { submitForm(page, one<HTMLFormElement>("form")); });
    expect(added).toEqual([{ destination: "mymac" }]);
    await page.render(null);
    candidatesRefused = "read_only";
    await mount(<Tailscale machines={[]} onAddPc={() => {}} />);
    await flushActs();
    expect(text(document.body)).not.toContain(hint);
    expect(text(document.body)).not.toContain("No other PC of this Tailscale login was found.");
  });

  it("without the Ovis account here, the relay tab keeps the relay's own pairing: its switch, QR code and code to type", async () => {
    const tab = (relay: RelayState) => <RelayTab relay={relay} closesGate={false} signedIn={false} joinBySignIn={false} account={null} phone={false} />;
    await mount(tab(relayState()));
    await flushActs();
    expect([all(relaySwitch + '[aria-checked="true"]').length, qrCodes().length]).toEqual([1, 1]);
    expect(text(document.body)).toContain("7K3QD-M2XHA");
    expect(buttons()).not.toContain("Sign in to Ovis");
    await mount(tab(relayState({ ...ONLINE, phase: "off" })));
    expect(all(relaySwitch + '[aria-checked="false"]')).toHaveLength(1);
  });

  it("keeps the desktop's relay QR code up front, with no self-pairing", async () => {
    await mount(<RelayRoute relay={relayState()} readOnly={false} />);
    expect(qrCodes()).toHaveLength(1);
    expect(buttons()).not.toContain("Use the relay on this phone");
  });
});

describe("sameNameRelayDevice", () => {
  const device = (extra: Partial<PairedDevice>): PairedDevice => ({ id: "a", label: "iPhone · Safari", role: "drive", created_at: "2026-10-01T00:00:00Z", last_seen_at: null, current: false, ...extra });
  it("names a relay device under this phone's label, never this session's own or a direct one", () => {
    expect(sameNameRelayDevice([device({ via_relay: true })], "iPhone · Safari")).toBe("iPhone · Safari");
    expect(sameNameRelayDevice([device({})], "iPhone · Safari")).toBeNull();
    expect(sameNameRelayDevice([device({ via_relay: true, current: true })], "iPhone · Safari")).toBeNull();
    expect(sameNameRelayDevice([device({ via_relay: true, label: "Pixel 9" })], "iPhone · Safari")).toBeNull();
  });
});

// The relay tab where the page has an Ovis account: the relay's QR code behind a press. A signed-in device that scans
// it puts a PC in no account into its own, so nothing is minted before the press, the code is ended when the QR code
// comes down, and the tab then says which account the PC joined and by which device (docs/account.md, "Adding a PC").
describe("the relay tab's QR code behind a press", () => {
  const ACCOUNT_ID = "acct_0123456789abcdefgh";
  const OTHER_ACCOUNT = "acct_stranger_000000000";
  const SERVICE = { service: "https://account.ovis.example", onOpen: () => undefined, onSignedIn: () => undefined };
  let page: Page;
  let requests: string[], ended: unknown[], keptAlive: string[], removed: string[], offerMarks: (string | null)[], held: boolean[];
  let devices: PairedDevice[];
  let pcAccount: string | null, pcProvider: string | null, offerAccount: string | null | undefined;
  let codePending: boolean, hidden: boolean, endsPairings: boolean, removable: boolean, revokedAll: number;
  let statusGate: Promise<void>, offerAnswer: (() => Response | Promise<Response>) | null, listing: "ok" | "refused" | "silent";

  const device = (extra: Partial<PairedDevice> = {}): PairedDevice => ({ id: "a", label: "Laptop · Chrome", role: "drive", created_at: "2026-10-01T00:00:00Z", last_seen_at: null, current: false, ...extra });
  const phoneDevice = (extra: Partial<PairedDevice> = {}) => device({ id: "b", label: "iPhone · Safari", created_at: "2026-11-10T00:00:00Z", via_relay: true, ...extra });
  const tabletDevice = (extra: Partial<PairedDevice> = {}) => device({ id: "c", label: "Tablet · Chrome", created_at: "2026-11-10T00:00:02Z", ...extra });

  beforeEach(() => {
    page = openPage("https://workstation.example.ts.net/");
    jest.useFakeTimers();
    requests = []; ended = []; held = []; keptAlive = []; removed = []; offerMarks = [];
    devices = [device()]; pcAccount = null; pcProvider = null; offerAccount = undefined;
    codePending = true; hidden = false; endsPairings = true; removable = true; revokedAll = 0;
    statusGate = Promise.resolve(); offerAnswer = null; listing = "ok";
    page.mirrorGlobals(["HTMLElement", "Event", "CustomEvent"]);
    page.stubGlobals({ indexedDB: fakeIndexedDB().factory });
    stubProperties(page.window.navigator, {
      languages: ["en"],
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
      maxTouchPoints: 0,
    });
    stubProperties(page.window.document, { get hidden() { return hidden; } });
    Object.assign(page.window, { setTimeout, clearTimeout, setInterval, clearInterval });
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input instanceof Request ? input.url : input), "https://workstation.example.ts.net").pathname;
      requests.push(path);
      if (init?.keepalive === true) keptAlive.push(path);
      const expires_at = new Date(Date.now() + 600_000).toISOString();
      if (path === "/api/account/status") {
        await statusGate;
        return Response.json({ account: pcAccount, ...(pcProvider === null ? {} : { account_provider: pcProvider }), unlinked: [], removals: [], adds: [], blocked: [] });
      }
      if (path === "/api/relay") return Response.json(ONLINE);
      if (path === "/api/devices") return Response.json({ devices });
      if (path.startsWith("/api/devices/") && init?.method === "DELETE") {
        if (!removable) return Response.json({ error: { code: "busy", message: "not now" } }, { status: 500 });
        const id = decodeURIComponent(path.slice("/api/devices/".length));
        if (!devices.some((entry) => entry.id === id)) return Response.json({ error: { code: "not_found", message: "no such device" } }, { status: 404 });
        removed.push(id);
        devices = devices.filter((entry) => entry.id !== id);
        return new Response(null, { status: 204 });
      }
      if (path === "/api/relay/code") return Response.json({ code: "7K3QD-M2XHA", expires_at, server_id: SERVER_ID });
      if (path === "/api/devices/pair/start") return Response.json({ code: "246813", expires_at });
      if (path === "/api/relay/offer") {
        offerMarks.push(new Headers(input instanceof Request ? input.headers : init?.headers).get("x-ovis-no-account-only"));
        return offerAnswer?.() ?? Response.json({ url: OFFER_URL, expires_at, ...(offerAccount === undefined ? {} : { account: offerAccount }) });
      }
      if (path === "/api/relay/code/cancel") return Response.json({ ok: true });
      if (path === "/api/devices/pair/cancel" && endsPairings) {
        ended.push(JSON.parse(String(init?.body)));
        const cancelled = codePending;
        codePending = false;
        return Response.json({ ok: true, cancelled });
      }
      if (path === "/api/devices/revoke-all") { devices = []; pcAccount = null; return Response.json({ revoked: 2 }); }
      if (path === "/v1/pcs") return listing === "silent" ? new Promise<Response>(() => {}) : Response.json({ pcs: [] });
      if (path === `/v1/pcs/${SERVER_ID}` && init?.method === "PUT") return listing === "ok" ? Response.json({}) : Response.json({ error: { code: "unavailable" } }, { status: 503 });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    };
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(fetch, { preconnect: globalThis.fetch.preconnect }));
    return indexedAccountStore.set("session", { service: SERVICE.service, account: ACCOUNT_ID, provider: "github", access_token: "access", refresh_token: "refresh", expires_at: Date.now() + 365 * 86_400_000 });
  });

  afterEach(async () => {
    await page.render(null);
    resetAccountQrWatch();
    mock.restore();
    jest.useRealTimers();
    await page.close();
  });

  interface TabOptions { signedIn?: boolean; accountId?: string | null; joinBySignIn?: boolean; relay?: RelayState; active?: boolean; pcAdd?: PcAccountStatus["pcAddFromAccount"]; provider?: "github" | "google"; addsOverSsh?: boolean }
  const thisPc = { id: "local", kind: "local", name: "Desk", server_id: SERVER_ID } as unknown as Machine;
  const tab = ({ signedIn = true, accountId = signedIn ? ACCOUNT_ID : null, joinBySignIn = false, relay = relayState(), active = true, pcAdd, provider, addsOverSsh = false }: TabOptions = {}) => (
    <SettingsProvider>
      <RelayTab relay={relay} closesGate={false} signedIn={signedIn} accountId={accountId} joinBySignIn={joinBySignIn} machines={[thisPc]} {...(provider ? { provider } : {})} account={pcAdd ? { ...SERVICE, opensAll: () => true } : SERVICE} phone={false} active={active} addsOverSsh={addsOverSsh}
        {...(pcAdd ? { onConnectMachine: () => {}, pcAddFromAccount: pcAdd } : {})}
        onPairingHeld={(next) => { held.push(next); }} onRevokedAll={() => { revokedAll += 1; }} />
    </SettingsProvider>
  );
  const flush = () => flushActs(6);
  const mount = async (options?: TabOptions) => { await page.render(tab(options)); await flush(); };
  const unmount = async () => { await page.render(null); await flush(); };
  const advance = async (ms: number) => { await act(async () => { jest.advanceTimersByTime(ms); }); await flush(); };
  const section = () => one('[data-testid="connect-account-qr"]');
  const joinedNotice = () => one('[data-testid="connect-account-joined"]');
  const aloneNotice = () => one('[data-testid="connect-account-alone"]');
  const buttons = () => all<HTMLButtonElement>("button", section()).filter((node) => node.closest('[data-testid="connect-pc-address"]') === null).map((node) => text(node).trim());
  const press = async (label: string) => {
    const found = all<HTMLButtonElement>("button", section()).filter((node) => text(node).trim() === label);
    expect(found.map(text)).toEqual([label]);
    await click(found[0]!);
    await flush();
  };
  const openQr = async (options?: TabOptions) => { await mount(options); await press("Phone QR code"); };
  const setVisibility = async (isHidden: boolean) => {
    hidden = isHidden;
    await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
  };
  const pairAlone = async (extra?: Partial<PairedDevice>, options?: TabOptions) => {
    await openQr(options);
    devices = [...devices, phoneDevice(extra)];
    await advance(ACCOUNT_QR_POLL_MS);
    await advance(ACCOUNT_QR_ALONE_MS);
  };
  const joinWithPhone = async (account = ACCOUNT_ID, options?: TabOptions) => {
    await openQr(options);
    devices = [...devices, phoneDevice({ account })];
    pcAccount = account;
    await advance(ACCOUNT_QR_POLL_MS);
  };
  const count = (path: string) => requests.filter((request) => request === path).length;
  const minted = () => requests.filter((path) => path === "/api/relay/code" || path === "/api/relay/offer" || path === "/api/devices/pair/start");

  it("signed in to a bound PC's own account, the tab is the signed-in line and the phone's QR code: no list of the account's PCs, no prompt", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ pcAdd: true, joinBySignIn: true, provider: "github" });
    expect([all('[class*="relay-account-pcs"]').length, qrCodes().length, all('[data-testid="connect-other-account"]').length, all<HTMLButtonElement>("button").filter((node) => text(node) === "Add from account").length]).toEqual([0, 1, 0, 0]);
    expect(text(document.body)).not.toContain("Your account's PCs");
    expect(text(section())).toContain("This PC is in your account.");
    expect(text(document.body)).not.toContain("This PC is in an account. Add PCs from your account.");
  });

  it("signed in to a bound PC's own account, shows this PC's address in one line and copies it without a code", async () => {
    const copied: string[] = [];
    Object.defineProperty(page.window.navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
    const url = signInLink(ONLINE.app, SERVER_ID, null);
    pcAccount = ACCOUNT_ID;
    for (const options of [{ pcAdd: true, joinBySignIn: true, provider: "github" }, { pcAdd: true, joinBySignIn: true, provider: "github", addsOverSsh: true }, { signedIn: true, joinBySignIn: true }] as const) {
      copied.length = 0;
      await mount(options);
      const line = all('[data-testid="connect-pc-address"]', section());
      expect(line.map(text)).toEqual([`This PC's address${url}`]);
      const copy = all<HTMLButtonElement>("button", line[0]);
      expect(copy.map((node) => node.getAttribute("aria-label"))).toEqual(["Copy address"]);
      await click(copy[0]!);
      await flush();
      expect([copied, minted()]).toEqual([[url], []]);
      await page.render(null);
    }
    for (const options of [{ signedIn: false }, { pcAdd: true, accountId: "acct_mine_0000000000000" }] as const) {
      await mount(options);
      expect(all('[data-testid="connect-pc-address"]')).toHaveLength(0);
      await page.render(null);
    }
  });

  it("signed in to another account, a bound PC shows the sign-in buttons, one line saying why, and the phone's QR code", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ pcAdd: true, accountId: "acct_mine_0000000000000" });
    expect(all('[data-testid="connect-other-account"]').map(text)).toEqual(["This PC is in another account. Sign in the way you used when you first added this PC."]);
    for (const absent of ["This PC is in an account. Add PCs from your account.", "Sign in to this PC's account.", "If that account is not yours"]) {
      expect(text(document.body)).not.toContain(absent);
    }
    expect(all<HTMLButtonElement>("button").filter((node) => text(node) === "Add from account")).toHaveLength(0);
    expect(all('[data-testid="connect-signin"]')).toHaveLength(1);
    expect(qrCodes().map(drawnModules)).toEqual([qrModules(signInLink(ONLINE.app, SERVER_ID, null))]);
  });

  it("signed in to another account, names the way the PC's owner signed in to its account when the PC says it", async () => {
    pcAccount = ACCOUNT_ID;
    pcProvider = "github";
    await mount({ pcAdd: true, accountId: "acct_mine_0000000000000" });
    expect(all('[data-testid="connect-other-account"]').map(text)).toEqual(["This PC is in another account. Sign in with GitHub."]);
    await page.render(null);
    pcProvider = "myspace";
    await mount({ pcAdd: true, accountId: "acct_mine_0000000000000" });
    expect(all('[data-testid="connect-other-account"]').map(text)).toEqual(["This PC is in another account. Sign in the way you used when you first added this PC."]);
  });

  it("for a PC in this page's account, shows the QR code that opens this PC in the Ovis app with this page's sign-in, and asks the PC for no code", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ joinBySignIn: true, provider: "google" });
    expect(qrCodes().map(drawnModules)).toEqual([qrModules(`${new URL(ONLINE.app).origin}/s/${SERVER_ID}/#sign-in=google`)]);
    expect([all('[data-testid="connect-phone-scan"]').length, minted()]).toEqual([1, []]);
  });

  it("in this PC's own window where Add PC over SSH adds to the account, puts the account QR code first with the six digits beside it, made only on a press", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ joinBySignIn: true, provider: "github", addsOverSsh: true });
    const scan = () => one('[data-testid="connect-phone-scan"]');
    expect(qrCodes(scan()).map(drawnModules)).toEqual([qrModules(`${new URL(ONLINE.app).origin}/s/${SERVER_ID}/#sign-in=github`)]);
    expect([minted(), all('[class="compact-pair-code"]', scan()).length]).toEqual([[], 0]);
    await click(matchingButton("Get a pairing code", scan()));
    await flush();
    expect([minted(), text(one('[class="compact-pair-code"]', scan())), qrCodes().length]).toEqual([["/api/devices/pair/start"], "246 813", 1]);
    expect(all<HTMLButtonElement>("button", scan()).map((node) => text(node).trim())).toEqual(["Refresh", "Copy"]);
    const parts = [...section().children];
    const scanAt = parts.findIndex((part) => part.matches('[data-testid="connect-phone-scan"]') || part.querySelector('[data-testid="connect-phone-scan"]'));
    const noticeAt = parts.findIndex((part) => [part, ...all("p", part)].some((node) => node.matches("p") && text(node) === "This PC is in your account."));
    expect(scanAt).toBeLessThan(noticeAt);
    await page.render(null);
    requests.length = 0;
    await mount({ joinBySignIn: true, provider: "github", addsOverSsh: true, relay: relayState({ ...ONLINE, phase: "off" }) });
    expect([qrCodes().length, minted()]).toEqual([0, []]);
  });

  const sheet = (addsOverSsh: boolean) => (
    <SettingsProvider>
      <ConnectPhoneDialog {...baseDialogProps({ asked: "relay", signedIn: true, accountId: ACCOUNT_ID, provider: "github", joinBySignIn: true, account: SERVICE, machines: [thisPc], addsOverSsh, accountPcs: [SERVER_ID] })} />
    </SettingsProvider>
  );

  it("on a touch screen, draws no QR code to scan off the screen itself: this PC's address stays, and the six digits are Pair with a code's", async () => {
    Object.defineProperty(page.window, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query.includes("pointer: coarse"), addEventListener: () => {}, removeEventListener: () => {} }) });
    pcAccount = ACCOUNT_ID;
    await page.render(sheet(true));
    await flush();
    const panel = one('div[data-tab-panel="relay"]');
    expect([qrCodes(panel).length, all('[data-testid="connect-phone-scan"]', panel).length]).toEqual([0, 0]);
    expect(all('[data-testid="connect-pc-address"]', panel)).toHaveLength(1);
    expect(all<HTMLButtonElement>("button", one('[data-testid="pair-with-code"]', panel)).map((node) => text(node).trim())).toEqual(["Get a pairing code"]);
  });

  describe("a code another place of the page made, right after Add this PC", () => {
    const open = async (addsOverSsh: boolean) => { await page.render(sheet(addsOverSsh)); await flush(); };
    const relayPanel = () => one('div[data-tab-panel="relay"]');
    const digits = () => all('[class="compact-pair-code"]', relayPanel()).map(text);
    const getCode = () => all<HTMLButtonElement>("button", relayPanel()).filter((node) => text(node).trim() === "Get a pairing code");
    const guideOffer = async (code: string) => { await act(async () => { announcePairingCode({ code, expires_at: new Date(Date.now() + 600_000).toISOString() }); }); await flush(); };
    const starts = () => count("/api/devices/pair/start");

    it("draws no digits the sheet did not ask for, under the tab and on the top that comes after the add; its press makes and keeps them", async () => {
      pcAccount = ACCOUNT_ID;
      await open(false);
      expect([digits(), getCode().length]).toEqual([[], 1]);
      await guideOffer("023060");
      expect([digits(), getCode().length, starts()]).toEqual([[], 1, 0]);
      await open(true);
      expect([digits(), getCode().length]).toEqual([[], 1]);
      await click(getCode()[0]!);
      await flush();
      expect([digits(), starts()]).toEqual([["246 813"], 1]);
      await guideOffer("246813");
      expect(digits()).toEqual(["246 813"]);
    });

    it("keeps a code pressed for in this sheet before the add on screen after it", async () => {
      pcAccount = ACCOUNT_ID;
      await open(false);
      await click(getCode()[0]!);
      await flush();
      expect(digits()).toEqual(["246 813"]);
      await guideOffer("246813");
      await open(true);
      expect([digits(), getCode().length, starts()]).toEqual([["246 813"], 0, 1]);
    });
  });

  it("for a PC in an account this page cannot tell is its own, the QR code names no sign-in: the phone picks one", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ signedIn: false, provider: "github" });
    expect(qrCodes().map(drawnModules)).toEqual([qrModules(`${new URL(ONLINE.app).origin}/s/${SERVER_ID}/`)]);
    expect(minted()).toEqual([]);
  });

  it("for a PC in an account whose relay is off, shows no QR code a phone could not use", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ joinBySignIn: true, provider: "github", relay: relayState({ ...ONLINE, phase: "off" }) });
    expect(qrCodes()).toHaveLength(0);
  });

  it("unreadable PC add state shows the retry line instead of either pairing path", async () => {
    const status = await pcAccountStatus(async () => Response.json({ account: null, pc_add_from_account: "unavailable" }));
    await mount({ pcAdd: status.pcAddFromAccount, joinBySignIn: true });
    expect(text(document.body)).toContain("Can't add a PC right now. Try again in a moment.");
    for (const absent of ["Add from account", "Show the QR code", "Your account's PCs"]) expect(text(document.body)).not.toContain(absent);
    expect(minted()).toEqual([]);
  });

  it.each([
    ["signed out", { signedIn: false }],
    ["signed in, with the PC in no account", { signedIn: true }],
  ] as const)("%s: asks for no code or offer before the press, and draws the QR code after it", async (_name, options) => {
    await mount(options);
    expect([text(section()), buttons(), qrCodes().length, minted()]).toEqual(["Phone QR code", ["Phone QR code"], 0, []]);
    await press("Phone QR code");
    expect([minted(), offerMarks, qrCodes().length, all('[aria-label="Code to type"]', section()).length, buttons()])
      .toEqual([["/api/relay/offer"], ["1"], 1, 0, ["New code"]]);
    expect(text(section())).not.toContain("7K3QD-M2XHA");
  });

  it("signed in, lists this PC in the account the tab shows from the QR code's offer, and touches no pairing window", async () => {
    offerAccount = ACCOUNT_ID;
    await openQr({ signedIn: true });
    expect(qrCodes()).toHaveLength(1);
    expect(requests.indexOf(`/v1/pcs/${SERVER_ID}`)).toBeGreaterThan(requests.indexOf("/api/relay/offer"));
    expect(requests.filter((path) => path.startsWith("/api/relay/link"))).toEqual([]);
  });

  it.each([
    ["that made its code for another account", "acct_other_000000000000"],
    ["that names no account in its offer", null],
    ["on a server that does not say which account its code is for", undefined],
  ] as const)("signed in, lists nothing beside the QR code of a PC %s", async (_what, account) => {
    offerAccount = account;
    await openQr({ signedIn: true });
    expect(qrCodes()).toHaveLength(1);
    expect(requests).not.toContain(`/v1/pcs/${SERVER_ID}`);
  });

  it("signed in, lists nothing when the PC was named for another account between the tab's last read and the offer", async () => {
    offerAccount = "acct_other_000000000000";
    const stale = { ...ONLINE, account_named: true, named_account: ACCOUNT_ID } as RelayStatus;
    await openQr({ signedIn: true, relay: relayState(stale) });
    expect(qrCodes()).toHaveLength(1);
    expect(requests).not.toContain(`/v1/pcs/${SERVER_ID}`);
  });

  it("signed in, lists nothing when the account changed between the press and the QR code's offer", async () => {
    const other = "acct_other_000000000000";
    const offerGate = Promise.withResolvers<void>();
    offerAnswer = async () => { await offerGate.promise; return Response.json({ url: OFFER_URL, expires_at: new Date(Date.now() + 600_000).toISOString(), account: ACCOUNT_ID }); };
    await openQr({ signedIn: true });
    await indexedAccountStore.set("session", { service: SERVICE.service, account: other, provider: "github", access_token: "other", refresh_token: "other", expires_at: Date.now() + 86_400_000 });
    await mount({ signedIn: true, accountId: other });
    offerGate.resolve();
    await flush();
    expect(qrCodes()).toHaveLength(1);
    expect(requests).not.toContain(`/v1/pcs/${SERVER_ID}`);
  });

  it.each([
    ["the account service refuses the listing", () => { listing = "refused"; }],
    ["the account service never answers", () => { listing = "silent"; }],
    ["another tab stored another account's sign-in since the tab was drawn", () => indexedAccountStore.set("session", { service: SERVICE.service, account: "acct_other_000000000000", provider: "github", access_token: "other", refresh_token: "other", expires_at: Date.now() + 86_400_000 })],
  ] as const)("signed in, shows the QR code all the same when %s", async (what, setup) => {
    await setup();
    offerAccount = ACCOUNT_ID;
    await openQr({ signedIn: true });
    expect([qrCodes().length, ended, all('[role="alert"]', section()).length]).toEqual([1, [], 0]);
    if (what.startsWith("another")) expect(requests).not.toContain(`/v1/pcs/${SERVER_ID}`);
  });

  it.each([
    ["this browser signed in to the PC's account", { signedIn: true, joinBySignIn: true }, "mine", "This PC is in your account."],
    ["this browser signed in to another account", { signedIn: true, accountId: "acct_mine_0000000000000" }, "other", null],
    ["this browser signed out", { signedIn: false }, "unknown", null],
  ] as const)("on a PC already in an account, %s: only the QR code that opens it in the Ovis app, no button and no code asked of the PC", async (_name, options, whose, heading) => {
    pcAccount = ACCOUNT_ID;
    await mount(options);
    expect(section().getAttribute("data-account")).toBe(whose);
    if (heading !== null) expect(text(document.body)).toContain(heading);
    else expect(text(document.body)).not.toContain("This PC is in an Ovis account.");
    if (whose === "unknown") expect(text(section())).toBe("Scan it with the Ovis app on your phone");
    for (const absent of ["acct_", "Sign in to this PC's account.", "On the new device, sign in to the same Ovis account."]) expect(text(document.body)).not.toContain(absent);
    for (const absent of ["If that account is not yours", "Add with a QR code"]) expect(text(section())).not.toContain(absent);
    expect([buttons(), qrCodes().map(drawnModules), held.at(-1)]).toEqual([[], [qrModules(signInLink(ONLINE.app, SERVER_ID, null))], false]);
    await advance(ACCOUNT_QR_POLL_MS * 4);
    expect(minted()).toEqual([]);
  });

  it("a signed-out browser on a bound PC offers sign-in, not a code, and leaves the relay's switch to More settings", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ signedIn: false, relay: relayState({ ...ONLINE, phase: "off" }) });
    expect(text(document.body)).not.toContain("This PC is in an Ovis account.");
    expect([all(relaySwitch).length, minted()]).toEqual([0, []]);
    expect(text(section())).not.toContain("this PC can show its QR code");
  });

  it("a window signed out of a PC in an account shows the sign-in alone, no line above it and never the Add from account prompt beside it, and keeps the phone QR", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ signedIn: false, pcAdd: true });
    const signIn = one('[data-testid="connect-signin"]');
    expect(all('p[class*="settings-description"], p[class*="settings-hint"]', signIn).map(text)).toEqual([]);
    expect(all('[data-testid="pc-add-source-bound"]')).toHaveLength(0);
    expect(text(document.body)).not.toContain("Add from account");
    expect(text(document.body)).not.toContain("acct_");
    expect(all<HTMLButtonElement>("button", signIn).length).toBeGreaterThan(0);
    expect(qrCodes().map(drawnModules)).toEqual([qrModules(signInLink(ONLINE.app, SERVER_ID, null))]);
  });

  it("signed in on a PC already in an account, shows the relay's switch while it is not online, and never says to add this PC", async () => {
    pcAccount = ACCOUNT_ID;
    await mount({ signedIn: true, relay: relayState({ ...ONLINE, phase: "off" }) });
    expect([all(relaySwitch + '[aria-checked="false"]').length, all<HTMLButtonElement>("button").filter((node) => text(node) === "Open the account").length, section().getAttribute("data-first")]).toEqual([1, 0, null]);
    expect(text(document.body)).not.toContain("add this PC to your account");
    await mount({ signedIn: true, joinBySignIn: true });
    expect([all(relaySwitch).length, section().getAttribute("data-first")]).toEqual([0, "true"]);
  });

  it("a press on a PC that joined an account since the tab was drawn asks for no code, and says how a device is added", async () => {
    await mount();
    expect(buttons()).toEqual(["Phone QR code"]);
    devices = [device({ account: ACCOUNT_ID, via_relay: true })];
    pcAccount = ACCOUNT_ID;
    await press("Phone QR code");
    expect([minted(), qrCodes().map(drawnModules), buttons(), all('[role="alert"]', section()).length, held.at(-1)])
      .toEqual([[], [qrModules(signInLink(ONLINE.app, SERVER_ID, null))], [], 0, false]);
    expect(text(section())).toContain("This PC is in your account.");
  });

  it("takes the QR code away at once when the PC refuses its code for having joined an account, and says which account", async () => {
    await mount();
    offerAnswer = () => {
      devices = [device({ account: ACCOUNT_ID, via_relay: true })];
      pcAccount = ACCOUNT_ID;
      return Response.json({ error: { code: "in_account", message: "This PC is already in an Ovis account. Sign in to that account on the device to add it." } }, { status: 409 });
    };
    await press("Phone QR code");
    await flush();
    expect([qrCodes().length, count("/api/relay/offer"), all('[role="alert"]', section()).length, count("/api/relay/code/cancel")]).toEqual([0, 1, 0, 0]);
    expect(text(joinedNotice())).toContain("This PC is in your account.");
    expect(text(joinedNotice())).toContain("Added by Laptop · Chrome.");
    await press("Done");
    expect(buttons()).toEqual([]);
    expect(text(section())).toContain("This PC is in your account.");
  });

  it("when the PC joins an account another way while the QR code is up, the QR code leaves, its code is ended, and none is offered again", async () => {
    await openQr();
    devices = [device({ account: ACCOUNT_ID, via_relay: true })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect([qrCodes().length, ended]).toEqual([0, [{ code: "482913" }]]);
    expect(text(joinedNotice())).toContain("Added by Laptop · Chrome.");
    await press("Done");
    expect(buttons()).toEqual([]);
    expect(text(section())).toContain("This PC is in your account.");
    const before = minted().length;
    await advance(ACCOUNT_QR_MAX_MS);
    expect(minted()).toHaveLength(before);
  });

  it("New code ends the code the QR code showed and asks for another the same way, never for a code to type", async () => {
    await openQr();
    await press("New code");
    expect([ended, minted(), offerMarks, qrCodes().length]).toEqual([[{ code: "482913" }], ["/api/relay/offer", "/api/relay/offer"], ["1", "1"], 1]);
  });

  it("when New code cannot end the old code, says that it may still work and that New code tries again", async () => {
    await openQr();
    endsPairings = false;
    await press("New code");
    expect(qrCodes()).toHaveLength(0);
    expect(text(one('[role="alert"]', section()))).toMatch(/^The old code could not be ended, so it may still work until it runs out: .+ New code tries again\.$/);
    endsPairings = true;
    await press("New code");
    expect([ended, qrCodes().length]).toEqual([[{ code: "482913" }], 1]);
  });

  it("asks for a new code when another window of this browser ended the one it shows, and only then", async () => {
    await openQr();
    const offers = count("/api/relay/offer");
    const tell = async (code: string) => {
      const heard = new BroadcastChannel(QR_CODE_ENDED_CHANNEL), other = new BroadcastChannel(QR_CODE_ENDED_CHANNEL);
      const delivered = new Promise<void>((resolve) => { heard.onmessage = () => resolve(); });
      other.postMessage(code);
      await act(async () => { await delivered; });
      heard.close(); other.close();
      await flush();
    };
    await tell("111111");
    expect(count("/api/relay/offer")).toBe(offers);
    await tell("482913");
    expect([count("/api/relay/offer"), offerMarks.at(-1), qrCodes().length]).toEqual([offers + 1, "1", 1]);
  });

  it("with the relay off, shows no switch, no button and no state on a PC in no account: signed in, Add this PC turns the relay on", async () => {
    const off = relayState({ ...ONLINE, phase: "off" });
    for (const signedIn of [false, true]) {
      await mount({ signedIn, relay: off });
      expect([all(relaySwitch).length, text(section()), buttons().includes("Phone QR code")]).toEqual([0, "", false]);
    }
    expect(minted()).toEqual([]);
  });

  it("signed out on a relay that refused this PC for its pass, says to sign in first", async () => {
    const refused = relayState({ ...ONLINE, phase: "error", error: "pass", pass: { state: "no_account", relay: "missing", enforce_at: null, refused: true } });
    await mount({ signedIn: false, relay: refused });
    expect(text(section())).toContain("Sign in above first; then this PC can show its QR code.");
    expect(buttons()).not.toContain("Phone QR code");
  });

  it("signed out on a PC that no account was named for, offers no QR code and asks the PC for no code; once one is named, the press draws the QR code", async () => {
    await mount({ signedIn: false, relay: relayState({ ...ONLINE, phase: "off", account_named: false }) });
    expect(text(section())).toBe("");
    await mount({ signedIn: false, relay: relayState({ ...ONLINE, account_named: false }) });
    expect([text(section()), buttons()]).toEqual(["", []]);
    await advance(ACCOUNT_QR_POLL_MS * 4);
    expect(minted()).toEqual([]);
    await mount({ signedIn: false, relay: relayState({ ...ONLINE, account_named: true }) });
    expect(text(section())).not.toContain("this PC can show its QR code");
    expect(buttons()).toEqual(["Phone QR code"]);
    await press("Phone QR code");
    expect([offerMarks, qrCodes().length]).toEqual([["1"], 1]);
  });

  it("signed in on a PC that no account was named for, offers no QR code, with no button and no code asked of the PC", async () => {
    await mount({ signedIn: true, relay: relayState({ ...ONLINE, account_named: false }) });
    expect([text(section()), buttons()]).toEqual(["", []]);
    await advance(ACCOUNT_QR_POLL_MS * 4);
    expect(minted()).toEqual([]);
  });

  it("when the PC refuses the press because no account is named for it, takes the QR code down with no failure and reads the relay's state again, which takes the button away", async () => {
    let rereads = 0;
    const stale: RelayState = { ...relayState({ ...ONLINE, account_named: true }), reread: () => { rereads += 1; } };
    await mount({ relay: stale });
    offerAnswer = () => Response.json({ error: { code: "no_account_named", message: "This PC is not set up for an Ovis account yet." } }, { status: 409 });
    await press("Phone QR code");
    await flush();
    expect([qrCodes().length, all('[role="alert"]', section()).length, buttons().includes("New code"), count("/api/relay/offer"), rereads]).toEqual([0, 0, false, 1, 1]);
    await mount({ relay: relayState({ ...ONLINE, account_named: false }) });
    expect([text(section()), buttons()]).toEqual(["", []]);
  });

  it("while a device that paired with the code as it ran out may still link, shows no failure and asks for the next code once the wait the PC named is over", async () => {
    await mount();
    let answers = 0;
    offerAnswer = () => ++answers === 1
      ? Response.json({ error: { code: "pairing_finishing", message: "A device that paired with this PC's code is still linking." } }, { status: 409, headers: { "retry-after": "20" } })
      : Response.json({ url: OFFER_URL, expires_at: new Date(Date.now() + 600_000).toISOString() });
    await press("Phone QR code");
    await flush();
    expect([qrCodes().length, all('[role="alert"]', section()).length, count("/api/relay/offer")]).toEqual([0, 0, 1]);
    await advance(19_000);
    expect(count("/api/relay/offer")).toBe(1);
    await advance(1_000);
    expect([count("/api/relay/offer"), qrCodes().length]).toEqual([2, 1]);
  });

  it("the relay's state is read again when asked, without waiting for the poll's next round", async () => {
    let relay: RelayState | undefined;
    const Probe = () => { relay = useRelay(); return null; };
    await page.render(<Probe />);
    await flush();
    expect([count("/api/relay"), relay?.status?.phase]).toEqual([1, "online"]);
    await act(async () => { relay!.reread(); });
    await flush();
    expect(count("/api/relay")).toBe(2);
  });

  it("takes the QR code down 30 minutes after the press and ends its code, leaving Show a new code", async () => {
    await openQr();
    await advance(ACCOUNT_QR_MAX_MS - 1000);
    expect([qrCodes().length, ended]).toEqual([1, []]);
    await advance(1000);
    expect([qrCodes().length, buttons(), count("/api/relay/code/cancel"), ended, count("/api/relay/code")])
      .toEqual([0, ["Show a new code"], 0, [{ code: "482913" }], 0]);
    const before = minted().length;
    await advance(ACCOUNT_QR_MAX_MS);
    expect(minted()).toHaveLength(before);
  });

  it("takes the QR code down once the page was hidden for a minute, not before, and not when it came back in time", async () => {
    await openQr();
    await setVisibility(true);
    await advance(ACCOUNT_QR_HIDDEN_MS - 1000);
    await setVisibility(false);
    await advance(ACCOUNT_QR_HIDDEN_MS);
    expect(qrCodes()).toHaveLength(1);
    await setVisibility(true);
    await advance(ACCOUNT_QR_HIDDEN_MS);
    expect([qrCodes().length, buttons(), ended]).toEqual([0, ["Show a new code"], [{ code: "482913" }]]);
  });

  it("takes the QR code down when the page comes back after a sleep that ran no timer", async () => {
    await openQr();
    await setVisibility(true);
    const now = Date.now();
    spyOn(Date, "now").mockImplementation(() => now + ACCOUNT_QR_HIDDEN_MS);
    await setVisibility(false);
    await flush();
    expect([qrCodes().length, buttons()]).toEqual([0, ["Show a new code"]]);
  });

  it("takes the QR code down and ends its code when another tab opens, and when the dialog closes", async () => {
    await openQr();
    await mount({ active: false });
    expect([qrCodes().length, ended]).toEqual([0, [{ code: "482913" }]]);
    await mount({ active: true });
    expect(buttons()).toEqual(["Show a new code"]);
    codePending = true;
    await press("Show a new code");
    expect(qrCodes()).toHaveLength(1);
    await page.render(null);
    await act(async () => {});
    expect([ended, count("/api/relay/code/cancel")]).toEqual([[{ code: "482913" }, { code: "482913" }], 0]);
  });

  it("ends the code with a request that outlives the page when the page goes: a reload, a closed tab", async () => {
    await openQr();
    await act(async () => { page.window.dispatchEvent(new page.window.Event("pagehide")); });
    await flush();
    expect([ended, keptAlive, qrCodes().length, buttons(), count("/api/devices/pair/cancel")])
      .toEqual([[{ code: "482913" }], ["/api/devices/pair/cancel"], 0, ["Show a new code"], 1]);
    await act(async () => { page.window.dispatchEvent(new page.window.Event("pagehide")); });
    await flush();
    expect(count("/api/devices/pair/cancel")).toBe(1);
  });

  it("never ends a typed code, which is another place's: not when its own code was replaced, not on a PC that cannot end pairings", async () => {
    await openQr();
    codePending = false;
    await mount({ active: false });
    expect([ended, count("/api/relay/code/cancel")]).toEqual([[{ code: "482913" }], 0]);
    await mount({ active: true });
    endsPairings = false;
    await press("Show a new code");
    await mount({ active: false });
    expect(count("/api/relay/code/cancel")).toBe(0);
  });

  it("taken down before its offer came, ends nothing: no code was made for it yet", async () => {
    await mount();
    const answer = Promise.withResolvers<Response>();
    offerAnswer = () => answer.promise;
    await press("Phone QR code");
    await mount({ active: false });
    await act(async () => { page.window.dispatchEvent(new page.window.Event("pagehide")); });
    await flush();
    expect([count("/api/relay/code/cancel"), count("/api/devices/pair/cancel")]).toEqual([0, 0]);
    await act(async () => { answer.resolve(Response.json({ url: OFFER_URL, expires_at: new Date(Date.now() + 600_000).toISOString() })); });
    await flush();
  });

  it("takes the QR code down and ends its code when the relay stops being online", async () => {
    await openQr();
    await mount({ relay: relayState({ ...ONLINE, phase: "error", error: "lost" }) });
    expect([qrCodes().length, ended, buttons().includes("Phone QR code")]).toEqual([0, [{ code: "482913" }], false]);
    await mount();
    expect(buttons()).toEqual(["Show a new code"]);
  });

  it("asks for no code when another tab opens while the press still reads the PC", async () => {
    await mount();
    const answer = Promise.withResolvers<void>();
    statusGate = answer.promise;
    await press("Phone QR code");
    expect(all<HTMLButtonElement>("button", section())[0]!.disabled).toBe(true);
    await mount({ active: false });
    await act(async () => { answer.resolve(); });
    await flush();
    await mount({ active: true });
    expect([minted(), qrCodes().length, buttons()]).toEqual([[], 0, ["Show a new code"]]);
  });

  it("takes the QR code down by the clock when the device slept with the page in sight", async () => {
    await openQr();
    const now = Date.now();
    spyOn(Date, "now").mockImplementation(() => now + ACCOUNT_QR_MAX_MS);
    await advance(ACCOUNT_QR_POLL_MS);
    expect([qrCodes().length, buttons(), ended]).toEqual([0, ["Show a new code"], [{ code: "482913" }]]);
  });

  it.each([
    ["another tab opened", () => mount({ active: false })],
    ["the page was hidden for a minute", async () => { await setVisibility(true); await advance(ACCOUNT_QR_HIDDEN_MS); }],
  ] as const)("still says which account the PC joined when %s between a pairing and its link", async (_name, down) => {
    await openQr();
    devices = [...devices, phoneDevice()];
    codePending = false;
    await down();
    expect([qrCodes().length, all('[data-testid="connect-account-joined"]').length, held.at(-1)]).toEqual([0, 0, true]);
    devices = [devices[0]!, phoneDevice({ account: ACCOUNT_ID })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("This PC is in your account.");
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect([buttons(), held.at(-1), accountQrNoticeWaiting()]).toEqual([["Done", "Not me: revoke every device"], true, false]);
  });

  it("keeps watching after the dialog closed between a pairing and its link, and says it when the dialog is back", async () => {
    await openQr();
    devices = [...devices, phoneDevice()];
    codePending = false;
    await unmount();
    expect(accountQrPending()).toBe(true);
    devices = [devices[0]!, phoneDevice({ account: ACCOUNT_ID })];
    pcAccount = ACCOUNT_ID;
    let noticed = 0;
    window.addEventListener("ovis:account-qr-watch", (event) => { if ((event as CustomEvent<{ notice: boolean }>).detail.notice) noticed += 1; });
    await advance(ACCOUNT_QR_POLL_MS);
    expect([noticed, accountQrNoticeWaiting(), accountQrPending()]).toEqual([1, true, false]);
    await mount();
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect([buttons(), accountQrNoticeWaiting(), count("/api/relay/offer")]).toEqual([["Done", "Not me: revoke every device"], false, 1]);
  });

  it("stops watching with the first read after the code was ended that finds no new device", async () => {
    await openQr();
    await mount({ active: false });
    expect([accountQrPending(), held.at(-1)]).toEqual([false, false]);
    const asked = count("/api/account/status");
    await advance(ACCOUNT_QR_POLL_MS * 4);
    expect(count("/api/account/status")).toBe(asked);
  });

  it("watches as long as the code can live when the PC did not answer its end, then stops", async () => {
    endsPairings = false;
    await openQr();
    await mount({ active: false });
    expect(accountQrPending()).toBe(true);
    const asked = count("/api/account/status");
    await advance(ACCOUNT_QR_POLL_MS);
    await advance(ACCOUNT_QR_POLL_MS);
    expect(count("/api/account/status")).toBe(asked + 2);
    await advance(ACCOUNT_QR_LATE_MS);
    expect([accountQrPending(), held.at(-1)]).toEqual([false, false]);
  });

  it("names a device that paired just before the QR code came down and joined no account", async () => {
    await openQr();
    devices = [...devices, phoneDevice()];
    codePending = false;
    await mount({ active: false });
    await mount({ active: true });
    await advance(ACCOUNT_QR_ALONE_MS + ACCOUNT_QR_POLL_MS);
    expect(text(aloneNotice())).toContain("Paired with this PC but not signed in to an Ovis account, so this PC is in no account yet: iPhone · Safari.");
    await press("Keep it");
    expect([buttons(), held.at(-1)]).toEqual([["Show a new code"], false]);
    devices = [devices[0]!, phoneDevice({ account: ACCOUNT_ID })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
  });

  it("a new press while the PC is still watched tells a join it finds instead of showing a QR code", async () => {
    await openQr();
    devices = [...devices, phoneDevice()];
    codePending = false;
    await mount({ active: false });
    await mount({ active: true });
    devices = [devices[0]!, phoneDevice({ account: ACCOUNT_ID })];
    pcAccount = ACCOUNT_ID;
    const before = minted().length;
    await press("Show a new code");
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect([minted().length, accountQrPending()]).toEqual([before, false]);
  });

  it("tells the page's other places that the ended code ran out, only when it was still pending", async () => {
    const announced: string[] = [];
    await mount();
    window.addEventListener("ovis:pairing-code", (event) => { announced.push((event as CustomEvent<{ expires_at: string }>).detail.expires_at); });
    await press("Phone QR code");
    await mount({ active: false });
    expect(announced.at(-1)).toBe(new Date(0).toISOString());
    await mount({ active: true });
    await press("Show a new code");
    const before = announced.length;
    await mount({ active: false });
    expect(announced.slice(before).filter((expires) => expires === new Date(0).toISOString())).toEqual([]);
  });

  it("says which account the PC joined and which device added it, and holds the dialog open for it", async () => {
    await mount();
    expect(held.at(-1)).toBe(false);
    await press("Phone QR code");
    expect(held.at(-1)).toBe(true);
    devices = [...devices, phoneDevice({ account: ACCOUNT_ID })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(qrCodes()).toHaveLength(0);
    expect(text(joinedNotice())).toContain("This PC is in your account.");
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect([buttons(), held.at(-1)]).toEqual([["Done", "Not me: revoke every device"], true]);
    await press("Done");
    expect([buttons(), held.at(-1), minted()]).toEqual([[], false, ["/api/relay/offer"]]);
    expect(text(section())).toContain("This PC is in your account.");
    expect(text(section())).not.toContain("acct_");
  });

  it("offers no Done while a device the code let in is still in its ten seconds, and asks about it once they end", async () => {
    await openQr();
    devices = [...devices, phoneDevice({ id: "s", label: "Stranger · Firefox" })];
    await advance(ACCOUNT_QR_POLL_MS);
    devices = [...devices, phoneDevice({ account: ACCOUNT_ID, created_at: "2026-11-10T00:00:05Z" })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect(text(joinedNotice())).toContain("Checking a device that just paired: Stranger · Firefox.");
    expect(buttons()).toEqual(["Not me: revoke every device"]);
    await advance(ACCOUNT_QR_ALONE_MS);
    expect(text(joinedNotice())).toContain("not in that account: Stranger · Firefox.");
    expect(text(joinedNotice())).not.toContain("Checking a device");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it", "Not me: revoke every device"]);
    await press("Not me: remove it");
    expect([removed, buttons()]).toEqual([["s"], ["Done", "Not me: revoke every device"]]);
  });

  it("Done looks at the PC once more, and stays to ask about a device that came since the last look", async () => {
    await joinWithPhone();
    expect(buttons()).toEqual(["Done", "Not me: revoke every device"]);
    devices = [...devices, tabletDevice()];
    await press("Done");
    expect(text(joinedNotice())).toContain("not in that account: Tablet · Chrome.");
    expect([buttons(), held.at(-1)]).toEqual([["Not me: remove it", "Keep it", "Not me: revoke every device"], true]);
    await press("Keep it");
    await press("Done");
    expect([buttons(), removed]).toEqual([[], []]);
  });

  it("keeps the notice up when Done cannot read the PC, and says so", async () => {
    await joinWithPhone();
    statusGate = Promise.reject(new Error("offline"));
    statusGate.catch(() => undefined);
    await press("Done");
    expect(all('[data-testid="connect-account-joined"]')).toHaveLength(1);
    expect(all('[role="alert"]', section()).map(text).join("")).toContain("This PC's devices could not be read");
    statusGate = Promise.resolve();
    await press("Done");
    expect(buttons()).toEqual([]);
  });

  it("Not me on one device goes on asking about another that came since the last look", async () => {
    await pairAlone();
    expect(buttons()).toEqual(["Not me: remove it", "Keep it"]);
    devices = [...devices, tabletDevice()];
    await press("Not me: remove it");
    expect(removed).toEqual(["b"]);
    expect(text(aloneNotice())).toContain("Tablet · Chrome");
    expect(text(aloneNotice())).not.toContain("iPhone · Safari");
    expect([buttons(), held.at(-1)]).toEqual([["Not me: remove it", "Keep it"], true]);
  });

  it("when the PC cannot be read after Not me, the page watches on and asks about a device it finds later", async () => {
    await pairAlone();
    devices = [...devices, tabletDevice()];
    statusGate = Promise.reject(new Error("offline"));
    statusGate.catch(() => undefined);
    await press("Not me: remove it");
    expect([removed, accountQrPending(), held.at(-1)]).toEqual([["b"], true, true]);
    expect(text(section())).toContain("Removed: iPhone · Safari.");
    statusGate = Promise.resolve();
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(aloneNotice())).toContain("Tablet · Chrome");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it"]);
  });

  it("after an answer, says that a device still in its ten seconds is being checked, and asks about it once they end", async () => {
    await pairAlone();
    devices = [...devices, phoneDevice({ id: "s", label: "Stranger · Firefox" })];
    await press("Keep it");
    expect(buttons()).toEqual(["Show a new code"]);
    await advance(ACCOUNT_QR_ALONE_MS + ACCOUNT_QR_POLL_MS);
    expect(text(aloneNotice())).toContain("Stranger · Firefox");
    expect(text(aloneNotice())).not.toContain("iPhone · Safari");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it"]);
    devices = [...devices, phoneDevice({ id: "t", label: "Third · Edge" })];
    await press("Not me: remove it");
    expect([removed, buttons(), held.at(-1)]).toEqual([["s"], [], true]);
    expect(text(aloneNotice())).toContain("Checking a device that just paired: Third · Edge.");
    await advance(ACCOUNT_QR_ALONE_MS + ACCOUNT_QR_POLL_MS);
    expect(text(aloneNotice())).toContain("Third · Edge");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it"]);
  });

  it("Not me asks before it revokes, and revokes every device once", async () => {
    await joinWithPhone();
    await press("Not me: revoke every device");
    expect(count("/api/devices/revoke-all")).toBe(0);
    const confirm = one('.confirm-dialog[role="alertdialog"]');
    expect(text(one(".confirm-body", confirm))).toContain("this PC leaves that account");
    await click(one("button.btn-danger", confirm));
    await flush();
    expect([count("/api/devices/revoke-all"), revokedAll, all('.confirm-dialog[role="alertdialog"]').length, buttons()])
      .toEqual([1, 1, 0, ["Show a new code"]]);
    expect(text(section())).toContain("Every paired device was revoked");
  });

  it("asks about a device that paired without an account, after ten seconds, with Not me first, and still tells a later join", async () => {
    await openQr();
    devices = [...devices, phoneDevice()];
    await advance(ACCOUNT_QR_POLL_MS);
    expect(all('[data-testid="connect-account-alone"]')).toHaveLength(0);
    await advance(ACCOUNT_QR_ALONE_MS);
    expect(text(aloneNotice())).toBe("Paired with this PC but not signed in to an Ovis account, so this PC is in no account yet: iPhone · Safari.If that is your device, keep it and sign in on it to add this PC to your account.Not me: remove itKeep it");
    expect([qrCodes().length, held.at(-1)]).toEqual([0, true]);
    devices = [devices[0]!, phoneDevice({ account: ACCOUNT_ID })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
  });

  it("Not me on a device that paired without an account removes that device, and watches for nothing more", async () => {
    await pairAlone();
    await press("Not me: remove it");
    expect([removed, count("/api/devices/revoke-all"), buttons(), held.at(-1), accountQrPending()])
      .toEqual([["b"], 0, ["Show a new code"], false, false]);
    expect(text(section())).toContain("Removed: iPhone · Safari.");
    const asked = count("/api/account/status");
    await advance(ACCOUNT_QR_POLL_MS * 4);
    expect(count("/api/account/status")).toBe(asked);
  });

  it("keeps the question up when the device could not be removed, and counts one already gone as removed", async () => {
    await pairAlone();
    removable = false;
    await press("Not me: remove it");
    expect([all('[data-testid="connect-account-alone"]').length, all('[role="alert"]', section()).length]).toEqual([1, 1]);
    removable = true;
    devices = [devices[0]!];
    await press("Not me: remove it");
    expect([all('[data-testid="connect-account-alone"]').length, buttons()]).toEqual([0, ["Show a new code"]]);
  });

  it("a question nobody answered waits for the next opening: closing the dialog keeps nobody", async () => {
    await pairAlone();
    expect(all('[data-testid="connect-account-alone"]')).toHaveLength(1);
    await unmount();
    expect(accountQrNoticeWaiting()).toBe(true);
    await mount();
    expect(text(aloneNotice())).toContain("iPhone · Safari");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it"]);
    devices = [devices[0]!, phoneDevice({ account: OTHER_ACCOUNT })];
    pcAccount = OTHER_ACCOUNT;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("This PC joined a different account.");
  });

  it("says so when the PC joined an account that is not the one this browser is signed in to, with Not me first", async () => {
    await joinWithPhone(OTHER_ACCOUNT);
    expect(joinedNotice().getAttribute("data-account")).toBe("other");
    expect(text(joinedNotice())).toContain("This PC joined a different account.");
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect(text(joinedNotice())).not.toContain("This PC is in your account");
    expect(buttons()).toEqual(["Not me: revoke every device", "Keep it"]);
    const [notMe, keep] = all<HTMLButtonElement>("button", section());
    expect(notMe!.className).toContain("btn-danger");
    expect(keep!.className).not.toContain("btn-primary");
  });

  it("signed out, says that this browser cannot tell whose account the PC joined, and tells once it is signed in", async () => {
    await joinWithPhone(ACCOUNT_ID, { signedIn: false });
    expect(joinedNotice().getAttribute("data-account")).toBe("unknown");
    expect(text(joinedNotice())).toContain("Sign in to this PC's account.");
    expect(text(joinedNotice())).not.toContain("acct_");
    expect(text(joinedNotice())).toContain("If your own device did not just say that it added this PC, this was not you: revoke every device, and this PC leaves that account.");
    expect(buttons()).toEqual(["Not me: revoke every device", "Keep it"]);
    const [notMe, keep] = all<HTMLButtonElement>("button", section());
    expect(notMe!.className).toContain("btn-danger");
    expect(keep!.className).not.toContain("btn-primary");
    await mount({ signedIn: true, accountId: "acct_mine_0000000000000" });
    expect(joinedNotice().getAttribute("data-account")).toBe("other");
    await mount({ signedIn: true, accountId: ACCOUNT_ID });
    expect([joinedNotice().getAttribute("data-account"), buttons()]).toEqual(["mine", ["Done", "Not me: revoke every device"]]);
    expect(text(joinedNotice())).toContain("This PC is in your account.");
  });

  it("signed out, once the notice was kept, shows the QR code that opens the PC in the app and no line about the account", async () => {
    await joinWithPhone(OTHER_ACCOUNT, { signedIn: false });
    await press("Keep it");
    expect([buttons(), section().getAttribute("data-account"), text(section())]).toEqual([[], "unknown", "Scan it with the Ovis app on your phone"]);
    expect(text(document.body)).not.toContain("This PC is in an Ovis account.");
  });

  it("never names a device that is no member of the joined account as the one that added the PC, and asks about it", async () => {
    await openQr();
    devices = [device({ account: ACCOUNT_ID }), phoneDevice({ label: "Stranger · Firefox" })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("Added by Laptop · Chrome.");
    expect(text(joinedNotice())).not.toContain("Added by Stranger");
    expect(text(joinedNotice())).not.toContain("not in that account");
    expect(text(joinedNotice())).toContain("Checking a device that just paired: Stranger · Firefox.");
    expect(buttons()).toEqual(["Not me: revoke every device"]);
    await advance(ACCOUNT_QR_ALONE_MS);
    expect(text(joinedNotice())).toContain("Paired with this PC while its QR code was up, and not in that account: Stranger · Firefox.");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it", "Not me: revoke every device"]);
    await press("Not me: remove it");
    expect([removed, buttons()]).toEqual([["b"], ["Done", "Not me: revoke every device"]]);
    expect(text(joinedNotice())).toContain("Added by Laptop · Chrome.");
  });

  it("with the dialog closed, still names only a member and asks about the device that is none when the dialog is back", async () => {
    await openQr();
    devices = [...devices, phoneDevice({ label: "Stranger · Firefox" })];
    codePending = false;
    await unmount();
    expect(accountQrPending()).toBe(true);
    devices = [device({ account: ACCOUNT_ID }), phoneDevice({ label: "Stranger · Firefox" })];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    expect(accountQrNoticeWaiting()).toBe(true);
    await mount();
    expect(text(joinedNotice())).toContain("Added by Laptop · Chrome.");
    expect(text(joinedNotice())).not.toContain("Added by Stranger");
    expect(text(joinedNotice())).toContain("Checking a device that just paired: Stranger · Firefox.");
    expect(buttons()).toEqual(["Not me: revoke every device"]);
    await advance(ACCOUNT_QR_ALONE_MS - ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("not in that account: Stranger · Firefox.");
    expect(buttons()).toEqual(["Not me: remove it", "Keep it", "Not me: revoke every device"]);
    await press("Keep it");
    expect([removed, buttons()]).toEqual([[], ["Done", "Not me: revoke every device"]]);
    await advance(ACCOUNT_QR_POLL_MS * 2);
    expect(buttons()).toEqual(["Done", "Not me: revoke every device"]);
    await press("Done");
    expect(buttons()).toEqual([]);
  });

  it("a joined notice the dialog closed over waits for the next opening, and Done ends it", async () => {
    await joinWithPhone(OTHER_ACCOUNT);
    expect(all('[data-testid="connect-account-joined"]')).toHaveLength(1);
    await unmount();
    expect(accountQrNoticeWaiting()).toBe(true);
    await mount();
    expect(joinedNotice().getAttribute("data-account")).toBe("other");
    await press("Keep it");
    await unmount();
    expect(accountQrNoticeWaiting()).toBe(false);
  });

  it("names nobody when no device on the PC is a member of the account it joined", async () => {
    await openQr();
    devices = [...devices, phoneDevice()];
    pcAccount = ACCOUNT_ID;
    await advance(ACCOUNT_QR_POLL_MS);
    await advance(ACCOUNT_QR_ALONE_MS);
    expect(text(joinedNotice())).not.toContain("Added by");
    expect(text(joinedNotice())).toContain("not in that account: iPhone · Safari.");
  });

  it("asks at once about a device that paired at this PC's own address with the code, and keeping it asks no more", async () => {
    await openQr();
    devices = [...devices, tabletDevice({ created_at: "2026-11-10T00:00:00Z" })];
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(aloneNotice())).toContain("Paired with this PC at its own address while its QR code was up, not through the relay: Tablet · Chrome.");
    await press("Keep it");
    expect([removed, buttons()]).toEqual([[], ["Show a new code"]]);
    await advance(ACCOUNT_QR_POLL_MS * 2);
    expect([all('[data-testid="connect-account-alone"]').length, accountQrNoticeWaiting()]).toEqual([0, false]);
  });

  it("after Keep it, asks about no device that pairs later at this PC's own address: it came by another code", async () => {
    await pairAlone();
    await press("Keep it");
    await advance(5 * 60_000);
    devices = [...devices, device({ id: "p", label: "Pixel · Chrome", created_at: new Date().toISOString() })];
    await advance(ACCOUNT_QR_POLL_MS);
    expect([all('[data-testid="connect-account-alone"]').length, buttons()]).toEqual([0, ["Show a new code"]]);
    pcAccount = ACCOUNT_ID;
    devices = [devices[0]!, phoneDevice({ account: ACCOUNT_ID }), devices[2]!];
    await advance(ACCOUNT_QR_POLL_MS);
    expect(text(joinedNotice())).toContain("Added by iPhone · Safari.");
    expect(text(joinedNotice())).not.toContain("Pixel");
  });

  it("says of each device how it came: one through the relay with the advice to sign in on it, one at this PC's own address apart", async () => {
    await openQr();
    devices = [...devices, phoneDevice(), tabletDevice({ created_at: "2026-11-10T00:00:00Z" })];
    await advance(ACCOUNT_QR_POLL_MS);
    await advance(ACCOUNT_QR_ALONE_MS);
    expect(text(aloneNotice())).toContain("so this PC is in no account yet: iPhone · Safari.If that is your device, keep it and sign in on it to add this PC to your account.");
    expect(text(aloneNotice())).toContain("not through the relay: Tablet · Chrome.");
  });

  it("names as the adder only a member of the account: the newest that came since the press, else the account's newest", () => {
    const known = new Set(["a"]);
    const stranger = phoneDevice({ id: "s", label: "Stranger", created_at: "2026-11-10T09:00:00Z" });
    expect([
      addedBy([device(), stranger], known, ACCOUNT_ID),
      addedBy([device({ account: ACCOUNT_ID }), stranger], known, ACCOUNT_ID)?.label,
      addedBy([device({ account: ACCOUNT_ID }), stranger, phoneDevice({ account: ACCOUNT_ID })], known, ACCOUNT_ID)?.label,
      addedBy([device(), phoneDevice({ account: "acct_other" })], known, ACCOUNT_ID),
    ]).toEqual([null, "Laptop · Chrome", "iPhone · Safari", null]);
  });

  it("tells the devices to ask about now from the ones still in their ten seconds, by when each was first seen", () => {
    const known = { ids: new Set(["a"]), seen: new Map<string, number>() };
    const list = [device(), phoneDevice({ id: "s", label: "Stranger" }), device({ id: "c", label: "Tablet" })];
    expect(accountQrFindings(list, null, known, 1000)).toEqual({ due: [{ id: "c", label: "Tablet", relay: false }], checking: [{ id: "s", label: "Stranger", relay: true }] });
    expect(accountQrFindings(list, null, known, 1000 + ACCOUNT_QR_ALONE_MS - 1).checking.map((stray) => stray.id)).toEqual(["s"]);
    expect(accountQrFindings(list, null, { ids: known.ids, seen: known.seen }, 1000 + ACCOUNT_QR_ALONE_MS)).toEqual({ due: [{ id: "s", label: "Stranger", relay: true }, { id: "c", label: "Tablet", relay: false }], checking: [] });
    expect(accountQrFindings([device(), phoneDevice({ id: "s", account: ACCOUNT_ID })], ACCOUNT_ID, known, 2000)).toEqual({ due: [], checking: [] });
  });

  it("counts as unvouched every device that came since the press and is no member of the PC's account", () => {
    const known = new Set(["a"]);
    const list = [device(), phoneDevice({ account: ACCOUNT_ID }), phoneDevice({ id: "s", label: "Stranger" }), device({ id: "c", label: "Tablet" })];
    expect(unvouched(list, known, ACCOUNT_ID).map((entry) => entry.id)).toEqual(["s", "c"]);
    expect(unvouched(list, known, null).map((entry) => entry.id)).toEqual(["b", "s", "c"]);
    expect(unvouched(list, new Set(["a", "s", "c"]), ACCOUNT_ID)).toEqual([]);
  });

  it("never counts a device the PC's account let in as one the code let in: the account vouches for it, and it names no adder", () => {
    const known = { ids: new Set(["a"]), seen: new Map<string, number>() };
    const list = [device({ account: ACCOUNT_ID }), phoneDevice({ id: "j", label: "Pixel", through_account: true }), device({ id: "c", label: "Tablet" })];
    expect(unvouched(list, known.ids, ACCOUNT_ID).map((entry) => entry.id)).toEqual(["c"]);
    expect(accountQrFindings(list, ACCOUNT_ID, known, 1000)).toEqual({ due: [{ id: "c", label: "Tablet", relay: false }], checking: [] });
    expect(addedBy(list, known.ids, ACCOUNT_ID)?.label).toBe("Laptop · Chrome");
  });
});

function tailscaleAccess(tailscale: Partial<TailscaleAccess> & Pick<TailscaleAccess, "state">): RemoteAccess {
  return { port: 7317, platform: "darwin", tailscale: { dns_name: "workstation.example.ts.net", serving_url: null, serve_command: null, serve_url: null, ...tailscale } };
}
