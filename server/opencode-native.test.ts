import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HerdrPane } from "../shared/protocol.ts";
import type { CommandSend } from "./outcome.ts";
import * as herdr from "./herdr/client.ts";
import * as omo from "./omo.ts";
import { omoSessionFolder } from "./omo.ts";
import * as processStart from "./process-start.ts";
import { paneProcessRoots } from "./conversation.ts";
import { closeOpenCodeNative, openCodeNativeState, openCodePanePid, openCodePaneService, openCodeSkillsToType, openCodeVerificationCheckpoint, releaseOpenCodePane, skillsNotAttached, startOpenCodeWatch, trackVerifiedOpenCodePanes } from "./opencode-native.ts";
import { commandOutcome } from "./outcome.ts";
import * as service from "./opencode-service.ts";
import * as commands from "./commands.ts";
import { CATALOG_SOURCE_BUDGET_MS } from "./catalog-sources.ts";
import { forgetOpenCodeService, openCodeServiceOptions } from "./opencode-service.ts";
import { withEnv } from "./server-test-helpers.ts";

const root = mkdtempSync(join(tmpdir(), "opencode-native-test-"));
const held = new Set<() => void>();
const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>((r) => held.add(() => r(new Response(null, { status: 503 })))) });
const failing = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 503 }) });
afterAll(() => {
  closeOpenCodeNative();
  for (const release of held) release();
  slow.stop(true); failing.stop(true);
  delete openCodeServiceOptions.stateDir; forgetOpenCodeService();
  rmSync(root, { recursive: true, force: true });
});

const CLOSED = { stream: false, panes: [] };
const opencodePane = (paneId: string, session: string) => ({ pane_id: paneId, agent: "opencode", agent_session: { agent: "opencode", source: "herdr:opencode", kind: "id", value: session } }) as unknown as HerdrPane;
const verify = (paneId: string, session = `ses_${paneId.replace("p_", "")}`) => openCodePaneService(opencodePane(paneId, session));
const pane = opencodePane("p_native", "ses_native01");
const sent: CommandSend = { id: "send-native", text: "@effect apply it", at: Date.now(), agent: "opencode", identity: "[]", screen: "", form: null, invocations: [{ name: "effect", argument: "apply it", form: null }] };
const within = <T>(promise: Promise<T>, what: string, ms = 3_000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen`)), ms); })]).finally(() => clearTimeout(timer));
};

function gatedService(dir: string) {
  const lookups: (() => void)[] = [], lookupSeen = Promise.withResolvers<void>(), streamOpened = Promise.withResolvers<void>(), streamClosed = Promise.withResolvers<void>();
  let holdLookups = false, heldSeen = Promise.withResolvers<void>();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/info") return Response.json({ version: "2.0.32", pid: process.pid, urls: [], paths: { tmp: dir } });
    if (url.pathname.startsWith("/api/session/")) {
      const answer = () => Response.json({ data: { id: decodeURIComponent(url.pathname.split("/").at(-1)!) } });
      lookupSeen.resolve(); if (holdLookups) heldSeen.resolve();
      return holdLookups ? new Promise<Response>((r) => lookups.push(() => r(answer()))) : answer();
    }
    if (url.pathname === "/api/event") return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"server.connected","data":{}}\n\n')); streamOpened.resolve(); }, cancel() { streamClosed.resolve(); } }), { headers: { "content-type": "text/event-stream" } });
    return new Response(null, { status: 404 });
  } });
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "service.json"), JSON.stringify({ url: server.url.origin, pid: process.pid, password: "x", version: "2.0.32" }));
  return { server, lookupSeen: lookupSeen.promise, streamOpened: streamOpened.promise, streamClosed: streamClosed.promise, hold() { holdLookups = true; heldSeen = Promise.withResolvers<void>(); }, release() { holdLookups = false; for (const a of lookups.splice(0)) a(); }, heldLookup: () => heldSeen.promise };
}

async function withGated<T>(name: string, fn: (fake: ReturnType<typeof gatedService>) => Promise<T>): Promise<T> {
  const dir = join(root, name), fake = gatedService(dir);
  openCodeServiceOptions.stateDir = dir; forgetOpenCodeService(); closeOpenCodeNative();
  try { return await fn(fake); } finally { closeOpenCodeNative(); fake.release(); fake.server.stop(true); }
}

describe("a skill OpenCode did not attach", () => {
  it("reaches the outcome by id, with the note, as terminal-required", () => {
    const result = commandOutcome("p_native", skillsNotAttached(sent, ["effect"]), { now: sent.at + 100 });
    expect(result).toMatchObject({ state: "terminal-required", unattached_skills: ["effect"] });
    expect([result.note?.includes("@effect"), commandOutcome("p_native", sent, { now: sent.at + 100 }).unattached_skills]).toEqual([true, undefined]);
  });
});

describe("cold skill lookup budget", () => {
  async function withBudgetSpies<T>(elapsed: number, fn: (ctx: { clock: () => number; scan: ReturnType<typeof spyOn>; session: ReturnType<typeof spyOn> }) => Promise<T>) {
    let clock = 1_000;
    const spies = [
      spyOn(Date, "now").mockImplementation(() => clock),
      spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [] } } as never),
      spyOn(service, "openCodeService").mockImplementation(async () => { clock += elapsed; return { version: "2.0.32", config: { baseUrl: failing.url.origin, port: failing.port!, pid: process.pid, password: "fixture" } }; }),
    ];
    const session = spyOn(service, "openCodeHasSession").mockResolvedValue(false), scan = spyOn(commands, "paneCommands");
    try { return await fn({ clock: () => clock, scan, session }); } finally { for (const s of [...spies, session, scan]) s.mockRestore(); }
  }

  it.each(["absent", "present"])("records only known skills when the service times out and a remembered catalog is %s", async (availability) => {
    const remembered = availability === "present", target = { ...pane, pane_id: `p_review_catalog_${remembered}`, cwd: root } as HerdrPane;
    if (remembered) commands.rememberPaneCommands(target, "opencode", [{ name: "effect", description: "", source: "skill", trigger: "@" }]);
    await withBudgetSpies(CATALOG_SOURCE_BUDGET_MS, async ({ scan }) => {
      const result = await openCodeSkillsToType(target, undefined, "@effect @a.ts @alice,");
      expect([result.skills, scan.mock.calls.length, result.sent?.unattached]).toEqual([[], 0, remembered ? ["effect"] : undefined]);
      if (!remembered) expect(result.sent).toBeUndefined();
    });
  });

  it.each([0, CATALOG_SOURCE_BUDGET_MS])("never starts a synchronous scan after a service lookup taking %d ms", async (elapsed) => {
    await withBudgetSpies(elapsed, async ({ clock, scan, session }) => {
      const result = await openCodeSkillsToType({ ...pane, pane_id: `p_cold_${elapsed}`, cwd: root } as HerdrPane, undefined, "@effect");
      expect([scan.mock.calls.length, result.skills]).toEqual([0, []]);
      if (elapsed === CATALOG_SOURCE_BUDGET_MS) expect([result.sent, clock(), session.mock.calls.length]).toEqual([undefined, 1_000 + CATALOG_SOURCE_BUDGET_MS, 0]);
    });
  });
});

describe("recording a send never waits on OpenCode's service", () => {
  it.each([["slow", () => slow.url.origin], ["erroring", () => failing.url.origin], ["absent", () => null]] as [string, () => string | null][])(
    "registers synchronously with a %s service",
    (name, origin) => {
      const dir = join(root, name), url = origin();
      openCodeServiceOptions.stateDir = dir; forgetOpenCodeService(); closeOpenCodeNative();
      if (url) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "service.json"), JSON.stringify({ url, pid: process.pid, password: "x", version: "2.0.32" })); }
      const lookups = [spyOn(service, "openCodeService"), spyOn(service, "readOpenCodeService"), spyOn(service, "openCodeHasSession")];
      try {
        const watch = startOpenCodeWatch(pane, sent);
        expect(watch === null || typeof (watch as { then?: unknown }).then === "undefined").toBe(true);
        expect(watch).not.toBeNull();
        expect(lookups.map((l) => l.mock.calls.length)).toEqual([0, 0, 0]);
        watch!.cancel();
      } finally { for (const l of lookups) l.mockRestore(); }
    },
  );

  it("follows nothing for a pane that is not OpenCode, or a send that needs the terminal", () => {
    expect([startOpenCodeWatch({ ...pane, agent: "claude", agent_session: null } as unknown as HerdrPane, sent), startOpenCodeWatch(pane, { ...sent, form: { match: "bare", interaction: "terminal" } }), startOpenCodeWatch(pane, undefined)]).toEqual([null, null, null]);
  });

  it("does not treat an OmO pane herdr labels opencode as OpenCode", async () => {
    const omoPane = opencodePane("p_native", "ses_omo001"), home = join(root, "omo-home"), startedAt = 1_700_000_000_000;
    const holders = join(home, ".omo", "agent", "sessions", omoSessionFolder(root), "session-holders", "sess_omo001");
    mkdirSync(holders, { recursive: true });
    writeFileSync(join(holders, `${process.pid}.json`), JSON.stringify({ pid: process.pid, processStartedAtMs: startedAt, cwd: root }));
    const spies = [spyOn(processStart, "processStartedAt").mockReturnValue(startedAt), spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [{ pid: process.pid, argv: ["omo"], cwd: root }] } } as never), spyOn(omo, "processEnviron").mockReturnValue(null)];
    const lookup = spyOn(service, "openCodeService").mockResolvedValue(null);
    try {
      await withEnv({ HOME: home }, async () => {
        const send = { ...sent, store: null };
        expect([(await paneProcessRoots(omoPane.pane_id, "opencode")).omo?.held, await openCodePaneService(omoPane), await openCodeSkillsToType(omoPane, send, "@skill"), lookup.mock.calls.length]).toEqual([true, null, { sent: send, skills: [] }, 0]);
      });
    } finally { for (const s of [...spies, lookup]) s.mockRestore(); }
  });

  it("does not probe process roots for a non-OpenCode skill send", async () => {
    const claudePane = { ...pane, agent: "claude", agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "ses_claude001" } } as unknown as HerdrPane;
    const send = { ...sent, agent: "claude", store: null }, rpc = spyOn(herdr, "herdrRpc"), lookup = spyOn(service, "openCodeService");
    try { expect([await openCodeSkillsToType(claudePane, send, "@file"), rpc.mock.calls.length, lookup.mock.calls.length]).toEqual([{ sent: send, skills: [] }, 0, 0]); }
    finally { rpc.mockRestore(); lookup.mockRestore(); }
  });
});

describe("the shared event stream follows the verified panes", () => {
  it("stays open while a verified pane remains, and closes when the last one is released", () => withGated("lifecycle", async (fake) => {
    expect(await verify("p_a")).not.toBeNull(); expect(await verify("p_b")).not.toBeNull();
    await within(fake.streamOpened, "the stream opening");
    releaseOpenCodePane("p_a"); expect(openCodeNativeState()).toEqual({ stream: true, panes: ["p_b"] });
    releaseOpenCodePane("p_b"); expect(openCodeNativeState()).toEqual(CLOSED);
    await within(fake.streamClosed, "the stream closing at the service");
  }));
});

describe("a verification still in flight is cancelled by a reset or by its pane's end", () => {
  it("stays cancelled however many other panes are released while it is held", () => withGated("inflight-evicted", async (fake) => {
    fake.hold(); const verifying = verify("p_held");
    await within(fake.lookupSeen, "the session lookup");
    releaseOpenCodePane("p_held"); for (let i = 0; i < 2_000; i++) releaseOpenCodePane(`p_other_${i}`);
    fake.release();
    expect([await verifying, openCodeNativeState()]).toEqual([null, CLOSED]);
  }));

  it("keeps a pane released while its process roots are still being read unverified, with no stream", () => withGated("inflight-roots", async () => {
    const rootsAsked = Promise.withResolvers<void>(), roots = Promise.withResolvers<unknown>();
    const rpc = spyOn(herdr, "herdrRpc").mockImplementation((() => { rootsAsked.resolve(); return roots.promise; }) as never);
    try {
      const verifying = verify("p_roots");
      await within(rootsAsked.promise, "the process roots lookup");
      releaseOpenCodePane("p_roots"); roots.resolve({ process_info: { foreground_processes: [] } });
      expect([await verifying, openCodeNativeState()]).toEqual([null, CLOSED]);
    } finally { rpc.mockRestore(); }
  }));

  it.each(["reset", "pane end"] as const)("opens no stream and caches nothing after a %s", (cancel) => withGated(`inflight-${cancel}`, async (fake) => {
    fake.hold(); const verifying = verify("p_c");
    await within(fake.lookupSeen, "the session lookup");
    if (cancel === "reset") closeOpenCodeNative(); else releaseOpenCodePane("p_c");
    fake.release();
    expect([await verifying, openCodeNativeState()]).toEqual([null, CLOSED]);
  }));
});

describe("a re-verification begun after a snapshot was read", () => {
  it("is newer evidence: that older snapshot's release keeps it, the pane and the stream", () => withGated("reverify-newer", async (fake) => {
    expect(await verify("p_re")).not.toBeNull();
    await within(fake.streamOpened, "the stream opening");
    const checkpoint = openCodeVerificationCheckpoint();
    fake.hold(); const reverifying = verify("p_re");
    await within(fake.heldLookup(), "the re-verification's session lookup");
    releaseOpenCodePane("p_re", checkpoint); fake.release();
    expect(await reverifying).not.toBeNull();
    expect(openCodeNativeState()).toEqual({ stream: true, panes: ["p_re"] });
  }));
});

describe("collectors track the verified panes", () => {
  it("hands a new collector every pane verified before it, and each pane once while it stays verified", () => withGated("trackers", async () => {
    const first: string[] = [], second: string[] = [], untrackFirst = trackVerifiedOpenCodePanes((id) => first.push(id), () => {});
    let untrackSecond = (): void => {};
    try {
      expect(await verify("p_t1")).not.toBeNull(); expect(await verify("p_t1")).not.toBeNull();
      expect(first).toEqual(["p_t1"]);
      untrackFirst(); untrackSecond = trackVerifiedOpenCodePanes((id) => second.push(id), () => {});
      expect(second).toEqual(["p_t1"]);
      expect(await verify("p_t2")).not.toBeNull();
      expect([first, second]).toEqual([["p_t1"], ["p_t1", "p_t2"]]);
      releaseOpenCodePane("p_t1"); expect(await verify("p_t1")).not.toBeNull();
      expect(second).toEqual(["p_t1", "p_t2", "p_t1"]);
    } finally { untrackFirst(); untrackSecond(); }
  }));
});

describe("the pid a verified pane keeps", () => {
  const foreground = (pid: unknown) => ({ process_info: { foreground_processes: pid === undefined ? [] : [{ pid, argv: ["opencode"], cwd: "/" }] } });
  const verifiedWith = async (paneId: string, answers: unknown[]) => {
    const rpc = spyOn(herdr, "herdrRpc").mockImplementation((async () => answers.shift()) as never);
    try { expect(await verify(paneId)).not.toBeNull(); } finally { rpc.mockRestore(); }
  };

  it("is unknown, not -1, when herdr names the process without a pid", () => withGated("pid-unreported", async () => {
    await verifiedWith("p_np", [foreground("4242")]);
    expect(openCodePanePid("p_np")).toBeNull();
  }));

  it("is unknown once a re-verification reads no process", () => withGated("pid-cleared", async () => {
    await verifiedWith("p_cl", [foreground(process.pid)]); await verifiedWith("p_cl", [foreground(undefined)]);
    expect(openCodePanePid("p_cl")).toBeNull();
  }));

  it.each([
    ["stays unknown when a newer verification read no process and an older one ends after it", "pid-empty-newer", "p_en", process.pid, undefined, null],
    ["is the newer verification's when an older one ends after it", "pid-order", "p_or", 4242, 5151, 5151],
  ] as const)("%s", (_label, name, paneId, olderPid, newerPid, expected) => withGated(name, async () => {
    const olderAsked = Promise.withResolvers<void>(), olderRoots = Promise.withResolvers<unknown>();
    let calls = 0;
    const rpc = spyOn(herdr, "herdrRpc").mockImplementation((async () => (++calls === 1 ? (olderAsked.resolve(), olderRoots.promise) : foreground(newerPid))) as never);
    try {
      const older = verify(paneId);
      await within(olderAsked.promise, "the older verification's process read");
      expect(await verify(paneId)).not.toBeNull();
      olderRoots.resolve(foreground(olderPid));
      expect(await older).not.toBeNull();
      expect(openCodePanePid(paneId)).toBe(expected);
    } finally { rpc.mockRestore(); }
  }));

  it("is the newest verification's when two older ones end after it, in any order", () => withGated("pid-three", async () => {
    const asked = [Promise.withResolvers<void>(), Promise.withResolvers<void>()], roots = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
    let calls = 0;
    const rpc = spyOn(herdr, "herdrRpc").mockImplementation((async () => { const c = calls++; return c < 2 ? (asked[c]!.resolve(), roots[c]!.promise) : foreground(7373); }) as never);
    try {
      const a = verify("p_th"); await within(asked[0]!.promise, "A's process read");
      const b = verify("p_th"); await within(asked[1]!.promise, "B's process read");
      expect(await verify("p_th")).not.toBeNull();
      roots[0]!.resolve(foreground(7171)); expect(await a).not.toBeNull();
      roots[1]!.resolve(foreground(7272)); expect(await b).not.toBeNull();
      expect(openCodePanePid("p_th")).toBe(7373);
    } finally { rpc.mockRestore(); }
  }));
});
