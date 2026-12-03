import { describe, expect, it } from "bun:test";
import type { SecuritySummary } from "../../shared/access.ts";
import { AGENT_CATALOG, catalogRow, type AgentCatalogRow, type AgentInstallState } from "../../shared/agent-catalog.ts";
import type { HealthAuth, RelayStatus } from "../../shared/protocol.ts";
import type { ProviderUsage } from "../../shared/usage.ts";
import { onSetupGuideRequest, openSetupGuide } from "./setupGuide.ts";
import {
  agentRows, alertsFailed, alertsHere, alertsSurfaces, autoOpen, CHECK_SETTLE_MS, checkList,
  checkStatus, FIRST_RUN, foundAgents, GUIDE_STORAGE_KEY, guideStep, INSTALL_GIVE_UP_MS,
  installedHere, openInFolder, otherDevice, pairedSince, phoneBoxMode, phoneBoxOpensFirst,
  phoneBoxStays, phoneWay, preferredAgent, readGuide, readSignedIn, relayOnlyPc, relayStep,
  REOPENED, saveGuide, settleDelay, setupLeft, setupView, signedInAgents, tileState, turnsUsageOn,
  type AlertsFacts, type AlertsHere, type FreshFacts, type PcCheck,
} from "./setupGuideFlow.ts";
import { memoryStorage, withGlobals } from "./test-helpers.ts";

const FRESH: FreshFacts = { workspaces: 0, savedSettings: false, sharedRevision: 0, pairingGate: "open", watching: false };
const MISSING: AgentInstallState = { installed: false, binary: null, on_path: null, version: null, version_error: null, meets_min_version: null };
const row = (id: string, state: Partial<AgentInstallState> = {}): AgentCatalogRow => catalogRow(AGENT_CATALOG.find((e) => e.id === id)!, "linux", { ...MISSING, ...state });
const installed = (id: string, version: string | null = "1.0.0"): AgentCatalogRow => row(id, { installed: true, binary: id, on_path: true, version });
const answer = (...found: AgentCatalogRow[]): AgentCatalogRow[] => AGENT_CATALOG.map((e) => found.find((one) => one.id === e.id) ?? row(e.id));
const check = (patch: Partial<PcCheck>): PcCheck => ({ checking: false, catalog: null, failed: false, ...patch });
const auth = (via: HealthAuth["via"], role: HealthAuth["role"] = "drive"): HealthAuth => ({ required: false, authenticated: true, via, role });
const deviceRow = (id: string, extra = {}) => ({ id, label: `device ${id}`, role: "drive" as const, created_at: "2026-11-15T00:00:00Z", last_seen_at: null, current: false, ...extra });

describe("autoOpen, guideStep and storage", () => {
  it("opens only on a fresh install once facts are known", () => {
    for (const [patch, expected] of [
      [{}, true], [{ pairingGate: "unavailable" }, true], [{ workspaces: 1 }, false], [{ savedSettings: true }, false],
      [{ sharedRevision: 3 }, false], [{ pairingGate: "closed" }, false], [{ watching: true }, false],
      [{ workspaces: null }, false], [{ sharedRevision: null }, false],
    ] as const) expect(autoOpen({ ...FRESH, ...patch })).toBe(expected);
  });

  it("handles guideStep, storage persistence, reopened flag and damaged records", () => {
    expect([FIRST_RUN, REOPENED]).toEqual([{ step: "setup" }, { step: "setup", reopened: true }]);
    expect(guideStep({ ...REOPENED, at: "theme" }, { type: "moved" })).toBe(REOPENED);
    expect(guideStep({ ...REOPENED, at: "phone" }, { type: "moved" })).toEqual(REOPENED);
    expect(guideStep(REOPENED, { type: "moved" })).toBe(REOPENED);
    expect(guideStep(FIRST_RUN, { type: "moved" })).toBe(FIRST_RUN);
    expect([turnsUsageOn(FIRST_RUN), turnsUsageOn(REOPENED)]).toEqual([true, false]);
    expect(readGuide({ getItem: () => JSON.stringify({ status: "open", state: { step: "welcome" } }) })).toEqual({ status: "open", state: FIRST_RUN });

    const storage = memoryStorage();
    expect(readGuide(storage)).toBeNull();
    saveGuide(storage, REOPENED);
    expect(readGuide(storage)).toEqual({ status: "open", state: REOPENED });
    saveGuide(storage, { ...REOPENED, at: "phone" });
    expect(readGuide(storage)).toEqual({ status: "open", state: { ...REOPENED, at: "phone" } });
    storage.setItem(GUIDE_STORAGE_KEY, JSON.stringify({ status: "open", state: { ...REOPENED, at: "elsewhere" } }));
    expect(readGuide(storage)).toEqual({ status: "closed" });
    saveGuide(storage, null);
    expect(readGuide(storage)).toEqual({ status: "closed" });
    for (const raw of ["{", "[]", '{"status":"open","state":{"step":"nowhere"}}', '{"status":"open"}', '{"status":"open","state":{"step":"agent"}}', '{"status":"open","state":{"step":"welcome","outcomes":{},"plan":null,"agent":null,"signedIn":false}}']) {
      storage.setItem("ovis:setup-guide", raw);
      expect(readGuide(storage)).toEqual({ status: "closed" });
    }
  });
});

describe("the setup screen after the PC check", () => {
  it("computes setupView, agentRows, installedHere, preferredAgent, signedInAgents, settleDelay and checkList", () => {
    expect([setupView(check({ checking: true })), setupView(check({})), setupView(check({ checking: true, catalog: answer(installed("claude")) }))]).toEqual(["checking", "checking", "checking"]);
    expect([setupView(check({ catalog: answer(installed("codex")) })), setupView(check({ catalog: answer() })), setupView(check({ failed: true }))]).toEqual(["agents", "agents", "failed"]);

    const catalog = [row("codex"), installed("pi"), row("claude"), installed("hermes"), row("opencode"), row("devin", { installed: null })];
    expect(agentRows(catalog, []).map((a) => a.id)).toEqual(["claude", "codex", "pi", "opencode", "devin"]);
    expect(agentRows(null, [])).toEqual([]);
    const c2 = [row("claude"), row("opencode"), row("pi")];
    expect(agentRows(c2, ["pi"]).map((a) => a.id)).toEqual(["claude", "pi", "opencode"]);
    expect([installedHere(c2[2]!, ["pi"]), installedHere(c2[0]!, ["pi"]), installedHere(installed("claude"), [])]).toEqual([true, false, true]);

    expect(preferredAgent(foundAgents(answer(installed("codex"), installed("claude"), installed("pi"))), null)?.id).toBe("claude");
    expect(preferredAgent(foundAgents(answer(installed("pi"), installed("codex"))), null)?.id).toBe("codex");
    expect(preferredAgent(foundAgents(answer(installed("pi"), installed("omo"))), null)?.id).toBe("omo");
    expect(preferredAgent(foundAgents(answer(installed("claude"), installed("codex"))), "codex")?.id).toBe("codex");
    expect(preferredAgent([], null)).toBeNull();

    const account = (id: ProviderUsage["id"], key: string, problem: ProviderUsage["problem"]): ProviderUsage => ({ id, key, account: null, plan: null, windows: [], problem, checked_at: null });
    const recorded = (signedIn: boolean, problem: ProviderUsage["problem"] = null): ProviderUsage =>
      ({ ...account("claude", "r", problem), checked_at: "2026-09-29T12:00:00Z", recorded: { by: "omp", stale: false, signed_in: signedIn } });
    expect(signedInAgents([])).toEqual([]);
    expect(signedInAgents([account("claude", "a", null), account("claude", "b", "rate_limited"), account("codex", "c", "expired"), account("copilot", "d", null)])).toEqual(["claude", "copilot"]);
    expect(signedInAgents([recorded(false), account("copilot", "d", null)])).toEqual(["copilot"]);
    expect(signedInAgents([recorded(true), account("copilot", "d", null)])).toEqual(["claude", "copilot"]);
    expect(signedInAgents([recorded(true, "rate_limited")])).toEqual(["claude"]);
    expect(signedInAgents([recorded(true, "expired")])).toEqual([]);

    expect([settleDelay(1000, 1000), settleDelay(1000, 1000 + CHECK_SETTLE_MS - 100), settleDelay(1000, 1000 + CHECK_SETTLE_MS), settleDelay(1000, 3000)])
      .toEqual([CHECK_SETTLE_MS, 100, 0, 0]);
    expect([checkStatus(undefined), checkStatus(installed("claude", "2.1.311")), checkStatus(installed("claude", null)), checkStatus(row("claude")), checkStatus(row("claude", { installed: null }))])
      .toEqual([{ kind: "looking" }, { kind: "installed", version: "2.1.311" }, { kind: "installed", version: null }, { kind: "missing" }, { kind: "unknown" }]);

    const listed = checkList(AGENT_CATALOG, null);
    expect(listed.map((o) => o.id)).toEqual(AGENT_CATALOG.filter((e) => e.kind === "harness").map((e) => e.id));
    expect(listed.every((o) => o.status.kind === "looking")).toBe(true);
    const answered = checkList(AGENT_CATALOG, answer(installed("codex", "0.163.0")));
    expect(answered.find((o) => o.id === "codex")).toEqual({ id: "codex", name: "Codex", status: { kind: "installed", version: "0.163.0" } });
    expect(answered.find((o) => o.id === "claude")?.status).toEqual({ kind: "missing" });
    const extra = { ...installed("claude"), id: "newcomer", name: "Newcomer" };
    expect(checkList(AGENT_CATALOG, [...answer(), extra]).at(-1)).toEqual({ id: "newcomer", name: "Newcomer", status: { kind: "installed", version: "1.0.0" } });
  });
});

describe("openSetupGuide, readSignedIn and openInFolder", () => {
  it("openSetupGuide reaches every listener until unsubscribed", () => {
    withGlobals({ window: new EventTarget() }, () => {
      const asked: unknown[] = [];
      const stop = onSetupGuideRequest((at) => { asked.push(at); });
      openSetupGuide(); openSetupGuide("phone");
      expect(asked).toEqual([undefined, "phone"]);
      stop(); openSetupGuide();
      expect(asked).toHaveLength(2);
    });
  });

  it("readSignedIn retries failures and stops cleanly on cancel", async () => {
    const scheduler = () => {
      const waiting: (() => void)[] = [];
      let cancelled = 0;
      return { waiting, cancelled: () => cancelled, schedule: (run: () => void) => { waiting.push(run); return () => { cancelled += 1; }; } };
    };
    const settled = () => new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r)));

    const answers = [Promise.reject(new Error("offline")), Promise.resolve(2)], found: number[] = [], timer = scheduler();
    readSignedIn(() => answers.shift()!, (c) => found.push(c), timer.schedule);
    await settled();
    expect(timer.waiting.length).toBe(1);
    timer.waiting.shift()!();
    await settled();
    expect(found).toEqual([2]);

    let reads = 0; const found2: number[] = [], t2 = scheduler(), late = Promise.withResolvers<number>();
    const cancel = readSignedIn(() => (++reads === 1 ? Promise.reject(new Error("offline")) : late.promise), (c) => found2.push(c), t2.schedule);
    await settled(); cancel();
    expect([t2.cancelled(), reads]).toEqual([1, 1]);
    const stop = readSignedIn(() => late.promise, (c) => found2.push(c), scheduler().schedule);
    stop(); late.resolve(3); await settled();
    expect(found2).toEqual([]);
  });

  it("openInFolder uses last folder, falls back to home when gone, and propagates other errors", async () => {
    const gone = (r: unknown) => r === "gone";
    const a1: string[] = [];
    expect(await openInFolder((d) => { a1.push(d); return Promise.resolve(d); }, "/work/app", "~", gone)).toBe("/work/app");
    expect(a1).toEqual(["/work/app"]);
    const a2: string[] = [];
    expect(await openInFolder((d) => { a2.push(d); return d === "~" ? Promise.resolve(d) : Promise.reject("gone"); }, "/work/old", "~", gone)).toBe("~");
    expect(a2).toEqual(["/work/old", "~"]);
    await expect(openInFolder(() => Promise.reject("offline"), "/work/app", "~", gone)).rejects.toBe("offline");
    const a3: string[] = [];
    await expect(openInFolder((d) => { a3.push(d); return Promise.reject("gone"); }, "~", "~", gone)).rejects.toBe("gone");
    expect(a3).toEqual(["~"]);
  });
});

describe("tileState, phone boxes, relay and devices", () => {
  it("computes tileState across installed, installing, stuck, failed and missing", () => {
    const tab = { pane_id: "w1:p2", workspace_id: "w1", command: "curl -fsSL https://claude.ai/install.sh | bash", shell: "posix" as const };
    for (const [args, expected] of [
      [[true, { kind: "idle" }, false, 0], "installed"],
      [[true, { kind: "installing", tab }, false, 1000], "installed"],
      [[false, { kind: "installed", version: "2.1.312", onPath: true }, false, 0], "installed"],
      [[false, { kind: "ready", version: "1.0.0" }, false, 0], "installed"],
      [[false, { kind: "idle" }, true, 0], "installing"],
      [[false, { kind: "installing", tab }, false, 1000], "installing"],
      [[false, { kind: "installing", tab }, false, INSTALL_GIVE_UP_MS], "stuck"],
      [[false, { kind: "failed", message: "offline", after: "install" }, false, 0], "failed"],
      [[false, { kind: "idle" }, false, 0], "missing"],
      [[false, { kind: "failed", message: "offline", after: "install" }, true, 0], "installing"],
      [[false, { kind: "idle" }, true, INSTALL_GIVE_UP_MS], "stuck"],
    ] as const) expect(tileState(...(args as Parameters<typeof tileState>))).toBe(expected);
  });

  it("computes phoneBoxOpensFirst, phoneBoxStays, phoneBoxMode, phoneWay and relayStep", () => {
    expect([phoneBoxOpensFirst({ step: "setup" }, true), phoneBoxOpensFirst({ step: "setup" }, false), phoneBoxOpensFirst(REOPENED, true)]).toEqual([true, false, false]);
    for (const [open, way, blocked, expected] of [
      ["first-run", "wait", false, true], ["first-run", "relay", false, true], ["first-run", "other", false, false],
      ["tap", "other", false, true], ["first-run", "other", true, true],
    ] as const) expect(phoneBoxStays(open, way, blocked)).toBe(expected);

    for (const [url, a, expected] of [
      [undefined, auth("tailscale"), "wait"], ["http://100.1.2.3:7317", null, "wait"],
      ["http://100.1.2.3:7317", auth("tailscale"), "qr"], ["http://100.1.2.3:7317", auth("device"), "qr"],
      ["http://100.1.2.3:7317", auth("open"), "pair-self"], [null, auth("tailscale"), "settings"], ["http://100.1.2.3:7317", auth(undefined), "settings"],
    ] as const) expect(phoneBoxMode(url, a)).toBe(expected);

    const relay = (blocked: RelayStatus["blocked"] | "loading" | "unsupported") => ({
      unsupported: blocked === "unsupported", status: blocked === "loading" || blocked === "unsupported" ? null : { blocked },
    });
    for (const [r, hosted, a, expected] of [
      [relay(null), false, auth("local"), "relay"], [relay(null), false, auth("open"), "relay"], [relay(null), false, auth("device"), "relay"],
      [relay("loading"), false, auth("local"), "wait"], [relay(null), false, null, "wait"],
      [relay("unsupported"), false, auth("local"), "other"], [relay(null), true, auth("relay"), "other"],
      [relay("serve_only"), false, auth("local"), "other"], [relay("identity_unreadable"), false, auth("local"), "other"],
      [relay(null), false, auth("device", "watch"), "other"], [relay(null), false, auth("portal"), "other"],
    ] as const) expect(phoneWay(r, hosted, a)).toBe(expected);

    for (const [input, expected] of [
      [{ phase: "off", error: null }, "off"], [{ phase: "connecting", error: null }, "starting"],
      [{ phase: "error", error: "Could not reach the relay." }, "starting"], [{ phase: "online", error: null }, "online"],
      [{ phase: "off", error: "Could not start the relay." }, "not-started"],
    ] as const) expect(relayStep(input)).toBe(expected);
  });

  it("handles otherDevice, pairedSince, setupLeft, alertsFailed and relayOnlyPc", () => {
    const self = deviceRow("self", { label: "this browser", current: true });
    expect([otherDevice([]), otherDevice([deviceRow("self", { current: true })]), otherDevice([deviceRow("self", { current: true }), deviceRow("phone")])]).toEqual([null, null, "device phone"]);
    expect(otherDevice([self, { ...self, id: "phone", label: "Pixel 9", current: false, via_relay: true, account: "me@example.com" }])).toBe("Pixel 9");
    expect(otherDevice([self, { ...self, id: "joined", label: "Pixel 8", current: false, via_relay: true, through_account: true }])).toBe("Pixel 8");

    const known = new Set(["old"]);
    expect(pairedSince([deviceRow("old")], known)).toBeUndefined();
    expect(pairedSince([deviceRow("old"), deviceRow("joined", { via_relay: true, through_account: true })], known)).toBeUndefined();
    expect(pairedSince([deviceRow("old"), deviceRow("joined", { through_account: true }), deviceRow("phone", { via_relay: true })], known)?.id).toBe("phone");
    expect(pairedSince([deviceRow("phone")], null)).toBeUndefined();

    expect(setupLeft({ workspace: true, phone: true, alerts: true })).toEqual({ done: 4, total: 4, at: null });
    expect(setupLeft({ workspace: true, phone: false, alerts: true })).toEqual({ done: 3, total: 4, at: "phone" });
    expect(setupLeft({ workspace: true, phone: true, alerts: false })).toEqual({ done: 3, total: 4, at: "phone" });
    expect(setupLeft({ workspace: false, phone: false, alerts: false })).toEqual({ done: 1, total: 4, at: "agent" });

    for (const r of ["unsupported", "no-worker", "failed", "gone", "refused", "unregistered", "permission"]) expect(alertsFailed(r, false)).toBe(true);
    expect(alertsFailed("sent", false)).toBe(false);
    for (const r of ["unsupported", "no-worker", "failed", "gone", "refused", "sent"]) expect(alertsFailed(r, true)).toBe(false);
    expect(alertsFailed("permission", true)).toBe(true);

    const facts = (bind_scope: SecuritySummary["bind_scope"], observed_ingress: SecuritySummary["observed_ingress"]): SecuritySummary =>
      ({ token_configured: true, pairing_gate: "closed", bind_scope, observed_ingress, public_exposure: "unknown" });
    expect(relayOnlyPc(facts("loopback", "direct"))).toBe(true);
    for (const [b, i] of [["other", "direct"], ["tailnet", "direct"], ["loopback", "tailscale"], ["loopback", "funnel"], ["loopback", "proxy"], ["loopback", "unknown"]] as const) {
      expect(relayOnlyPc(facts(b, i))).toBe(false);
    }
  });
});

describe("alertsHere: what the step, Done and Setup: N left say of this device's alerts", () => {
  const record = (fields: Partial<AlertsFacts["push"]> = {}): AlertsFacts["push"] => ({ checked: true, problem: null, delivered: true, ...fields });
  const base: AlertsFacts = { alertsOn: true, notifications: "granted", desktop: false, pushSupported: true, pushOn: true, push: record(), confirmed: null };
  it.each<[string, Partial<AlertsFacts>, AlertsHere]>([
    ["the Alerts switch off", { alertsOn: false }, "off"],
    ["never subscribed: permission not asked yet", { notifications: "default", pushOn: false, push: record({ delivered: null }) }, "off"],
    ["subscribed, and a push to it delivered", {}, "on"],
    ["the confirmation push refused for good (rejected)", { push: record({ problem: "rejected", delivered: false }) }, "off"],
    ["the confirmation push refused for good (key mismatch)", { push: record({ problem: "key-mismatch", delivered: false }) }, "off"],
    ["the confirmation push failed for a while, never delivered (and after a reload)", { push: record({ delivered: false }) }, "off"],
    ["delivered once, then a push failed for a while", { push: record({ delivered: true }) }, "on"],
    ["the push service retired it (410), once a look read it (visibility, reload)", { push: record({ problem: "gone" }) }, "off"],
    ["the permission taken back, tab in view or hidden", { notifications: "denied", push: record({ problem: "permission" }) }, "off"],
    ["push health not answered yet since the load", { push: record({ checked: false, delivered: null }) }, "checking"],
    ["push health's request failed (500, the network): not checked", { push: record({ checked: false, delivered: null }) }, "checking"],
    ["the subscription missing on the PC", { push: record({ problem: "missing", delivered: null }) }, "off"],
    ["the desktop app, notifications allowed", { desktop: true, pushSupported: false, pushOn: false, push: record({ checked: false, delivered: null }) }, "on"],
    ["the desktop app, notifications refused", { desktop: true, notifications: "denied", pushSupported: false, pushOn: false }, "off"],
    ["no Notification API (plain http)", { notifications: "unsupported", pushSupported: false, pushOn: false }, "unavailable"],
    ["no Notification API (plain http), the switch off", { alertsOn: false, notifications: "unsupported", pushSupported: false, pushOn: false }, "unavailable"],
    ["a working subscription with no delivery recorded yet (an automatic re-subscription)", { push: record({ delivered: false }) }, "off"],
    ["notifications but no push (not the desktop app)", { pushSupported: false, pushOn: false, push: record({ delivered: null }) }, "off"],
    ["older server or open LAN: confirmation push got through", { push: record({ delivered: null }), confirmed: true }, "on"],
    ["older server or open LAN: confirmation push failed", { push: record({ delivered: null }), confirmed: false }, "off"],
    ["older server or open LAN: subscribed before outcome was kept", { push: record({ delivered: null }), confirmed: null }, "on"],
    ["older server or open LAN: no subscription", { pushOn: false, push: record({ delivered: null }) }, "off"],
    ["a delivered subscription, permission not granted", { notifications: "default" }, "off"],
    ["a delivered subscription, no push in this browser", { pushSupported: false }, "off"],
    ["a delivered subscription, health not read yet", { push: record({ checked: false }) }, "checking"],
  ])("%s", (_name, facts, expected) => {
    expect(alertsHere({ ...base, ...facts })).toBe(expected);
  });

  it("shows each answer the same way on the step, Done and the row", () => {
    expect([alertsSurfaces("on"), alertsSurfaces("off"), alertsSurfaces("checking"), alertsSurfaces("unavailable")]).toEqual([
      { step: "send-test", done: "done", row: "done" }, { step: "turn-on", done: "not-yet", row: "left" },
      { step: "checking", done: "checking", row: "wait" }, { step: "note", done: "unavailable", row: "done" },
    ]);
  });
});
