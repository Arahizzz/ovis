import { afterEach, expect, it, spyOn, setSystemTime } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine, PcInstallJob, RemoteOvis, SshTarget } from "../shared/machines.ts";
import type { CompletionTracker } from "./completion.ts";
import { appBuild } from "./app-revision.ts";
import { handleMachineRequest } from "./machine-api.ts";
import { MachineManager } from "./machines.ts";
import { appRelease } from "./pc-install.ts";
import type { PushService } from "./push.ts";
import { tempTracker, withEnv } from "./server-test-helpers.ts";
import { SshConnection } from "./ssh.ts";
import { forgetSshAddresses, literalAddress, resolveWithSsh, samePc, sshAddresses, warmSshAddresses } from "./ssh-address.ts";

const APP_VERSION = appRelease().slice(1);
const SAVED = "00000000-0000-4000-8000-0000000000aa";
const OLDER = { phase: "failed", action_required: "update_bridge", error: "older" } as const;
const REV_B = "b".repeat(40), REV_C = "c".repeat(40), REV_D = "d".repeat(40);
const LAB = { destination: "me@lab.invalid" }, NEW = { destination: "me@new.invalid" }, FRESH = { destination: "me@fresh.invalid" };
type Runtime = { machine: Machine; installFix?: { mode: "replace" | "restart"; pid: number; target: SshTarget }; remoteRevision?: string; ownJob?: { id: string; abort: AbortController; finished?: Promise<void> } };
type Internals = { machines: Map<string, Runtime>; reconnect(runtime: Runtime): Promise<void> };

const dirs = tempTracker("ovis-install-routes-");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); dirs.cleanup(); });

function fixture() {
  const dir = dirs.make();
  writeFileSync(join(dir, "machines.json"), JSON.stringify([{ id: SAVED, name: "Lab", target: LAB, enabled: true }]));
  const reconnect = spyOn(MachineManager.prototype as unknown as Internals, "reconnect").mockImplementation(async () => {});
  const real = { start: SshConnection.prototype.start, close: SshConnection.prototype.close };
  const waiting = new Map<string, { refuse(words: string): void }>();
  const tried = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const reached = (dest: string) => { if (!tried.has(dest)) tried.set(dest, Promise.withResolvers<void>()); return tried.get(dest)!.promise; };
  SshConnection.prototype.start = function (this: SshConnection) {
    return new Promise<void>((_, reject) => {
      waiting.set(this.target.destination, { refuse: (w) => reject(new Error(w)) });
      void reached(this.target.destination); tried.get(this.target.destination)!.resolve();
      (this as unknown as { refuse?: () => void }).refuse = () => reject(new Error("SSH connection closed"));
    });
  };
  SshConnection.prototype.close = function (this: SshConnection) { (this as unknown as { refuse?: () => void }).refuse?.(); };
  const manager = new MachineManager(dir, {} as PushService, {} as CompletionTracker, async () => { throw new Error("isolated local offline"); });
  const resolve = spyOn(sshAddresses, "resolve").mockImplementation(async (t) => literalAddress(t));
  forgetSshAddresses();
  cleanups.push(() => { resolve.mockRestore(); forgetSshAddresses(); manager.stop(); Object.assign(SshConnection.prototype, real); reconnect.mockRestore(); });
  const call = (path: string, method = "POST", body?: unknown, readOnly = false, owner = !readOnly, headers: Record<string, string> = { "x-herdr-update": "1" }) =>
    handleMachineRequest(new Request(`http://localhost:7317/api/machines/${path}`, {
      method, headers: { origin: "http://localhost:7317", "x-herdr-machine": "1", "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), manager, undefined, undefined, readOnly, undefined, undefined, undefined, undefined, owner);
  const ended = async (id: string) => { await (manager as unknown as { installer: { finished(id: string): Promise<void> } }).installer.finished(id); return manager.installJob(id)!; };
  const internals = manager as unknown as Internals;
  const offerInstall = (opts: { mode?: "replace" | "restart"; latest?: string | null; reason?: string; session?: string; revision?: string } = {}) => {
    const runtime = internals.machines.get(SAVED)!;
    const target: SshTarget = { ...LAB, ...(opts.session ? { session: opts.session } : {}) };
    const remote_ovis: RemoteOvis = { version: "0.4.9", latest_version: opts.latest ?? null, updatable: false, reason: opts.reason ?? "too old", address: "lab.invalid:7317", url: null };
    Object.assign(runtime.machine, { target, state: "error", action_required: "setup", remote_ovis });
    runtime.installFix = { mode: opts.mode ?? "replace", pid: 4242, target };
    if (opts.revision !== undefined) runtime.remoteRevision = opts.revision;
    return runtime;
  };
  const withInstall = async (fn: (job: PcInstallJob) => Promise<void> | void) => {
    const job = manager.install(NEW); await reached(NEW.destination);
    try { await fn(job); } finally { manager.cancelInstall(job.id); }
  };
  return { manager, internals, waiting, reached, call, ended, offerInstall, withInstall };
}

function connects(manager: MachineManager) {
  type Job = { id: string; phase: string; error: string | null; step: string; action_required?: string | null; remote_ovis?: { latest_version: string | null } | null };
  const asked: { update: boolean; revision: string | undefined }[] = [], outcomes: (Partial<Job> & { offeredRevision?: string })[] = [];
  const jobs = (manager as unknown as { jobs: Map<string, { finished: Promise<void>; public: Job; offeredRevision?: string }> }).jobs;
  spyOn(manager, "setup").mockImplementation((request, options) => {
    asked.push({ update: request.update_remote === true, revision: options?.expectedRevision });
    const { offeredRevision, ...outcome } = outcomes.shift() ?? {};
    const job: Job = { id: `job-${asked.length}`, phase: "connecting", error: null, step: "", ...outcome };
    jobs.set(job.id, { finished: Promise.resolve(), public: job, ...(offeredRevision ? { offeredRevision } : {}) });
    return job as unknown as ReturnType<MachineManager["setup"]>;
  });
  return { asked, outcomes, connect: (manager as unknown as { installConnect(r: { target: SshTarget; machine_id?: string; update: boolean; revision?: string }): { finished: Promise<string | null> } }).installConnect };
}

function sshConfig(): (targets: SshTarget[]) => Promise<void> {
  const aliases: Record<string, string> = { "new-alias": "new.invalid", "lab-alias": "lab.invalid", "new.home": "new.invalid" };
  spyOn(sshAddresses, "resolve").mockImplementation(async (t) => {
    const at = t.destination.lastIndexOf("@"), host = t.destination.slice(at + 1);
    return `${at >= 0 ? t.destination.slice(0, at) : "me"}@${aliases[host] ?? host}:${t.port ?? 22}`;
  });
  forgetSshAddresses();
  return (targets: SshTarget[]) => warmSshAddresses(targets);
}

function stubBuild(rev: string, version?: string): void {
  const b = spyOn(appBuild, "revision").mockReturnValue(rev), v = version !== undefined ? spyOn(appBuild, "version").mockReturnValue(version) : null;
  cleanups.push(() => { b.mockRestore(); v?.mockRestore(); });
}

it("starts an install on a PC not added here, tells its job, refuses a watching device and an address already added", async () => {
  const { manager, waiting, reached, call, ended } = fixture();
  expect((await call("install", "POST", NEW, true)).status).toBe(403);
  for (const r of [await call("install", "POST", NEW, false, false), await call("install", "POST", NEW, false, true, {}), await call("install/any-job", "GET", undefined, false, false)]) {
    expect([r.status, ((await r.json()) as { error: { code: string } }).error.code]).toEqual([403, "forbidden"]);
  }
  const added = await call("install", "POST", LAB);
  expect([added.status, ((await added.json()) as { error: { code: string } }).error.code]).toEqual([409, "install_unavailable"]);
  const started = await call("install", "POST", { ...NEW, name: "New" });
  expect(started.status).toBe(202);
  const job = await started.json() as PcInstallJob;
  expect(job).toMatchObject({ machine_id: null, mode: "install", phase: "connecting", target: NEW });
  expect((await call("install", "POST", NEW)).status).toBe(409);
  expect(() => manager.setup(NEW)).toThrow("Ovis is being installed on this PC");
  await reached(NEW.destination);
  waiting.get(NEW.destination)!.refuse("me@new.invalid: Permission denied (publickey).");
  expect((await ended(job.id)).phase).toBe("failed");
  expect(await (await call(`install/${job.id}`, "GET")).json()).toMatchObject({ phase: "failed", error_code: "ssh_refused" });
  expect((await call("install/no-such-job", "GET")).status).toBe(404);
});

it("cancels a running install with DELETE, and with the PC's own update cancel or its removal", async () => {
  const { manager, reached, call, ended, offerInstall } = fixture();
  offerInstall({ reason: "That PC's Ovis does not update itself: it was not started by its updater." });
  expect(manager.list().find((m) => m.id === SAVED)?.ovis_update).toMatchObject({ how: "install", updatable: true });
  expect(await (await call("update-all")).json()).toEqual({ started: [], queued: [], skipped: [{ machine_id: SAVED, reason: expect.stringContaining("start it for this PC alone") }] });
  expect(manager.installJob("none")).toBeUndefined();
  const byRoute = await (await call("install", "POST", { machine_id: SAVED })).json() as PcInstallJob;
  expect(byRoute).toMatchObject({ machine_id: SAVED, mode: "replace" });
  expect((await (await call(`install/${byRoute.id}`, "DELETE")).json() as PcInstallJob).phase).toBe("cancelled");
  const { job_id } = await (await call(`${SAVED}/update`)).json() as { job_id: string };
  await reached(LAB.destination);
  expect(await (await call(`${SAVED}/update`, "DELETE")).json()).toEqual({ cancelled: true });
  expect((await ended(job_id)).phase).toBe("cancelled");
  const third = await (await call(`${SAVED}/update`)).json() as { job_id: string };
  manager.remove(SAVED);
  expect((await ended(third.job_id)).phase).toBe("cancelled");
});

it("connects after an install without updating, and asks for the update only when that PC is still older than this app", async () => {
  const { asked, outcomes, connect } = connects(fixture().manager);
  outcomes.push({ phase: "connected" });
  expect(await connect({ target: LAB, machine_id: SAVED, update: true }).finished).toBeNull();
  expect(asked).toEqual([{ update: false, revision: undefined }]);
  asked.length = 0;
  outcomes.push({ ...OLDER, remote_ovis: { latest_version: "0.5.0" }, offeredRevision: REV_B }, { phase: "connected" });
  expect(await connect({ target: LAB, machine_id: SAVED, update: true, revision: REV_C }).finished).toBeNull();
  expect(asked).toEqual([{ update: false, revision: undefined }, { update: true, revision: REV_C }]);
});

it("installs on a PC added here only as its card offers: never one not approved for this app, or past this app's release", async () => {
  const { manager, call, offerInstall } = fixture();
  offerInstall({ mode: "restart", latest: "999.0.0" });
  expect(manager.list().find((m) => m.id === SAVED)?.ovis_update).toMatchObject({ how: "install", updatable: false, reason: expect.stringContaining("newer than this app") });
  expect((await call("install", "POST", { machine_id: SAVED })).status).toBe(409);
  offerInstall({ mode: "restart", latest: "0.5.0" });
  spyOn(manager as unknown as { mayManageBridge(r: unknown): boolean }, "mayManageBridge").mockReturnValue(false);
  const unapproved = await call("install", "POST", { machine_id: SAVED });
  expect([unapproved.status, ((await unapproved.json()) as { error: { message: string } }).error.message]).toMatchObject([409, expect.stringContaining("Review the bridge update")]);
});

it("updates an older Ovis a fresh install finds already installed there, only to the release checked here", async () => {
  const { asked, outcomes, connect } = connects(fixture().manager);
  stubBuild(REV_B);
  outcomes.push({ ...OLDER, remote_ovis: { latest_version: APP_VERSION }, offeredRevision: REV_B }, { phase: "connected" });
  expect(await connect({ target: FRESH, update: true }).finished).toBeNull();
  expect(asked).toEqual([{ update: false, revision: undefined }, { update: true, revision: REV_B }]);
  for (const [outcome, words] of [
    [{ ...OLDER, remote_ovis: { latest_version: "999.0.0-beta.1" }, offeredRevision: REV_B }, "newer than this app"],
    [{ ...OLDER, remote_ovis: { latest_version: null }, offeredRevision: REV_B }, "does not tell its version"],
    [{ ...OLDER, remote_ovis: { latest_version: APP_VERSION } }, "did not tell which release"],
    [{ ...OLDER, remote_ovis: { latest_version: "0.5.0" }, offeredRevision: REV_B }, `another release now (v0.5.0) than the one shown (v${APP_VERSION})`],
    [{ ...OLDER, remote_ovis: { latest_version: APP_VERSION }, offeredRevision: REV_C }, `another build of v${APP_VERSION}`],
  ] as const) {
    asked.length = 0; outcomes.push(outcome);
    expect(await connect({ target: FRESH, update: true }).finished).toContain(words);
    expect(asked).toEqual([{ update: false, revision: undefined }]);
  }
});

it("updates it to the release shown also when this app is a beta, never to the beta the PC offers", async () => {
  const { asked, outcomes, connect } = connects(fixture().manager);
  stubBuild(REV_B, "999.0.0-beta.1");
  outcomes.push({ ...OLDER, remote_ovis: { latest_version: "999.0.0-beta.1" }, offeredRevision: REV_B });
  expect(await connect({ target: FRESH, update: true }).finished).toContain(`another release now (v999.0.0-beta.1) than the one shown (v${APP_VERSION})`);
  expect(asked).toEqual([{ update: false, revision: undefined }]);
});

it("restarts a PC's Ovis from its card with the release that card showed, for the update after it", async () => {
  const { manager, offerInstall } = fixture();
  const runtime = offerInstall({ mode: "restart", latest: "0.5.0", revision: REV_D });
  expect(manager.list().find((m) => m.id === SAVED)?.ovis_update).toMatchObject({ how: "install", updatable: true, revision: REV_D });
  const start = spyOn((manager as unknown as { installer: { start(r: { revision?: string }): { id: string } } }).installer, "start").mockReturnValue({ id: "install-1" });
  runtime.remoteRevision = undefined;
  expect(() => manager.update(SAVED)).toThrow("did not tell which release");
  runtime.remoteRevision = REV_D;
  expect(() => manager.update(SAVED, "e".repeat(40))).toThrow("another release");
  expect(manager.update(SAVED, REV_D)).toEqual({ job_id: "install-1" });
  expect(start.mock.calls[0]![0]).toMatchObject({ revision: REV_D, plan: { mode: "restart", pid: 4242 } });
});

it("keeps one install or setup at a time per SSH address: across herdr sessions, and for two PCs saved at one address", async () => {
  const { manager, offerInstall, withInstall } = fixture();
  await withInstall(() => { expect(() => manager.setup({ ...NEW, session: "work" })).toThrow("Ovis is being installed on this PC"); });
  offerInstall({ reason: "not started by its updater" });
  spyOn((manager as unknown as { installer: { runningAt(t: SshTarget): unknown } }).installer, "runningAt").mockImplementation((t) => (t.destination === LAB.destination ? { id: "other" } : undefined));
  expect(() => manager.install({ machine_id: SAVED })).toThrow("being installed or connected already");
});

it("cancels an automatic bridge update that is already running, not only one waiting its turn", () => {
  const { manager, internals } = fixture();
  (manager as unknown as { jobs: Map<string, unknown> }).jobs.set("auto-1", { runtime: internals.machines.get(SAVED)!, update: true, public: { id: "auto-1", phase: "uploading" } });
  (manager as unknown as { autoQueued: Set<string> }).autoQueued.add(SAVED);
  const cancel = spyOn(manager as unknown as { cancelJob(id: string): void }, "cancelJob").mockImplementation(() => {});
  expect(manager.cancelUpdate(SAVED)).toBe(true);
  expect(cancel).toHaveBeenCalledWith("auto-1", false, true);
});

it("starts no bridge update while the PC's own Ovis updates itself", () => {
  const { manager, internals } = fixture();
  internals.machines.get(SAVED)!.ownJob = { id: "own-1", abort: new AbortController() };
  const setup = spyOn(manager, "setup");
  expect(() => manager.updateBridge(SAVED)).toThrow("already updating");
  expect(setup).not.toHaveBeenCalled();
});

it("offers no install for a PC added with a named herdr session, saying why", () => {
  const { manager, offerInstall } = fixture();
  offerInstall({ session: "work", reason: "not started by its updater" });
  expect(manager.list().find((m) => m.id === SAVED)?.ovis_update).toMatchObject({ how: "install", updatable: false, reason: expect.stringContaining("default session only") });
  expect(() => manager.install({ machine_id: SAVED })).toThrow("default session only");
});

it("has a restarted PC install the release its card showed even when it connects with no update asked", async () => {
  const { manager, internals } = fixture(), { asked, outcomes, connect } = connects(manager);
  const own = spyOn(manager as unknown as { updateOwn(r: unknown, shown?: string): string }, "updateOwn").mockReturnValue("own-1");
  outcomes.push({ phase: "connected" });
  internals.machines.get(SAVED)!.machine.state = "connected";
  expect(await connect({ target: LAB, machine_id: SAVED, update: true, revision: REV_C }).finished).toBeNull();
  expect([asked, own.mock.calls.length, own.mock.calls[0]![1]]).toEqual([[{ update: false, revision: undefined }], 1, REV_C]);
  own.mockClear(); asked.length = 0;
  outcomes.push({ ...OLDER, remote_ovis: { latest_version: "0.5.0" }, offeredRevision: REV_B }, { phase: "connected" });
  expect(await connect({ target: LAB, machine_id: SAVED, update: true, revision: REV_C }).finished).toBeNull();
  expect(own).not.toHaveBeenCalled();
});

it("ends a restart's install with the PC's own update it started: its error, or connected once it installed", async () => {
  const { manager, internals } = fixture(), { outcomes, connect } = connects(manager), runtime = internals.machines.get(SAVED)!;
  const asked = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  spyOn(manager as unknown as { updateOwn(r: unknown, shown?: string): string }, "updateOwn").mockImplementation(() => {
    runtime.ownJob = { id: "own-1", abort: new AbortController(), finished: done.promise }; asked.resolve(); return "own-1";
  });
  outcomes.push({ phase: "connected" }); runtime.machine.state = "connected";
  let settled = false;
  const install = connect({ target: LAB, machine_id: SAVED, update: true, revision: REV_C }).finished.then((w) => { settled = true; return w; });
  await asked.promise;
  expect(settled).toBe(false);
  runtime.machine.update_error = "That PC offers another release now than the one shown.";
  done.resolve();
  expect(await install).toBe("That PC offers another release now than the one shown.");
});

it("keeps one install or setup per PC as ssh resolves it: an alias, or the default port given, is the same PC", async () => {
  const { manager, withInstall } = fixture();
  await sshConfig()([NEW, { destination: "new-alias" }, { ...NEW, port: 22 }, { destination: "lab-alias" }, LAB, { ...LAB, port: 22 }]);
  await withInstall(() => {
    for (const same of [{ destination: "new-alias" }, { ...NEW, port: 22 }]) expect(() => manager.setup(same)).toThrow("Ovis is being installed on this PC");
    expect(() => manager.install({ destination: "new-alias" })).toThrow("being installed or connected already");
  });
  for (const same of [{ destination: "lab-alias" }, { ...LAB, port: 22 }]) expect(() => manager.install(same)).toThrow("already added here");
});

it("keeps one setup at a time per PC as ssh resolves it, whatever herdr session each names", async () => {
  const { manager, reached } = fixture();
  await sshConfig()([{ destination: "new-alias" }, NEW, { ...NEW, port: 22 }, { destination: "me@other.invalid" }]);
  const first = manager.setup({ destination: "new-alias" });
  await reached("new-alias");
  for (const second of [NEW, { ...NEW, port: 22, session: "work" }, { destination: "new-alias", session: "work" }]) expect(() => manager.setup(second)).toThrow("already connecting to this PC");
  expect(() => manager.setup({ destination: "me@other.invalid" })).not.toThrow();
  manager.action(first.id, { action: "cancel" });
});

it("counts a PC that ssh cannot resolve as possibly busy, so an alias never starts a second job beside one", async () => {
  const { manager, withInstall } = fixture();
  await withInstall(async () => {
    (sshAddresses.resolve as unknown as { mockImplementation(fn: (t: SshTarget) => Promise<string | null>): void }).mockImplementation(async (t) => (t.destination === "unresolved-alias" ? null : literalAddress(t)));
    forgetSshAddresses();
    await warmSshAddresses([{ destination: "unresolved-alias" }]);
    expect(() => manager.setup({ destination: "unresolved-alias" })).toThrow("Ovis is being installed on this PC");
  });
});

it("starts a first job for another PC at once, while its address is still being looked up", () => {
  const { manager, withInstall } = fixture();
  return withInstall(() => { forgetSshAddresses(); expect(() => manager.setup({ destination: "me@other.invalid" })).not.toThrow(); });
});

it("refuses an alias typed for the first time while its host has a job, before ssh has resolved it", () => {
  const { manager, withInstall } = fixture();
  return withInstall(() => { forgetSshAddresses(); expect(() => manager.setup({ destination: "new-alias" })).toThrow(); });
});

it("resolves a dotted alias typed for the first time before checking it, through the HTTP route", () => {
  const { call, withInstall } = fixture();
  sshConfig();
  return withInstall(async () => { forgetSshAddresses(); expect((await call("install", "POST", { destination: "new.home" })).status).toBe(409); });
});

it("keeps a saved PC's resolved address past its minute while it is looked up again, so a bare alias is never taken for another PC", async () => {
  fixture();
  const desktop = { destination: "desktop" }, other = { destination: "me@other.invalid" };
  await warmSshAddresses([desktop, other]);
  expect(samePc(desktop, other)).toBe(false);
  setSystemTime(new Date(Date.now() + 61_000));
  try { await warmSshAddresses([{ destination: "me@third.invalid" }]); expect(samePc(desktop, other)).toBe(false); } finally { setSystemTime(); }
});

it("ends a lookup at its limit even when something ssh started holds its output open", async () => {
  const ssh = join(dirs.make("ovis-ssh-"), "ssh");
  writeFileSync(ssh, "#!/bin/sh\nsleep 30 &\nsleep 30\n", { mode: 0o755 });
  await withEnv({ OVIS_SSH: ssh }, async () => {
    const started = Date.now();
    expect(await resolveWithSsh({ destination: "held.invalid" })).toBeNull();
    expect(Date.now() - started).toBeLessThan(6000);
  });
}, 10_000);

it("runs no ssh -G under bun test: the resolver is the test stand-in, never ssh itself", () => { expect(sshAddresses.resolve).not.toBe(resolveWithSsh); });

it("cancels an install's follow-up connect as the person's cancel, so its update there is asked to stop too", async () => {
  const { manager } = fixture(), { outcomes, connect } = connects(manager);
  outcomes.push({ phase: "connected" });
  const cancel = spyOn(manager as unknown as { cancelJob(id: string, timedOut?: boolean, asked?: boolean): void }, "cancelJob").mockImplementation(() => {});
  const handle = connect({ target: FRESH, update: true }) as unknown as { job_id: string; cancel(): void; finished: Promise<string | null> };
  handle.cancel();
  expect(cancel).toHaveBeenCalledWith(handle.job_id, false, true);
  cancel.mockRestore(); await handle.finished;
});

it("binds an install's follow-up update to this build's own revision without OVIS_REVISION, as the desktop app runs", async () => {
  const { asked, outcomes, connect } = connects(fixture().manager);
  stubBuild(REV_B);
  await withEnv({ OVIS_REVISION: undefined }, async () => {
    outcomes.push({ ...OLDER, remote_ovis: { latest_version: APP_VERSION }, offeredRevision: REV_B }, { phase: "connected" });
    expect(await connect({ target: { destination: "me@desktop.invalid" }, update: true }).finished).toBeNull();
    expect(asked).toEqual([{ update: false, revision: undefined }, { update: true, revision: REV_B }]);
  });
});
