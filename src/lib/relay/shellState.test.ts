import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Root } from "react-dom/client";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { MuxProtocolError } from "../../../shared/relay-mux.ts";
import { encodeOffer } from "../../../shared/relay-offer.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import type { loadRelayShell } from "../relay.ts";
import { serverIdOfPath, serverScopePath, shellModeOf, shellServiceWorker } from "../shellMode.ts";
import { stubGlobals, withGlobals } from "../test-helpers.ts";
import { bootRelayShell, showStart, takeEntryUrl } from "./boot.ts";
import { RelayAdmissionTimeoutError, RelayUnreachableError, UnsafeRelayDestinationError } from "./channel.ts";
import { ServerIdentityChangedError } from "./device.ts";
import { testOffer } from "./device.test.ts";
import type { RelayShellMount } from "./shell.tsx";
import { failureOf, forgedOffer, forgetsDevice, iosBrowserTab, keyMismatch, offerOf, pairsAgainWithoutKey, shellEntry } from "./shellState.ts";

const APP = "https://app.example";
const ID = "12".repeat(16);

describe("the shell's entry", () => {
  it("reads the PC from the path and the offer from the fragment", () => {
    const offer = { ...testOffer(), code: "123456", name: "Desk" };
    expect(shellEntry(encodeOffer(offer, APP))).toEqual({ serverId: offer.server_id, offer, damaged: false });
  });

  it.each([
    [`${APP}/s/${ID}/`, { serverId: ID, offer: null, damaged: false }],
    [`${APP}/`, { serverId: null, offer: null, damaged: false }],
    [`${APP}/?pane=abc`, { serverId: null, offer: null, damaged: false }],
    [`${APP}/s/${ID}/#offer=abc`, { serverId: ID, offer: null, damaged: true }],
    [`${APP}/s/not-an-id/#offer=abc`, { serverId: null, offer: null, damaged: true }],
  ])("parses entry %s", (url, expected) => {
    expect(shellEntry(url)).toEqual(expected);
  });

  it("calls an offer whose fragment names another PC damaged without throwing", () => {
    const other = encodeOffer(testOffer(), APP).replace(`/s/${ID}/`, `/s/${"34".repeat(16)}/`);
    expect(shellEntry(other)).toMatchObject({ serverId: "34".repeat(16), offer: null, damaged: true });
  });

  // the mark of a code its PC pins keeps its one value, and no other
  it("keeps the mark admission: 1 of an offer, and calls any other value of it damaged", () => {
    const offer = { ...testOffer(), code: "123456" };
    expect(shellEntry(encodeOffer({ ...offer, admission: 1 }, APP)).offer?.admission).toBe(1);
    expect(shellEntry(encodeOffer(offer, APP)).offer).not.toHaveProperty("admission");
    // an offer is written by hand here: encodeOffer would refuse these too
    for (const value of [2, true, "1", 0]) {
      const fragment = Buffer.from(JSON.stringify({ ...offer, admission: value })).toString("base64url");
      expect(shellEntry(`${APP}/s/${offer.server_id}/#offer=${fragment}`)).toMatchObject({ offer: null, damaged: true });
    }
  });

  it("calls an offer forged when its key is not the one its PC's id is derived from", () => {
    const own = generateKeyPair().publicKey;
    const genuine = { ...testOffer(), server_id: deriveServerId(own), server_public_key: exportPublicKey(own) };
    expect([
      forgedOffer(genuine),
      forgedOffer({ ...genuine, server_public_key: exportPublicKey(generateKeyPair().publicKey) }),
      forgedOffer({ ...genuine, server_public_key: "not-a-key" }),
    ]).toEqual([false, true, true]);
  });

  it("names the key that is not the one the id names, and where that key came from", () => {
    const own = generateKeyPair().publicKey, other = generateKeyPair().publicKey;
    const serverId = deriveServerId(own), otherId = deriveServerId(other);
    const link = (key: Uint8Array) => ({ key: exportPublicKey(key), from: "link" as const });
    const saved = (key: Uint8Array) => ({ key: exportPublicKey(key), from: "saved" as const });
    expect(keyMismatch(serverId, [link(own)])).toBeNull();
    expect(keyMismatch(serverId, [saved(own), link(other)])).toEqual({ expected: serverId, received: otherId, from: "link" });
    expect(keyMismatch(serverId, [saved(other), link(own)])).toEqual({ expected: serverId, received: otherId, from: "saved" });
    expect(keyMismatch(serverId, [{ key: "not-a-key", from: "link" }])).toEqual({ expected: serverId, received: null, from: "link" });
  });

  it("rebuilds a saved PC's offer without a code", () => {
    const offer = { ...testOffer(), name: "Desk" };
    const device = { ...offer, device_id: "d1", private_key: {} as CryptoKey, public_spki: "spki", label: "Phone" };
    expect(offerOf(device)).toEqual({ v: 1, server_id: offer.server_id, server_public_key: offer.server_public_key, relay: offer.relay, name: "Desk" });
    const { name: _name, ...unnamed } = device;
    expect("name" in offerOf(unnamed)).toBe(false);
  });
});

describe("the screen a failure lands on", () => {
  const paired = { code: false, paired: true };
  const pairing = { code: true, paired: false };
  const codeless = { code: false, paired: false, codeless: true };
  const compared = { ...codeless, compared: true };
  const mux = (code: ConstructorParameters<typeof MuxProtocolError>[0], msg: string = code) => new MuxProtocolError(code, msg);

  it.each([
    [new RelayUnreachableError(null), paired, "relay-unreachable"],
    [new RelayUnreachableError(null, true), paired, "relay-unreachable"],
    [new RelayUnreachableError(1013), pairing, "relay-unreachable"],
    [new TypeError("Failed to fetch"), paired, "relay-unreachable"],
    [mux("timeout"), paired, "pc-offline"],
    [mux("internal_error"), paired, "pc-offline"],
    [new RelayAdmissionTimeoutError("welcome"), paired, "pc-unresponsive"],
    [new RelayAdmissionTimeoutError("auth"), pairing, "pc-unresponsive"],
    [mux("auth_failed"), pairing, "code-expired"],
    [mux("auth_failed"), { code: false, paired: false }, "code-expired"],
    [mux("auth_failed"), paired, "revoked"],
    [mux("auth_revoked"), paired, "revoked"],
    [new ServerIdentityChangedError(ID), paired, "identity-changed"],
    [mux("auth_changed"), paired, "pc-offline"],
    [mux("unsupported_version"), paired, "needs-update"],
    [mux("unsupported_extension"), pairing, "needs-update"],
    [new UnsafeRelayDestinationError("relay"), pairing, "bad-offer"],
    [mux("protocol_error"), paired, "relay-unreachable"],
    [mux("auth_failed"), codeless, "pair-unavailable"],
    [mux("auth_failed"), compared, "pair-declined"],
    [mux("auth_failed", "declined"), compared, "pair-declined"],
    [mux("auth_failed", "list_held_here"), compared, "list-pc-held"],
    [mux("timeout", "no approval in time"), compared, "pair-unanswered"],
    [new RelayAdmissionTimeoutError("welcome"), compared, "pair-unanswered"],
    [mux("internal_error", "upstream_lost"), compared, "pair-unanswered"],
    [new RelayUnreachableError(null), compared, "pair-unanswered"],
  ] as const)("maps %o -> %s", (error, ctx, expected) => {
    expect(failureOf(error, ctx)).toBe(expected);
  });

  it("treats unknown or Object.prototype words after digits as pair-declined", () => {
    for (const word of ["list_something_new", "list_not_in", "list_refused", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(failureOf(mux("auth_failed", word), compared)).toBe("pair-declined");
    }
  });

  it("keeps the saved key when the PC could not check its account, or must be added to it again", () => {
    for (const [code, failure] of [["account_unreachable", "account-unreachable"], ["account_readd_required", "account-readd"]] as const) {
      const refusal = Object.assign(mux("protocol_error", "PC refused"), { code });
      expect<string>(failureOf(refusal, paired)).toBe(failure);
      expect(forgetsDevice(failureOf(refusal, paired))).toBe(false);
      expect(pairsAgainWithoutKey(refusal, { code: false, paired: true, codeless: true })).toBe(false);
    }
    expect(forgetsDevice(failureOf(mux("auth_changed"), paired))).toBe(false);
  });

  it("forgets the saved key only when the PC removed the phone", () => {
    expect(forgetsDevice("revoked")).toBe(true);
    for (const failure of ["pc-offline", "pc-unresponsive", "relay-unreachable", "needs-update", "identity-changed", "code-expired", "bad-offer"] as const) {
      expect(forgetsDevice(failure)).toBe(false);
    }
  });

  it("re-pairs without key only on codeless auth_failed before digits or retry", () => {
    const refused = mux("auth_failed");
    expect(pairsAgainWithoutKey(refused, codeless)).toBe(true);
    for (const [err, ctx] of [
      [refused, { code: true, paired: false, codeless: false }],
      [refused, compared],
      [refused, { ...codeless, refreshed: true }],
      [refused, { code: false, paired: true, codeless: false }],
      [mux("timeout"), codeless],
    ] as const) {
      expect(pairsAgainWithoutKey(err, ctx)).toBe(false);
    }
  });
});

describe("the iPhone browser tab", () => {
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const ipad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  it.each([
    [{ userAgent: iphone, maxTouchPoints: 5, standalone: false }, true],
    [{ userAgent: iphone, maxTouchPoints: 5, standalone: undefined }, true],
    [{ userAgent: iphone, maxTouchPoints: 5, standalone: true }, false],
    [{ userAgent: ipad, maxTouchPoints: 5, standalone: false }, true],
    [{ userAgent: ipad, maxTouchPoints: 0, standalone: undefined }, false],
    [{ userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/120", maxTouchPoints: 5, standalone: undefined }, false],
  ])("detects uninstalled iOS/iPadOS browser tabs %o -> %s", (env, expected) => {
    expect(iosBrowserTab(env)).toBe(expected);
  });

  it.each(["ios", "android"])("does not show the home-screen hint inside the %s app", (platform) => {
    withGlobals({ Capacitor: { isNativePlatform: () => true, getPlatform: () => platform } }, () => {
      expect(iosBrowserTab({ userAgent: iphone, maxTouchPoints: 5, standalone: undefined })).toBe(false);
      expect(iosBrowserTab({ userAgent: ipad, maxTouchPoints: 5, standalone: false })).toBe(false);
    });
  });
});

describe("shell mode", () => {
  const doc = (content: string | null) => ({ querySelector: (selector: string) => selector === 'meta[name="ovis-shell"]' && content !== null ? { getAttribute: () => content } : null });

  it("is the meta the shell build writes and nothing else", () => {
    expect([shellModeOf(doc("relay")), shellModeOf(doc(null)), shellModeOf(doc("other"))]).toEqual(["relay", null, null]);
  });

  it("knows a PC's scope, its worker and the front page", () => {
    const id = "ab".repeat(16);
    expect(serverScopePath(id)).toBe(`/s/${id}/`);
    for (const [path, want] of [
      [`/s/${id}/`, id], [`/s/${id}`, id], [`/s/${id}/index.html`, id],
      ["/", null], ["/s/", null], [`/s/${id}x/`, null], [`/s/${id.toUpperCase()}/`, null],
    ] as const) expect(serverIdOfPath(path)).toBe(want);
    expect(shellServiceWorker(`/s/${id}/`)).toEqual({ script: `/s/${id}/sw.js`, scope: `/s/${id}/` });
    expect(shellServiceWorker("/")).toBeNull();
  });
});

describe("the offer fragment", () => {
  const page = (href: string) => {
    const url = new URL(href);
    const replaced: string[] = [];
    const listeners = new Map<string, () => void>();
    return {
      replaced, listeners,
      addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); },
      location: { href, pathname: url.pathname, search: url.search, hash: url.hash },
      history: { state: null as unknown, replaceState: (_data: unknown, _unused: string, to: string) => replaced.push(to) },
    };
  };

  it("leaves the address bar before anything else, and the entry keeps it", () => {
    const offer = encodeOffer(testOffer(), APP);
    const cases: [string, string[]][] = [
      [offer, [`/s/${ID}/`]],
      [`${APP}/s/${ID}/#pane=p1`, []],
      [`${APP}/#code=secret&state=s1`, ["/"]],
      [`${APP}/s/${ID}/?file=%2Fhome%2Fme%2Fa.md`, [`/s/${ID}/#file=%2Fhome%2Fme%2Fa.md`]],
      [`${APP}/s/${ID}/?pane=p1&view=terminal${offer.slice(offer.indexOf("#"))}`, [`/s/${ID}/#pane=p1&view=terminal`]],
      [`${APP}/s/${ID}/?read=%2Fa.md#auth=x`, [`/s/${ID}/#read=%2Fa.md`]],
    ];
    for (const [url, expected] of cases) {
      const p = page(url);
      expect(takeEntryUrl(p)).toBe(url);
      expect(p.replaced).toEqual(expected);
    }
    for (const hash of ["#overview", "#pcs?filter=needs", "#devices", "#relay", "#settings", "#relay-dash-pcs"]) {
      const dashboard = page(`${APP}/${hash}`);
      expect([takeEntryUrl(dashboard), dashboard.replaced]).toEqual([`${APP}/${hash}`, []]);
      expect(shellEntry(`${APP}/${hash}`)).toEqual({ serverId: null, offer: null, damaged: false });
    }
  });

  it("is taken off before boot loads, requests or opens anything, and the shell gets it whole", async () => {
    const offer = encodeOffer(testOffer(), APP);
    const loaded = page(offer);
    const order: string[] = [];
    const replace = loaded.history.replaceState;
    loaded.history.replaceState = (data, unused, to) => { order.push("address"); return replace(data, unused, to); };
    const mounted = Promise.withResolvers<string>();
    await withGlobals({
      window: loaded,
      fetch: () => { order.push("fetch"); return new Promise(() => {}); },
      WebSocket: function () { order.push("socket"); },
    }, async () => {
      bootRelayShell({ querySelector: () => null, dataset: {} } as unknown as HTMLElement, () => ({}) as Root, () => {
        order.push("load");
        const shell = { mountRelayShell: async ({ entryUrl }: RelayShellMount) => { mounted.resolve(entryUrl); } };
        return Promise.resolve(shell as Awaited<ReturnType<typeof loadRelayShell>>);
      });
      expect([order, loaded.replaced]).toEqual([["address", "load"], [`/s/${ID}/`]]);
      expect(await mounted.promise).toBe(offer);
      expect(order).toEqual(["address", "load"]);
      loaded.location.search = "?file=%2Fa.md";
      loaded.listeners.get("popstate")?.();
      expect(loaded.replaced.at(-1)).toBe(`/s/${ID}/#file=%2Fa.md`);
    });
  });
});

describe("the start screen while the shell loads", () => {
  class Node {
    isConnected = true; className = ""; children: Node[] = []; parent: Node | null = null;
    readonly classList = { names: new Set<string>(), add: (name: string) => { this.classList.names.add(name); } };
    constructor(readonly selector = "") {}
    querySelector(selector: string): Node | null { return this.children.find((child) => child.selector === selector) ?? null; }
    append(child: Node): void { child.parent = this; this.children.push(child); }
    replaceWith(next: Node): void { const parent = this.parent!; parent.children[parent.children.indexOf(this)] = next; next.parent = parent; this.isConnected = false; }
  }
  const page = () => { const root = new Node(), boot = new Node(".boot"), ring = new Node(".boot-spinner"); root.append(boot); boot.append(ring); return { root, boot, ring }; };
  let restore: (() => void) | undefined;
  beforeEach(() => { restore = stubGlobals({ document: { createElement: () => new Node() }, window: {} }); });
  afterEach(() => { restore?.(); restore = undefined; });

  it("keeps the loading ring and its words until the sheep is drawn, then puts the sheep in its place", async () => {
    const { root, boot, ring } = page();
    const drawn: string[] = [];
    const loaded = Promise.withResolvers<void>();
    const shown = showStart(root as unknown as ParentNode, async () => {
      await loaded.promise;
      return { SMALL_BELOW_PX: 96, playMascot: (_host: HTMLElement, state: string) => { drawn.push(state); return () => {}; } } as never;
    });
    expect([boot.children, boot.classList.names.has("relay-start")]).toEqual([[ring], false]);
    loaded.resolve();
    await shown;
    expect([ring.isConnected, boot.children.map((c) => c.className), boot.classList.names.has("relay-start"), drawn])
      .toEqual([false, ["sheep-badge sheep-badge-112"], true, ["hello"]]);
  });

  it("leaves the page alone when the shell's first screen took it before the sheep loaded", async () => {
    const { root, boot, ring } = page();
    const drawn: string[] = [];
    await showStart(root as unknown as ParentNode, async () => {
      ring.isConnected = false;
      return { SMALL_BELOW_PX: 96, playMascot: (_host: HTMLElement, state: string) => { drawn.push(state); return () => {}; } } as never;
    });
    expect([boot.children, boot.classList.names.has("relay-start"), drawn]).toEqual([[ring], false, []]);
  });
});
