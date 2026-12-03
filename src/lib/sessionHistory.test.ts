import { describe, expect, it } from "bun:test";
import type { HerdrPane, SessionHistoryRow } from "../../shared/protocol.ts";
import { formatChatTimestamp } from "./chatTimestamp.ts";
import type { Translate } from "./i18n.ts";
import { claudeResumeRequest, inFlightGuard, observeRecentResume, paneShowingRow, paneShowingSession, RECENT_RESUME_MS, recentlyResumedPane, recentResumeEnded, resumeTabRequest, rowKey, sessionHistoryAgent, sessionHistoryListAgent, sessionHistorySourcePane, sessionRowTime, standingResume, type RecentResume } from "./sessionHistory.ts";

const ID = "00000000-0000-4000-8000-000000000002";
const pane = (overrides: Partial<HerdrPane>): HerdrPane => ({
  pane_id: "p1", tab_id: "t1", terminal_id: "term1", workspace_id: "w1", agent: "codex", agent_status: "idle", focused: false, revision: 1, ...overrides,
}) as HerdrPane;
const row = (overrides: Partial<SessionHistoryRow> = {}): SessionHistoryRow => ({
  id: ID, title: "Retry budget", firstMessage: "Cap the retries", startedAt: null, updatedAt: "2026-09-25T09:09:00.000Z",
  resume: { argv: ["codex", "resume", ID] }, ...overrides,
});

describe("sessionHistoryListAgent & sessionHistoryAgent", () => {
  it("picks the right history agent for pane scope, workspace fallback, and agent filter", () => {
    expect([
      sessionHistoryListAgent({ agent: "codex", scope: "pane" }, "claude", ["claude"]),
      sessionHistoryListAgent({ agent: "copilot", scope: "pane" }, "claude", ["claude", "codex"]),
      sessionHistoryListAgent({ agent: null, scope: "pane" }, "claude", ["claude"]),
      sessionHistoryListAgent({ agent: "omp" }, "claude", ["codex"]),
      sessionHistoryListAgent({ agent: "copilot" }, "codex", ["claude"]),
      sessionHistoryListAgent({ agent: null }, null, ["copilot", null, "pi"]),
      sessionHistoryListAgent(undefined, undefined, []),
      sessionHistoryAgent("codex"), sessionHistoryAgent("agy"), sessionHistoryAgent("bash"), sessionHistoryAgent(null), sessionHistoryAgent(undefined),
    ]).toEqual(["codex", null, null, "omp", "codex", "pi", "claude", "codex", "agy", null, null, null]);
  });
});

describe("sessionHistorySourcePane", () => {
  const shell = pane({ pane_id: "shell", agent: null }), codex = pane({ pane_id: "codex" });
  const claude = pane({ pane_id: "claude", agent: "claude" }), another = pane({ pane_id: "another", agent: "claude" });
  const panes = [shell, codex, claude, another];
  const noClaude = [pane({ pane_id: "elsewhere", workspace_id: "w2", agent: "claude" }), shell, codex];

  it.each([
    ["claude", panes, { workspaceId: "w1", selectedPaneId: "shell" }, "claude"],
    ["claude", panes, { workspaceId: "w1", selectedPaneId: "codex" }, "claude"],
    ["claude", panes, { workspaceId: "w1", askingPaneId: "codex", selectedPaneId: "shell" }, "claude"],
    ["claude", panes, { workspaceId: "w1", askingPaneId: "another", selectedPaneId: "claude" }, "another"],
    ["claude", panes, { workspaceId: "w1", askingPaneId: "codex", selectedPaneId: "another" }, "another"],
    ["claude", noClaude, { workspaceId: "w1", askingPaneId: "codex", selectedPaneId: "shell" }, "codex"],
    ["claude", noClaude, { workspaceId: "w1", askingPaneId: "closed", selectedPaneId: "codex" }, "codex"],
    ["claude", noClaude, { workspaceId: "w1", askingPaneId: "closed", selectedPaneId: "elsewhere" }, "shell"],
    ["claude", panes, { workspaceId: "empty", askingPaneId: "claude" }, null],
    ["codex", panes, { workspaceId: "w1", askingPaneId: "shell", selectedPaneId: "claude" }, "shell"],
  ] as const)("resolves source pane for %s %o -> %o", (agent, list, req, expected) => {
    expect(sessionHistorySourcePane(agent, [...list], req)).toBe(expected);
  });
});

describe("sessionRowTime", () => {
  const t: Translate = (key, vars) => JSON.stringify({ key, vars });
  const now = Date.parse("2026-10-01T12:00:00.000Z");
  const updated = formatChatTimestamp(row().updatedAt, now, "en-US", t)!;

  it("formats updated label, start+updated tooltip, and fallbacks", () => {
    const startedAt = "2026-09-24T08:00:00.000Z";
    const time = sessionRowTime(row({ startedAt }), now, "en-US", t)!;
    expect(time.label).toBe(updated.label);
    expect((JSON.parse(time.title) as { vars: unknown }).vars).toEqual({ started: formatChatTimestamp(startedAt, now, "en-US", t)!.full, updated: updated.full });
    expect([
      sessionRowTime(row({ startedAt: null }), now, "en-US", t),
      sessionRowTime(row({ startedAt: "not a time" }), now, "en-US", t),
      sessionRowTime(row({ updatedAt: "not a time" }), now, "en-US", t),
    ]).toEqual([{ label: updated.label, title: updated.full }, { label: updated.label, title: updated.full }, null]);
  });
});

describe("paneShowingSession, resumeTabRequest & Claude store binding", () => {
  const ALTERNATE = "a".repeat(24), DEFAULT = "d".repeat(24);
  const claudeRow = (store: string | null, paneId = "p1") => row({ resume: { argv: ["claude", "--resume", ID], ...(store === null ? {} : { source: { pane_id: paneId, store_key: store } }) } });
  const reporting = (paneId: string, agent: "claude" | "codex" = "claude") => pane({ pane_id: paneId, agent, agent_session: { agent, kind: "id", source: `herdr:${agent}`, value: ID } });

  it("matches panes by session id or path filename, ignoring wrong agent/workspace/empty", () => {
    const byId = [pane({ pane_id: "p1" }), reporting("p2", "codex"), pane({ pane_id: "p3", workspace_id: "w2", agent_session: { agent: "codex", kind: "id", source: "herdr:codex", value: ID } })];
    expect(paneShowingSession(byId, "w1", "codex", ID)?.pane_id).toBe("p2");

    const byPath = [
      pane({ pane_id: "claude", agent: "claude", agent_session: { agent: "claude", kind: "path", source: "herdr:claude", value: `/home/u/.claude/projects/-home-u-work/${ID}.jsonl` } }),
      pane({ pane_id: "codex", agent_session: { agent: "codex", kind: "path", source: "herdr:codex", value: `/home/u/.codex/sessions/2026/09/25/rollout-2026-09-25T09-09-00-${ID}.jsonl` } }),
      pane({ pane_id: "omp", agent: "omp", agent_session: { agent: "omp", kind: "path", source: "herdr:omp", value: `C:\\Users\\u\\.omp\\agent\\sessions\\-work\\2026-09-25T09-09-00_${ID}.jsonl` } }),
    ];
    expect([
      paneShowingSession(byPath, "w1", "claude", ID)?.pane_id,
      paneShowingSession(byPath, "w1", "codex", ID)?.pane_id,
      paneShowingSession(byPath, "w1", "omp", ID)?.pane_id,
      paneShowingSession([pane({ agent_session: { agent: "codex", kind: "path", source: "herdr:codex", value: `/s/x${ID}.jsonl` } })], "w1", "codex", ID),
    ]).toEqual(["claude", "codex", "omp", undefined]);

    const misses = [
      reporting("other-agent", "claude"),
      pane({ pane_id: "other-ws", workspace_id: "w2", agent_session: { agent: "codex", kind: "id", source: "herdr:codex", value: ID } }),
      pane({ pane_id: "silent", agent_session: null }),
      pane({ pane_id: "empty", agent_session: { agent: "codex", kind: "id", source: "herdr:codex", value: "" } }),
    ];
    expect([paneShowingSession(misses, "w1", "codex", ID), paneShowingSession(misses, "w1", "codex", "")]).toEqual([undefined, undefined]);
  });

  it("builds resumeTabRequest / claudeResumeRequest and scopes Claude rows by store", () => {
    expect(resumeTabRequest(row(), "w1", "/home/u/work")).toEqual({ workspace_id: "w1", cwd: "/home/u/work", label: null, agent: { kind: "codex", args: ["resume", ID] } });
    expect([
      resumeTabRequest(row({ resume: null }), "w1", "/home/u/work"),
      resumeTabRequest(row({ resume: { argv: [] } }), "w1", "/home/u/work"),
      claudeResumeRequest(claudeRow(ALTERNATE), "w1"),
      claudeResumeRequest(claudeRow(null), "w1"),
      resumeTabRequest(claudeRow(null), "w1", "/home/u/work"),
      resumeTabRequest(claudeRow(ALTERNATE), "w1", "/home/u/work"),
      claudeResumeRequest(row(), "w1"),
    ]).toEqual([null, null, { workspace_id: "w1", pane_id: "p1", agent: "claude", session_id: ID, store_key: ALTERNATE }, null, null, null, null]);

    const p2Only = [pane({ pane_id: "p1", agent: "claude" }), reporting("p2")];
    expect([
      paneShowingSession(p2Only, "w1", "claude", ID)?.pane_id,
      paneShowingRow(p2Only, "w1", "claude", claudeRow(ALTERNATE, "p1")),
      paneShowingRow([reporting("p1")], "w1", "claude", claudeRow(ALTERNATE, "p1"))?.pane_id,
      paneShowingRow([reporting("p2"), reporting("p1")], "w1", "claude", claudeRow(ALTERNATE, "p1"))?.pane_id,
      paneShowingRow([reporting("p1")], "w1", "claude", claudeRow(null)),
      paneShowingRow([reporting("p1", "codex")], "w1", "codex", row())?.pane_id,
    ]).toEqual(["p2", undefined, "p1", "p1", undefined, "p1"]);

    const rec: RecentResume = { machineId: "local", workspaceId: "w1", agent: "claude", id: ID, store: ALTERNATE, paneId: "p-new", at: 1_000, seen: true };
    const freshClaude = [pane({ pane_id: "p-new", agent: "claude", agent_session: null })];
    expect([
      standingResume([rec], freshClaude, "local", "w1", "claude", ID, 2_000, ALTERNATE),
      standingResume([rec], freshClaude, "local", "w1", "claude", ID, 2_000, DEFAULT),
      recentlyResumedPane([rec], freshClaude, "local", "w1", "claude", ID, 2_000, DEFAULT),
      recentlyResumedPane([rec], freshClaude, "local", "w1", "claude", ID, 2_000, ALTERNATE)?.pane_id,
      rowKey(row()),
    ]).toEqual([rec, undefined, undefined, "p-new", `:${ID}`]);
    expect(rowKey(claudeRow(ALTERNATE))).not.toBe(rowKey(claudeRow(DEFAULT)));
  });
});

describe("inFlightGuard", () => {
  it("runs one task at a time and releases after success or failure", async () => {
    const guard = inFlightGuard();
    const deferred = Promise.withResolvers<string>();
    const first = guard.run(() => deferred.promise);
    expect([first !== null, guard.busy(), guard.run(() => Promise.resolve("second"))]).toEqual([true, true, null]);
    deferred.resolve("first");
    expect([await first, guard.busy(), await guard.run(() => Promise.resolve("third"))]).toEqual(["first", false, "third"]);

    await expect(guard.run(() => Promise.reject(new Error("refused")))).rejects.toThrow("refused");
    expect([guard.busy(), await guard.run(() => Promise.resolve("again"))]).toEqual([false, "again"]);
  });
});

describe("a session resumed a moment ago (the reopen window)", () => {
  const record: RecentResume = { machineId: "local", workspaceId: "w1", agent: "codex", id: ID, paneId: "p-new", at: 1_000, seen: true };
  const fresh = pane({ pane_id: "p-new", agent_session: null });
  const unseen = { ...record, seen: false };
  const absent = [pane({ pane_id: "p1" })];

  it("matches by PC, workspace, agent, session, and stays open while unreported", () => {
    const later = 1_000 + 121_000;
    expect([
      recentlyResumedPane([record], [pane({ pane_id: "p1" }), fresh], "local", "w1", "codex", ID, 2_000)?.pane_id,
      recentResumeEnded(record, [fresh], 2_000),
      recentlyResumedPane([record], [fresh], "remote-pc", "w1", "codex", ID, 2_000),
      recentlyResumedPane([record], [fresh], "local", "w2", "codex", ID, 2_000),
      recentlyResumedPane([record], [fresh], "local", "w1", "claude", ID, 2_000),
      recentlyResumedPane([record], [fresh], "local", "w1", "codex", "other", 2_000),
      recentResumeEnded(record, [fresh], later),
      recentlyResumedPane([record], [fresh], "local", "w1", "codex", ID, later)?.pane_id,
      recentResumeEnded(record, [fresh], 1_000 + 10 * RECENT_RESUME_MS),
      recentResumeEnded(unseen, [fresh], 1_000 + 10 * RECENT_RESUME_MS),
    ]).toEqual(["p-new", false, undefined, undefined, undefined, undefined, false, "p-new", false, false]);
  });

  it("ends on session evidence, pane removal, or agent exit after running; holds during startup and unseen grace", () => {
    const ran = { ...record, ran: true };
    expect([
      recentResumeEnded(record, [pane({ pane_id: "p-new", agent_session: { agent: "codex", kind: "id", source: "herdr:codex", value: ID } })], 2_000),
      recentResumeEnded(record, [pane({ pane_id: "p-new", agent_session: { agent: "codex", kind: "id", source: "herdr:codex", value: "another" } })], 2_000),
      recentResumeEnded(record, absent, 2_000),
      recentResumeEnded(ran, [pane({ pane_id: "p-new", agent: null, agent_session: null })], 2_000),
      recentResumeEnded(ran, [pane({ pane_id: "p-new", agent: "claude", agent_session: null })], 1_000 + 10 * RECENT_RESUME_MS),
      standingResume([ran], [pane({ pane_id: "p-new", agent: null, agent_session: null })], "local", "w1", "codex", ID, 2_000),
    ]).toEqual([true, true, true, true, true, undefined]);

    for (const agent of [null, "pi", "claude"]) {
      const starting = [pane({ pane_id: "p-new", agent, agent_session: null })];
      expect([recentResumeEnded(record, starting, 2_000), standingResume([record], starting, "local", "w1", "codex", ID, 2_000)]).toEqual([false, record]);
    }

    let current: RecentResume = { ...record, agent: "omo", seen: false };
    const step = (agent: string | null) => {
      const panes = [pane({ pane_id: "p-new", agent, agent_session: null })];
      current = observeRecentResume(current, panes);
      return recentResumeEnded(current, panes, 2_000);
    };
    expect([null, "pi", "claude", "omo", "omo"].map(step)).toEqual([false, false, false, false, false]);
    expect([current.seen && current.ran, step(null)]).toEqual([true, true]);

    expect([
      recentResumeEnded(unseen, absent, 1_000 + RECENT_RESUME_MS),
      standingResume([unseen], absent, "local", "w1", "codex", ID, 1_000 + RECENT_RESUME_MS),
      recentResumeEnded(unseen, absent, 1_000 + RECENT_RESUME_MS + 1),
      standingResume([unseen], absent, "local", "w1", "codex", ID, 1_000 + RECENT_RESUME_MS + 1),
      recentResumeEnded(unseen, undefined, 1_000 + RECENT_RESUME_MS + 1),
      recentResumeEnded(unseen, absent, 2_000),
      recentResumeEnded(record, undefined, 2_000),
      standingResume([unseen], absent, "local", "w1", "codex", ID, 2_000),
      recentlyResumedPane([unseen], absent, "local", "w1", "codex", ID, 2_000),
    ]).toEqual([false, unseen, true, undefined, false, false, false, unseen, undefined]);
  });
});
