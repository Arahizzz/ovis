import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { withLanguages } from "../lib/test-helpers.ts";
import type { RelayStatus } from "../../shared/protocol.ts";
import { translate } from "../lib/i18n.ts";
import { relayNoticeFromStatus, relayNoticeOf, useRelayNotice, type RelayNoticeInfo } from "../lib/relayNotice.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { RelayNotice, relayNoticeText } from "./RelayNotice.tsx";

type Pass = NonNullable<RelayStatus["pass"]>;
const baseRelay: RelayStatus = { phase: "online", relay: "wss://relay.ovis.sh", app: "https://app.ovis.sh", sessions: 0, blocked: null, error: null };
const statusOf = (pass?: Pass, over: Partial<RelayStatus> = {}): RelayStatus => ({ ...baseRelay, ...over, ...(pass ? { pass } : {}) });
const pass = (state: Pass["state"], over: Partial<Pass> = {}): Pass => ({ state, relay: state === "ok" ? "ok" : state === "limit" ? null : "missing", enforce_at: null, refused: false, ...over });
const PAST = "2001-02-03T00:00:00.000Z";
const NOW = Date.parse("2030-01-01T00:00:00.000Z");
const FUTURE = "2030-02-01T00:00:00.000Z";
const AFTER = Date.parse("2030-03-01T00:00:00.000Z");

describe("relayNoticeFromStatus", () => {
  it("stays hidden when relay is off, self-hosted, valid, or before date/refusal", () => {
    expect([
      relayNoticeFromStatus(undefined),
      relayNoticeFromStatus(null),
      relayNoticeFromStatus(statusOf(undefined, { phase: "off" })),
      relayNoticeFromStatus(statusOf(undefined, { relay: "wss://relay.example.com" }), false),
      relayNoticeFromStatus(baseRelay, true),
      relayNoticeFromStatus(statusOf(pass("ok")), false),
      relayNoticeOf({ auth: { required: true, authenticated: false } }),
      relayNoticeFromStatus(baseRelay, false),
      relayNoticeFromStatus(statusOf(pass("no_account")), false),
      relayNoticeFromStatus(statusOf(pass("not_listed")), true),
      relayNoticeFromStatus(statusOf(pass("ok", { new_sessions: false })), true),
      relayNoticeFromStatus(statusOf(pass("ok", { enforced: false, new_sessions: false })), true),
    ]).toEqual([undefined, null, null, null, null, null, undefined, null, null, null, null, null]);
  });

  it("shows the limit on new devices while passes are enforced, with no date or one far ahead", () => {
    for (const enforce_at of [null, "2099-01-01T00:00:00.000Z", "soon"]) {
      expect(relayNoticeFromStatus(statusOf(pass("ok", { enforce_at, enforced: true, new_sessions: false })), true, NOW)).toEqual({ kind: "data-limit", enforceAt: null });
    }
    expect(relayNoticeFromStatus(statusOf(pass("limit", { relay: "ok", refused: true, enforced: true, new_sessions: false }), { phase: "error" }), true, NOW)).toEqual({ kind: "pc-limit", enforceAt: null });
    expect(relayNoticeFromStatus(statusOf(pass("ok", { enforced: true })), true, NOW)).toBeNull();
    expect(relayNoticeFromStatus(statusOf(pass("ok", { enforce_at: PAST, enforced: false, new_sessions: false })), true, NOW)).toBeNull();
  });

  it("derives grace, required, not-listed, pc-limit and data-limit states from the relay status", () => {
    for (const [status, signedIn, expected] of [
      [statusOf(pass("no_account", { enforce_at: PAST })), false, { kind: "sign-in-grace", enforceAt: PAST }],
      [statusOf(pass("no_account", { relay: null, refused: true }), { phase: "error" }), false, { kind: "sign-in-required", enforceAt: null }],
      [statusOf(pass("not_listed", { enforce_at: PAST, refused: true })), true, { kind: "not-listed", enforceAt: null }],
      [statusOf(pass("limit", { refused: true })), true, { kind: "pc-limit", enforceAt: null }],
      [statusOf(pass("ok", { enforce_at: PAST, new_sessions: false })), true, { kind: "data-limit", enforceAt: null }],
    ] as const) {
      expect(relayNoticeFromStatus(status, signedIn)).toEqual(expected);
    }
  });
});

describe("relayNoticeFromStatus before the announced date", () => {
  const down: Partial<RelayStatus> = { phase: "error", error: "Relay connection lost; reconnecting.", error_code: "relay_unreachable" };
  const trying: Partial<RelayStatus> = { phase: "connecting", error_code: null };

  it("handles reminders, refusals, non-pass errors, connecting state, and unparseable dates before and after enforcement", () => {
    const cases: Array<[RelayStatus, boolean, number, RelayNoticeInfo | null | undefined]> = [
      // reminder only while nothing refused
      [statusOf(pass("no_account", { enforce_at: FUTURE })), false, NOW, { kind: "sign-in-grace", enforceAt: FUTURE }],
      [statusOf(pass("ok", { enforce_at: FUTURE, new_sessions: false })), true, NOW, null],
      // refusal by relay regardless of clock
      [statusOf(pass("no_account", { relay: null, enforce_at: FUTURE, refused: true }), { phase: "error" }), false, NOW, { kind: "sign-in-required", enforceAt: null }],
      [statusOf(pass("not_listed", { enforce_at: FUTURE, refused: true }), { phase: "error" }), true, NOW, { kind: "not-listed", enforceAt: null }],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), { phase: "error" }), true, NOW, { kind: "pc-limit", enforceAt: null }],
      // refused flag ignored before date while online
      [statusOf(pass("no_account", { enforce_at: FUTURE, refused: true })), false, NOW, { kind: "sign-in-grace", enforceAt: FUTURE }],
      [statusOf(pass("not_listed", { enforce_at: FUTURE, refused: true })), true, NOW, null],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true })), true, NOW, null],
      // down for another reason before date
      [statusOf(pass("no_account", { enforce_at: FUTURE, refused: true }), down), false, NOW, { kind: "sign-in-grace", enforceAt: FUTURE }],
      [statusOf(pass("not_listed", { enforce_at: FUTURE, refused: true }), down), true, NOW, undefined],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), down), true, NOW, undefined],
      [statusOf(pass("limit", { enforce_at: "soon", refused: true }), down), true, NOW, undefined],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), { ...down, error_code: "server_key_refused" }), true, NOW, undefined],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), { ...down, error_code: "start_failed" }), true, NOW, undefined],
      // connecting before and after date
      [statusOf(pass("not_listed", { enforce_at: FUTURE, refused: true }), trying), true, NOW, undefined],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), trying), true, NOW, undefined],
      [statusOf(pass("limit", { enforce_at: "soon", refused: true }), trying), true, NOW, undefined],
      [statusOf(pass("no_account", { enforce_at: FUTURE, refused: true }), trying), false, NOW, { kind: "sign-in-grace", enforceAt: FUTURE }],
      [statusOf(pass("not_listed", { enforce_at: FUTURE }), trying), true, NOW, null],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), trying), true, AFTER, { kind: "pc-limit", enforceAt: null }],
      // after date passed
      [statusOf(pass("no_account", { relay: null, enforce_at: FUTURE, refused: true }), down), false, AFTER, { kind: "sign-in-required", enforceAt: null }],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), down), true, AFTER, { kind: "pc-limit", enforceAt: null }],
      [statusOf(pass("ok", { enforce_at: FUTURE, refused: true, new_sessions: false }), { phase: "error" }), true, NOW, null],
      [statusOf(pass("limit", { enforce_at: FUTURE, refused: true })), true, AFTER, { kind: "pc-limit", enforceAt: null }],
      [statusOf(pass("limit", { relay: "ok", enforce_at: FUTURE })), true, AFTER, null],
      [statusOf(pass("not_listed", { enforce_at: FUTURE })), true, AFTER, null],
      // unparseable date
      [statusOf(pass("limit", { enforce_at: "soon", refused: true })), true, AFTER, null],
      [statusOf(pass("ok", { enforce_at: "soon", new_sessions: false })), true, AFTER, null],
      [statusOf(pass("no_account", { enforce_at: "soon" })), false, AFTER, { kind: "sign-in-grace", enforceAt: null }],
      [statusOf(pass("limit", { enforce_at: "soon", refused: true }), { phase: "error" }), true, NOW, { kind: "pc-limit", enforceAt: null }],
      [statusOf(pass("no_account", { relay: null, enforce_at: "soon", refused: true }), { phase: "error" }), false, NOW, { kind: "sign-in-required", enforceAt: null }],
    ];
    for (const [status, signedIn, clock, expected] of cases) {
      expect(relayNoticeFromStatus(status, signedIn, clock)).toEqual(expected);
    }
  });

  it("reads a refusal before the date from the global link's own word of the pass", () => {
    for (const error_code of ["pass_required", "pass_not_listed", "pass_limit", "pass_unavailable", "pass_refused", "pass_unsupported"] as const) {
      const refused: Partial<RelayStatus> = { phase: "error", error: "The Ovis relay needs a signed-in account (relay pass required).", error_code };
      expect([
        relayNoticeFromStatus(statusOf(pass("no_account", { relay: null, enforce_at: FUTURE, refused: true }), refused), false, NOW),
        relayNoticeFromStatus(statusOf(pass("not_listed", { enforce_at: FUTURE, refused: true }), refused), true, NOW),
        relayNoticeFromStatus(statusOf(pass("limit", { enforce_at: FUTURE, refused: true }), refused), true, NOW),
      ]).toEqual([{ kind: "sign-in-required", enforceAt: null }, { kind: "not-listed", enforceAt: null }, { kind: "pc-limit", enforceAt: null }]);
    }
  });
});

interface ProbeProps { scope: string; notice: RelayNoticeInfo | null | undefined; seen: { dismissed: boolean; dismiss: () => void }[] }
function Probe({ scope, notice, seen }: ProbeProps) { seen.push(useRelayNotice(scope, notice)); return null; }

describe("a dismissed relay notice before the announced date", () => {
  let browser: Page;
  beforeEach(() => { browser = openPage(); });
  afterEach(async () => { await browser.close(); });

  async function load(status: RelayStatus) {
    const seen: ProbeProps["seen"] = [];
    const read = (answer: RelayStatus) => relayNoticeFromStatus(answer, true, NOW);
    await browser.render(null);
    await browser.render(createElement(Probe, { scope: "", notice: read(status), seen }));
    return { latest: () => seen.at(-1)!, answer: (next: RelayStatus) => browser.render(createElement(Probe, { scope: "", notice: read(next), seen })) };
  }

  const cases: { kind: RelayNoticeInfo["kind"]; pass: Pass; error_code: NonNullable<RelayStatus["error_code"]> }[] = [
    { kind: "not-listed", pass: pass("not_listed", { enforce_at: FUTURE, refused: true }), error_code: "pass_not_listed" },
    { kind: "pc-limit", pass: pass("limit", { enforce_at: FUTURE, refused: true }), error_code: "pass_limit" },
  ];

  it.each(cases)("stays dismissed across reconnects/errors and returns after an ok connection: $kind", async ({ kind, pass: p, error_code }) => {
    const refused = statusOf(p, { phase: "error", error: "The Ovis relay needs a signed-in account (relay pass required).", error_code });
    const trying = statusOf(p, { phase: "connecting", error_code: null });
    expect(relayNoticeFromStatus(refused, true, NOW)).toEqual({ kind, enforceAt: null });
    const page = await load(refused);
    expect(page.latest().dismissed).toBe(false);
    await act(async () => { page.latest().dismiss(); });
    expect(page.latest().dismissed).toBe(true);
    await page.answer(trying);
    expect(browser.window.localStorage.getItem("ovis:relay-notice-dismissed")).toBe(JSON.stringify([` ${kind}`]));
    await page.answer(refused);
    expect(page.latest().dismissed).toBe(true);
    await page.answer(trying);
    await page.answer(statusOf(p, { phase: "error", error: "Relay connection lost; reconnecting.", error_code: "relay_unreachable" }));
    await page.answer(trying);
    await page.answer(refused);
    expect(page.latest().dismissed).toBe(true);
    await load(trying);
    expect((await load(refused)).latest().dismissed).toBe(true);

    await page.answer(trying);
    await page.answer(statusOf({ ...p, state: "ok", relay: "ok", refused: false }, { error_code: null }));
    await page.answer(refused);
    expect(page.latest().dismissed).toBe(false);
  });

  it("forgets the dismissal once the global relay lets the PC in while only a regional relay's flag stands", async () => {
    const { pass: p, error_code } = cases[0]!;
    const refused = statusOf(p, { phase: "error", error: "The Ovis relay needs a signed-in account (relay pass required).", error_code });
    const page = await load(refused);
    await act(async () => { page.latest().dismiss(); });
    expect(relayNoticeFromStatus(statusOf(p, { error_code: null }), true, NOW)).toBeNull();
    await page.answer(statusOf(p, { error_code: null }));
    await page.answer(refused);
    expect(page.latest().dismissed).toBe(false);
  });
});

describe("relayNoticeOf", () => {
  const relay = statusOf(pass("limit", { refused: true }), { phase: "error" });
  const portal = { token_configured: true, pairing_gate: "closed", bind_scope: "loopback", observed_ingress: "portal", public_exposure: "unknown" } as const;
  const open = { token_configured: false, pairing_gate: "open", bind_scope: "other", observed_ingress: "direct", public_exposure: "unknown" } as const;
  const pcLimit = { kind: "pc-limit", enforceAt: null } as const;

  it("filters notices by session role, auth via, and ingress security", () => {
    for (const [input, expected] of [
      [{ auth: { required: false, authenticated: true, via: "device", role: "drive" }, relay }, pcLimit],
      [{ auth: { required: false, authenticated: true, via: "device", role: "watch" }, relay }, null],
      [{ auth: { required: false, authenticated: true, via: "portal", role: "drive" }, relay }, null],
      [{ auth: { required: false, authenticated: true, via: "local", role: "drive" }, relay }, pcLimit],
      [{ auth: { required: false, authenticated: true, via: "relay", role: "drive" }, relay }, null],
      [{ auth: { required: false, authenticated: true, via: "token", role: "drive" }, relay, security: portal }, null],
      [{ auth: { required: false, authenticated: true, via: "device", role: "drive" }, relay, security: portal }, null],
      [{ auth: { required: false, authenticated: true, via: "device", role: "drive" }, relay, security: { ...portal, observed_ingress: "relay" } }, null],
      [{ auth: { required: false, authenticated: true, via: "open", role: "drive" }, relay, security: open }, null],
      [{ auth: { required: false, authenticated: true, via: "local", role: "drive" }, relay, security: open }, pcLimit],
      [{ auth: { required: false, authenticated: true }, relay }, pcLimit],
    ] as const) {
      expect(relayNoticeOf(input as Parameters<typeof relayNoticeOf>[0])).toEqual(expected);
    }
  });
});

describe("RelayNotice", () => {
  const t = (key: string, vars?: Record<string, string | number>) => translate("en", key, vars);

  it("renders the sign-in notice and dismiss button for an unsigned PC on the Ovis relay", () => {
    withLanguages(["en"], () => {
      const html = renderToStaticMarkup(createElement(SettingsProvider, {
        children: createElement(RelayNotice, { notice: { kind: "sign-in-grace", enforceAt: null }, onOpen: () => undefined, onDismiss: () => undefined }),
      }));
      for (const s of ['data-testid="relay-notice"', 'data-relay-notice="sign-in-grace"', "Sign-in will be required for the Ovis relay.", ">Sign in</button>", 'aria-label="Dismiss"']) {
        expect(html).toContain(s);
      }
    });
  });

  it("maps each notice kind to its action label and direct connection guidance", () => {
    expect(relayNoticeText(t, { kind: "sign-in-required", enforceAt: null })).toEqual({
      text: "The Ovis relay needs an Ovis account. Sign in, or connect over the same Wi-Fi or Tailscale.",
      actionLabel: "Sign in",
    });
    expect([
      relayNoticeText(t, { kind: "not-listed", enforceAt: null }).actionLabel,
      relayNoticeText(t, { kind: "pc-limit", enforceAt: null }).actionLabel,
      relayNoticeText(t, { kind: "data-limit", enforceAt: null }).actionLabel,
    ]).toEqual(["Account", "PCs & devices", "PCs & devices"]);
  });
});
