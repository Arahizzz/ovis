import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MachineManager } from "./machines.ts";
import type { Machine } from "../shared/machines.ts";
import type { HerdrMachineProfile } from "./herdr-profiles.ts";
import type { CompletionTracker } from "./completion.ts";
import type { PushService } from "./push.ts";
import { HerdrProfileState } from "./herdr-profile-state.ts";
import { tempTracker } from "./server-test-helpers.ts";
import { SshConnection } from "./ssh.ts";

const profile: HerdrMachineProfile = { id: "source-a", label: "Build machine", enabled: true, target: { destination: "BuildBox", port: 2222, session: "agents" } };
const retarget = (destination = "replacement", extra: Partial<NonNullable<HerdrMachineProfile["target"]>> = {}) => [{ ...profile, target: { destination, ...extra } }];
type Runtime = { machine: Machine; generation: number; terminals: Set<() => void> };
type Internals = { profileState: HerdrProfileState; mayManageBridge(r: Runtime): boolean; reconnect(r: Runtime): Promise<void>; machines: Map<string, Runtime>; persist(): void; observe(r: unknown): Promise<void>; prepare(r: unknown): Promise<void> };

const dirs = tempTracker("herdr-profile-sync-");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); dirs.cleanup(); });

function openManager(dir: string) {
  const manager = new MachineManager(dir, {} as PushService, {} as CompletionTracker, async () => { throw new Error("isolated local offline"); });
  const internals = manager as unknown as Internals;
  const reconnect = spyOn(internals, "reconnect").mockImplementation(async () => {});
  cleanups.push(() => { manager.stop(); reconnect.mockRestore(); });
  return { manager, internals, reconnect, dir, first: () => manager.list()[1]!, keyPath: (id: string) => join(dir, "ssh", id) };
}
const fixture = () => openManager(dirs.make());
const savedJson = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));

function stubChallenge(onChallenge?: () => void) {
  const spy = spyOn(SshConnection.prototype, "start").mockImplementation(async function (challenge) {
    if (!challenge) throw new Error("Expected an interactive setup");
    const answer = challenge("Fixture passphrase", false);
    onChallenge?.();
    await answer;
  });
  cleanups.push(() => spy.mockRestore());
}

const probeRemoteScript = async (script: string) => {
  if (script.includes("uname")) return "Linux\nx86_64\n/home/fixture\n/home/fixture/.config\n/usr/bin/herdr\nbundle-ready\n";
  if (script.startsWith("socket=")) return "/home/fixture/.config/herdr/sessions/agents/herdr.sock";
  if (script.includes("--version")) return "herdr 0.9.3";
  throw new Error("Unexpected remote mutation: " + script);
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check()) { if (Date.now() > deadline) throw new Error("condition timed out"); await Bun.sleep(5); }
}

describe("automatic herdr machine inheritance", () => {
  it("discovers profiles, keeps stable identities and named sessions, and waits for consent before connecting", () => {
    const { manager, reconnect, first } = fixture();
    manager.syncHerdrProfiles([profile]);
    const row = first();
    expect(row).toMatchObject({ herdr_profile_id: "source-a", name: "Build machine", target: profile.target, enabled: true });
    expect(reconnect).toHaveBeenCalledTimes(0);
    manager.syncHerdrProfiles([profile]);
    manager.syncHerdrProfiles([{ ...profile, label: "Renamed" }]);
    expect([reconnect.mock.calls.length, first().id, first().name]).toEqual([0, row.id, "Renamed"]);
    manager.syncHerdrProfiles(retarget("BuildBox", { session: "other" }));
    expect(reconnect).toHaveBeenCalledTimes(0);
    const next = fixture(); next.manager.syncHerdrProfiles([profile]);
    expect(next.first().id).toBe(row.id);
  });

  it("follows disable, enable and removal, releasing browser attachments", () => {
    const { manager, internals, reconnect, first } = fixture();
    internals.profileState.allowConnection(profile.id, profile.target!);
    manager.syncHerdrProfiles([profile]);
    let closed = 0;
    const runtime = internals.machines.get(first().id)!;
    runtime.terminals.add(() => closed++);
    manager.syncHerdrProfiles([{ ...profile, enabled: false }]);
    expect([closed, reconnect.mock.calls.length]).toEqual([1, 1]);
    expect(runtime.machine).toMatchObject({ enabled: false, state: "disconnected", action_required: null });
    manager.syncHerdrProfiles([profile]);
    expect(reconnect).toHaveBeenCalledTimes(2);
    const generation = runtime.generation;
    manager.syncHerdrProfiles([]);
    expect([manager.list().map((m) => m.id), runtime.generation > generation, runtime.machine.enabled]).toEqual([["local"], true, false]);
  });

  it("never connects unsupported or disabled profiles; clears the old snapshot when a target changes", () => {
    const { manager, reconnect, first } = fixture();
    manager.syncHerdrProfiles([{ ...profile, enabled: false }, { ...profile, id: "invalid", target: null }]);
    expect([manager.list().length, reconnect.mock.calls.length]).toEqual([3, 0]);
    expect(manager.list()[2]?.error).toContain("unsupported");
    manager.syncHerdrProfiles([profile]);
    first().snapshot = { panes: [] } as any;
    manager.syncHerdrProfiles(retarget("new-host", { session: "other" }));
    expect(first().snapshot).toBeNull();
  });

  it("keeps manual registrations and suppresses exact duplicates, but distinguishes sessions", () => {
    const { manager, internals, first } = fixture();
    internals.machines.set("manual", { machine: { id: "manual", name: "Manual", kind: "ssh", target: profile.target!, enabled: false, state: "disconnected", error: null, snapshot: null }, generation: 0, terminals: new Set() });
    manager.syncHerdrProfiles([profile, { ...profile, id: "other-session", target: { ...profile.target!, session: "different" } }]);
    expect(manager.list()).toHaveLength(3);
    expect(first()).toMatchObject({ id: "manual", name: "Manual", enabled: false });
    manager.syncHerdrProfiles([]);
    expect(manager.list().map((m) => m.id)).toEqual(["local", "manual"]);
  });

  it("derives rows rather than persisting a second catalog and refuses conflicting web mutations", () => {
    const { manager, internals, dir, first } = fixture();
    manager.syncHerdrProfiles([profile]);
    const id = first().id;
    internals.persist();
    expect(savedJson(dir, "machines.json")).toEqual([]);
    expect(() => manager.patch(id, { name: "Other" })).toThrow("in herdr");
    expect(() => manager.patch(id, { enabled: false })).toThrow("in herdr");
    expect(() => manager.remove(id)).toThrow("in herdr");
    expect(() => manager.setup({ machine_id: id, destination: "changed" })).toThrow("managed by herdr");
    manager.syncHerdrProfiles([{ ...profile, enabled: false }]);
    expect(() => manager.setup({ machine_id: id, ...profile.target! })).toThrow("managed by herdr");
  });

  it("polls serially, preserves the last good roster on failure and ignores a late read after stop", async () => {
    const { manager, first } = fixture();
    const log = spyOn(console, "error").mockImplementation(() => {}); cleanups.push(() => log.mockRestore());
    let calls = 0, active = 0, maxActive = 0, release!: (rows: HerdrMachineProfile[]) => void;
    manager.watchHerdrProfiles(async () => {
      calls++; active++; maxActive = Math.max(maxActive, active);
      try {
        if (calls === 1) return [profile];
        if (calls === 2) throw new Error("broken catalog");
        return await new Promise<HerdrMachineProfile[]>((resolve) => { release = resolve; });
      } finally { active--; }
    }, 5);
    await until(() => calls === 3);
    expect([first().herdr_profile_id, maxActive]).toEqual([profile.id, 1]);
    manager.stop(); release([{ ...profile, label: "late" }]);
    await until(() => active === 0);
    expect([first().name, calls]).toEqual(["Build machine", 3]);
  });

  it("connects a saved machine whose catalog label is longer than a PC name may be, and keeps that label", () => {
    const { manager, first } = fixture(), label = "L".repeat(101);
    manager.syncHerdrProfiles([{ ...profile, label }]);
    expect(first().name).toBe(label);
    const job = manager.setup({ ...profile.target!, machine_id: first().id, name: label });
    expect([job.phase, first().name]).toEqual(["connecting", label]);
    manager.action(job.id, { action: "cancel" });
  });

  it("cancels a real pending authentication job when its source changes, disables or disappears", async () => {
    stubChallenge();
    for (const next of [[], [{ ...profile, enabled: false }], retarget("new-host", { session: "other" })]) {
      const { manager, first } = fixture();
      manager.syncHerdrProfiles([profile]);
      const job = manager.setup({ ...profile.target!, machine_id: first().id });
      await until(() => manager.job(job.id)?.phase === "authentication");
      manager.syncHerdrProfiles(next);
      expect([manager.job(job.id)?.phase, manager.job(job.id)?.challenge]).toEqual(["cancelled", null]);
      expect(() => manager.action(job.id, { action: "approve" })).toThrow("already changed");
      await Bun.sleep(0);
      if (!next.length) expect(manager.list().map((m) => m.id)).toEqual(["local"]);
      else expect(first().target).toEqual(next[0]!.target!);
    }
  });

  it("retains web approval and snapshots across a manager restart, but revokes them and keys on retarget/removal", () => {
    const { manager, internals, dir, first, keyPath } = fixture();
    manager.syncHerdrProfiles([profile]);
    const machine = first();
    expect(internals.mayManageBridge(internals.machines.get(machine.id)!)).toBe(false);
    internals.profileState.approve(profile.id, profile.target!);
    machine.snapshot = { panes: [{ pane_id: "cached" }] } as any;
    internals.persist(); manager.stop();
    const r = openManager(dir);
    r.manager.syncHerdrProfiles([profile]);
    expect([r.first().snapshot?.panes[0]?.pane_id, r.internals.mayManageBridge(r.internals.machines.get(machine.id)!)]).toEqual(["cached", true]);
    const key = keyPath(machine.id);
    mkdirSync(join(dir, "ssh"), { recursive: true }); writeFileSync(key, "fixture key");
    r.manager.syncHerdrProfiles(retarget());
    expect([r.internals.mayManageBridge(r.internals.machines.get(machine.id)!), r.first().snapshot, existsSync(key)]).toEqual([false, null, false]);
    writeFileSync(key, "fixture key"); writeFileSync(key + ".pub", "fixture public key");
    r.manager.syncHerdrProfiles([]);
    expect([existsSync(key), existsSync(key + ".pub"), savedJson(dir, "herdr-profile-state.json")]).toEqual([false, false, []]);
  });

  it.each(["retarget", "remove"] as const)("retries failed key cleanup on %s, including after restart, before reconnecting", async (change) => {
    stubChallenge();
    const { manager, internals, reconnect, dir, first, keyPath } = fixture();
    manager.syncHerdrProfiles([profile]);
    const id = first().id, runtime = internals.machines.get(id)!;
    internals.profileState.approve(profile.id, profile.target!); internals.persist();
    const job = manager.setup({ ...profile.target!, machine_id: id });
    await until(() => job.phase === "authentication");
    let closed = 0; runtime.terminals.add(() => closed++);
    const key = keyPath(id);
    mkdirSync(join(dir, "ssh"), { recursive: true }); writeFileSync(key, "fixture key"); mkdirSync(key + ".pub");
    const next = change === "retarget" ? retarget() : [];
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => manager.syncHerdrProfiles(next)).toThrow();
      expect([manager.list().map((m) => m.id), job.phase, runtime.machine.enabled, existsSync(key), existsSync(key + ".pub"), reconnect.mock.calls.length]).toEqual([["local"], "cancelled", false, false, true, 0]);
    }
    expect(closed).toBe(1);
    manager.stop();
    const r = openManager(dir);
    expect(() => r.manager.syncHerdrProfiles(next)).toThrow();
    expect(r.reconnect).not.toHaveBeenCalled();
    rmSync(key + ".pub", { recursive: true }); writeFileSync(key + ".pub", "fixture public key");
    r.manager.syncHerdrProfiles(next);
    expect([existsSync(key + ".pub"), r.internals.profileState.approved(profile.id, profile.target!), r.reconnect.mock.calls.length]).toEqual([false, false, 0]);
    if (change === "retarget") {
      expect(r.first()).toMatchObject({ target: next[0]!.target, snapshot: null });
      expect(r.internals.mayManageBridge(r.internals.machines.get(id)!)).toBe(false);
    } else expect(savedJson(dir, "herdr-profile-state.json")).toEqual([]);
  });

  it("a successful explicit connection persists consent without granting installation permission", async () => {
    const { manager, internals, dir, reconnect, first } = fixture();
    const start = spyOn(SshConnection.prototype, "start").mockResolvedValue();
    const prepare = spyOn(internals, "prepare").mockResolvedValue();
    const observe = spyOn(internals, "observe").mockResolvedValue();
    cleanups.push(() => { start.mockRestore(); prepare.mockRestore(); observe.mockRestore(); });
    manager.syncHerdrProfiles([profile]);
    expect([start.mock.calls.length, first().action_required]).toEqual([0, "connect"]);
    const job = manager.setup({ ...profile.target!, machine_id: first().id });
    await until(() => job.phase === "connected");
    const saved = new HerdrProfileState(dir);
    expect([start.mock.calls.length, saved.connectionApproved(profile.id, profile.target!), saved.approved(profile.id, profile.target!)]).toEqual([1, true, false]);
    manager.stop();
    const r = openManager(dir);
    r.manager.syncHerdrProfiles([profile]);
    expect(r.reconnect).toHaveBeenCalledTimes(1);
    r.manager.syncHerdrProfiles([{ ...profile, target: { ...profile.target!, port: 2223 } }]);
    expect([r.reconnect.mock.calls.length, r.first().action_required, reconnect.mock.calls.length]).toEqual([1, "connect", 0]);
  });

  it.each(["disable", "retarget", "remove"] as const)("a failed cleanup for A does not block %s of B, even across restart", (change) => {
    const { manager, internals, dir, keyPath } = fixture();
    const other = { ...profile, id: "source-b", target: { destination: "other" } };
    manager.syncHerdrProfiles([profile, other]);
    for (const p of [profile, other]) internals.profileState.approve(p.id, p.target!);
    internals.persist();
    const [a, b] = manager.list().slice(1);
    let closed = 0; internals.machines.get(b!.id)!.terminals.add(() => closed++);
    mkdirSync(keyPath(a!.id), { recursive: true });
    if (change === "remove") mkdirSync(keyPath(b!.id), { recursive: true });
    const next = [...retarget("replacement-a"), ...(change === "remove" ? [] : [{ ...other, ...(change === "disable" ? { enabled: false } : { target: { destination: "replacement-b" } }) }])];
    expect(() => manager.syncHerdrProfiles(next)).toThrow("cleanup will retry");
    const saved = new HerdrProfileState(dir);
    expect([closed, manager.endpoint(b!.id), saved.approved(profile.id, profile.target!), saved.connectionApproved(profile.id, profile.target!)]).toEqual([1, undefined, false, false]);
    if (change !== "disable") expect(saved.approved(other.id, other.target)).toBe(false);
    manager.stop();
    expect(new HerdrProfileState(dir).approved(profile.id, profile.target!)).toBe(false);
  });

  it.each(["retarget", "remove"] as const)("does not publish a key generated after %s", async (change) => {
    const { manager, internals, dir, first, keyPath } = fixture();
    const start = spyOn(SshConnection.prototype, "start").mockImplementation(async function (this: SshConnection) { this.usedSecret = true; });
    const run = spyOn(SshConnection.prototype, "run").mockImplementation(probeRemoteScript);
    let finish!: (code: number) => void, output: string | undefined;
    const spawn = spyOn(Bun, "spawn").mockImplementation(((args: string[]) => {
      expect(args[0]).toBe("ssh-keygen"); output = args.at(-1)!;
      return { exited: new Promise<number>((resolve) => { finish = resolve; }) };
    }) as typeof Bun.spawn);
    cleanups.push(() => { start.mockRestore(); run.mockRestore(); spawn.mockRestore(); });
    manager.syncHerdrProfiles([profile]);
    const id = first().id, job = manager.setup({ ...profile.target!, machine_id: id });
    await until(() => job.phase === "approval");
    manager.action(job.id, { action: "approve" });
    await until(() => !!output);
    manager.syncHerdrProfiles(change === "remove" ? [] : retarget());
    writeFileSync(output!, "late private key"); writeFileSync(output! + ".pub", "late public key");
    finish(0);
    await until(() => !existsSync(output!));
    expect([existsSync(keyPath(id)), existsSync(keyPath(id) + ".pub"), readdirSync(join(dir, "ssh")).filter((n) => n.startsWith("keygen-")), job.phase, internals.profileState.approved(profile.id, profile.target!)])
      .toEqual([false, false, [], "cancelled", false]);
  });

  it("rejects key overrides and keeps an unchanged profile's interactive setup alive across polls", async () => {
    stubChallenge();
    const { manager, first } = fixture(); manager.syncHerdrProfiles([profile]);
    const machine_id = first().id;
    expect(() => manager.setup({ ...profile.target!, machine_id, identity_file: "/tmp/other-key" })).toThrow("managed by herdr");
    const job = manager.setup({ machine_id, session: "agents", destination: "BuildBox", port: 2222 });
    await until(() => job.phase === "authentication");
    manager.syncHerdrProfiles([profile]); manager.syncHerdrProfiles([{ ...profile, label: "Renamed" }]);
    expect(job.phase).toBe("authentication");
    manager.action(job.id, { action: "cancel" });
  });

  it.each(["catalog sync", "update offer", "bridge update"] as const)("keeps approval during an in-flight setup for %s", async (check) => {
    const authentication = Promise.withResolvers<void>();
    stubChallenge(() => authentication.resolve());
    const { manager, internals, first } = fixture();
    internals.profileState.allowConnection(profile.id, profile.target!);
    internals.profileState.approve(profile.id, profile.target!);
    manager.syncHerdrProfiles([profile]);
    const machine = first(), job = manager.setup({ ...profile.target!, machine_id: machine.id });
    try {
      await authentication.promise;
      if (check === "catalog sync") { manager.syncHerdrProfiles([profile]); expect(first().action_required).not.toBe("connect"); }
      else if (check === "update offer") { Object.assign(machine, { state: "error", action_required: "update_bridge", remote_ovis: null }); expect(first().ovis_update).toMatchObject({ how: "bridge", updatable: true, reason: null }); }
      else expect(() => manager.updateBridge(machine.id)).toThrow("A connection job for this PC is already running");
    } finally { manager.action(job.id, { action: "cancel" }); }
  });

  it("keeps polling other machines promptly when one key cleanup keeps failing", async () => {
    const { manager, internals, keyPath } = fixture();
    const other = { ...profile, id: "source-b", target: { destination: "other" } };
    manager.syncHerdrProfiles([profile, other]);
    const [a, b] = manager.list().slice(1);
    let closed = false, reads = 0;
    internals.machines.get(b!.id)!.terminals.add(() => { closed = true; });
    mkdirSync(keyPath(a!.id), { recursive: true });
    const log = spyOn(console, "error").mockImplementation(() => {}), timers = spyOn(globalThis, "setTimeout");
    cleanups.push(() => { log.mockRestore(); timers.mockRestore(); });
    manager.watchHerdrProfiles(async () => { reads++; return [...retarget(), { ...other, enabled: reads < 6 }]; }, 10);
    await until(() => closed);
    manager.stop();
    const delays = timers.mock.calls.filter(([cb]) => typeof cb === "function" && cb.name === "poll").map(([, delay]) => delay);
    expect(reads).toBeGreaterThanOrEqual(6); expect(delays.length).toBeGreaterThanOrEqual(6);
    expect([new Set(delays), log.mock.calls.length]).toEqual([new Set([10]), 1]);
  });

  it("requires Connect before a direct bridge update and preserves failed connection details across polls", () => {
    const { manager, internals, first } = fixture();
    manager.syncHerdrProfiles([profile]);
    expect(() => manager.updateBridge(first().id)).toThrow("Connect this machine first");
    const err = { state: "error", action_required: "bridge_conflict", error: "Another bridge owns this session" };
    Object.assign(internals.machines.get(first().id)!.machine, err);
    manager.syncHerdrProfiles([profile]);
    expect(first()).toMatchObject(err);
  });

  it("sends a connected PC's bridge update without bridge approval to its dialog instead of updating it", () => {
    const { manager, internals, first } = fixture();
    internals.profileState.allowConnection(profile.id, profile.target!);
    manager.syncHerdrProfiles([profile]);
    let refused: unknown;
    try { manager.updateBridge(first().id); } catch (error) { refused = error; }
    expect([refused, internals.profileState.approved(profile.id, profile.target!)]).toMatchObject([{ action: "update_bridge" }, false]);
  });

  it("backs off repeated discovery errors and logs again only after recovery", async () => {
    const { manager, first } = fixture();
    const log = spyOn(console, "error").mockImplementation(() => {}); cleanups.push(() => log.mockRestore());
    const times: number[] = [];
    manager.watchHerdrProfiles(async () => { times.push(Date.now()); if (times.length !== 4) throw new Error("unavailable"); return [profile]; }, 10);
    await until(() => times.length >= 5);
    manager.stop();
    expect([log.mock.calls.length, first().herdr_profile_id]).toEqual([2, profile.id]);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(30);
    expect(times[3]! - times[2]!).toBeGreaterThanOrEqual(60);
  });

  it("a discovered PC with a preinstalled runtime still requires approval before starting a missing bridge", async () => {
    const { internals } = fixture();
    await expect(internals.prepare({ machine: { herdr_profile_id: profile.id, target: profile.target }, ssh: { run: probeRemoteScript } as unknown as SshConnection, generation: 0 })).rejects.toMatchObject({ action: "setup" });
  });
});
