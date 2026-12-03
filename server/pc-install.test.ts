import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as listenOn } from "node:net";
import { join } from "node:path";
import { quietPort } from "../scripts/quiet-port.ts";
import { BRIDGE_PROTOCOL, REMOTE_BUNDLE_VERSION, type Machine, type PcInstallFailure, type PcInstallJob } from "../shared/machines.ts";
import type { CompletionTracker } from "./completion.ts";
import { MachineManager } from "./machines.ts";
import { birthNow, bornAs, captureServer, type InstallConnect, installerRun, installPlanFor, PcInstaller, processIdentity, registeredAs, restoreServer, runs, SAVED_SERVER } from "./pc-install.ts";
import { readProcessBirth } from "./process-owner.ts";
import type { PushService } from "./push.ts";
import { tempTracker, writeFiles } from "./server-test-helpers.ts";
import { SshConnection } from "./ssh.ts";

const SOCKET = "/home/fx/.config/herdr/herdr.sock";
const CORE_SOCKET = "/home/fx/.local/state/ovis/herdr-core.sock";
const BIRTH_100 = { platform: "linux", value: "1b4e28ba-2fa1-41d2-883f-0016d3cca427:100" };
const BAD_BIRTH = { platform: "linux", value: 7 } as unknown as { platform: string; value: string };
const DOWNLOAD_FAIL = { exit: 1, output: "Ovis: could not download the installer of v9.9.9 from github.com" };

interface Descriptor { pid: number; port: number; token: string; socket_path: string; managed_remote: boolean; bridge_protocol: number; bundle_version: string; birth?: { platform: string; value: string } }
const descriptor = (pid: number, managed = false, token = "a".repeat(64)): Descriptor =>
  ({ pid, port: 7317, token, socket_path: SOCKET, managed_remote: managed, bridge_protocol: BRIDGE_PROTOCOL, bundle_version: REMOTE_BUNDLE_VERSION });
const coreDesc = { ...descriptor(4242), socket_path: CORE_SOCKET };

interface Pc {
  refused?: string; os?: string; tools?: string[]; freeKb?: number; writable?: boolean; herdrRunning?: boolean;
  launcher?: "plugin" | "systemd"; command?: string; newPid?: number; besideLauncher?: boolean; ovisSocket?: string;
  probeFails?: boolean; installer?: { exit: number; output: string }; neverStarts?: boolean; uncapturable?: boolean;
  restoreFails?: boolean; captureFails?: boolean; unfaithful?: boolean; headlessFails?: boolean; reusedAfterReads?: number;
  addressTaken?: boolean; restoreOff?: boolean; births?: Record<number, string>; startedLate?: number[];
  onLaunch?: () => void; unreadable?: number[]; zombies?: number[]; onProbe?: () => void;
  otherRegistersOnRestore?: boolean; otherPrograms?: number[]; killIgnored?: boolean; exitAfterChecks?: number;
  launcherFails?: string; installerDrops?: string; installerHeld?: { started(): void; gate: Promise<void> }; descriptors?: Descriptor[];
}

const tracker = tempTracker("ovis-pc-install-");
const cleanups: (() => void)[] = [];
const freePort = quietPort;
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); tracker.cleanup(); });

function fixture(pc: Pc) {
  const dir = tracker.make();
  const real = { start: SshConnection.prototype.start, run: SshConnection.prototype.run, close: SshConnection.prototype.close };
  cleanups.push(() => { Object.assign(SshConnection.prototype, real); });
  const listed: Descriptor[] = [...(pc.descriptors ?? [])];
  const alive = new Set(listed.map((d) => d.pid));
  let identityReads = 0;
  const identity = (pid: number) => pid === 4242 && pc.reusedAfterReads !== undefined && identityReads > pc.reusedAfterReads ? "Mon Nov  9 09:00:00 2026 1000" : `Sun Nov  8 08:00:00 2026 1000 ${pid}`;
  const bornAsShown = (script: string) => [...script.matchAll(/born_of=(\d+);[\s\S]*?\)" = '([^']*)' \]/g)].every((m) => (pc.births?.[Number(m[1])] ?? m[2]) === m[2])
    && [...script.matchAll(/reg_of=(\d+);/g)].every((m) => !pc.startedLate?.includes(Number(m[1])));
  const sameAsShown = (script: string) => { const m = /\[ "\$\(id_of=(\d+);[\s\S]*?fi\)" = '([^']*)' \]/.exec(script); if (!m) return true; identityReads++; return identity(Number(m[1])) === m[2]; };
  const dying = new Map<number, number>(), commands: string[] = [], challenges: unknown[] = [];
  const register = (socket = SOCKET) => { if (pc.neverStarts) return; const next = { ...descriptor(pc.newPid ?? 5555, false, "b".repeat(64)), socket_path: socket }; listed.push(next); alive.add(next.pid); };
  const registerInstalled = () => register(pc.ovisSocket);
  SshConnection.prototype.start = async (challenge?: unknown) => { challenges.push(challenge); if (pc.refused) throw new Error(pc.refused); };
  SshConnection.prototype.close = () => {};
  SshConnection.prototype.run = async (script: string) => {
    commands.push(script);
    if (script.includes("free_kb=")) {
      if (pc.probeFails) throw new Error("Connection to lab.invalid closed by remote host.");
      const tools = pc.tools ?? ["curl", "git", "tar"];
      return [`os=${pc.os ?? "Linux"}`, "arch=x86_64", ...tools.map((t) => `has=${t}`), ...(pc.writable === false ? [] : ["writable=1"]), `free_kb=${pc.freeKb ?? 50_000_000}`,
        "herdr=1", ...(pc.herdrRunning === false ? [] : ["herdr_running=1"]), `launcher=${pc.launcher ?? "none"}`].join("\n") + "\n";
    }
    if (script.startsWith("id_of=")) { identityReads++; return identity(Number(/^id_of=(\d+)/.exec(script)![1])) + "\n"; }
    if (script.includes("ovis-restore.XXXXXXXX") && !sameAsShown(script)) return "changed\n";
    if (script.includes("ovis-restore.XXXXXXXX")) return pc.uncapturable ? "" : pc.captureFails ? "error\n" : pc.unfaithful ? "unfaithful\n" : "/tmp/ovis-restore.Ab12Cd34\n";
    if (script.includes('[ -L "$d/exe" ]') && pc.addressTaken) return "taken\n";
    if (script.includes('[ -L "$d/exe" ]') && pc.otherRegistersOnRestore) { const other = descriptor(4500, true, "f".repeat(64)); listed.push(other); alive.add(other.pid); }
    if (script.includes('[ -L "$d/exe" ]')) { pc.onLaunch?.(); if (!pc.restoreFails) { const back = { ...descriptor(4243, false, "d".repeat(64)), birth: { platform: "linux", value: pc.births?.[4243] ?? "1b4e28ba-2fa1-41d2-883f-0016d3cca427:4243" } }; listed.push(back); alive.add(back.pid); } return "4243 1b4e28ba-2fa1-41d2-883f-0016d3cca427:4243\n"; }
    if (script.endsWith("|| echo dead")) {
      pc.onProbe?.();
      const pid = Number(/kill -0 (\d+)/.exec(script)?.[1]);
      if (!alive.has(pid) || pc.zombies?.includes(pid)) return "dead\n";
      if (pc.unreadable?.includes(pid)) return "\n";
      const recorded = listed.find((d) => d.pid === pid)?.birth?.value;
      return (pc.births?.[pid] ?? recorded ?? `1b4e28ba-2fa1-41d2-883f-0016d3cca427:${pid}`) + "\n";
    }
    if (script.endsWith("&& echo live || true")) {
      pc.onProbe?.();
      if (script.includes(" && false && ")) return "";
      const pid = Number((/ps -o stat= -p (\d+)/.exec(script) ?? /born_of=(\d+)/.exec(script))?.[1]);
      const zombie = /ps -o stat= -p /.test(script) && pc.zombies?.includes(pid);
      return alive.has(pid) && !zombie && bornAsShown(script) ? "live\n" : "";
    }
    if (script.endsWith("&& echo same || true")) { const pid = Number(/born_of=(\d+)/.exec(script)?.[1]); return alive.has(pid) && bornAsShown(script) ? "same\n" : ""; }
    if (script.startsWith("rm -rf '") && script.includes("ovis-restore.")) return "";
    if (script.includes("/install.sh -o")) {
      if (pc.installerHeld) { pc.installerHeld.started(); await pc.installerHeld.gate; }
      if (pc.installerDrops) throw new Error(pc.installerDrops);
      const ans = pc.installer ?? { exit: 0, output: "Ovis: installing the herdr plugin" };
      if (ans.exit === 0 && pc.herdrRunning !== false) register();
      return `${ans.output}\novis-install-exit=${ans.exit}\n`;
    }
    if (script.includes("uname -s") && script.includes("bundle-ready")) return `Linux\nx86_64\n/home/fx\n/home/fx/.config\n/usr/bin/herdr\n${listed.map((d) => JSON.stringify(d)).join("\n")}\n`;
    if (script.includes("socket=")) return SOCKET;
    if (script.startsWith("ps -o args=") && pc.otherPrograms?.includes(Number(/-p (\d+)/.exec(script)![1]))) return "/usr/bin/vim notes.txt";
    if (script.startsWith("ps -o args=")) return pc.command ?? "/home/fx/.bun/bin/bun /home/fx/ovis/server/index.ts";
    if (script.includes("kill -0")) {
      const pid = Number(/kill -0 (\d+)/.exec(script)![1]);
      if (dying.has(pid)) { const left = dying.get(pid)! - 1; if (left <= 0) { dying.delete(pid); alive.delete(pid); } else dying.set(pid, left); }
      return alive.has(pid) ? "live" : "";
    }
    if (script.endsWith("&& echo born || true")) return !/(?:^|&& )false(?:[ ;]|$)/.test(script) && bornAsShown(script) ? "born\n" : "";
    if (script.includes("kill -TERM")) {
      const pid = Number(/kill -TERM (\d+)/.exec(script)![1]);
      if (/(?:^|&& )false(?:[ ;]|$)/.test(script) || !bornAsShown(script) || !sameAsShown(script)) return "changed\n";
      if (pc.exitAfterChecks) dying.set(pid, pc.exitAfterChecks); else if (!pc.killIgnored) alive.delete(pid);
      return script.includes("echo stopping") ? "stopping\n" : "";
    }
    if (script.includes('for f in "$HOME/.config/herdr-web-ui/bridges/"')) return listed.map((d) => JSON.stringify(d)).join("\n") + "\n";
    if (script.includes(" server </dev/null")) { if (pc.headlessFails) throw new Error("herdr: could not start the server"); if (pc.launcher) registerInstalled(); else register(); return ""; }
    if (pc.launcherFails && (script.includes("devswha.ovis.start") || script.includes("ovis.service"))) throw new Error(pc.launcherFails);
    if (script.includes("devswha.ovis.start") || script.includes("ovis.service")) { if (!pc.besideLauncher && (script.includes("devswha.ovis.stop") || script.includes("restart"))) for (const d of listed) alive.delete(d.pid); registerInstalled(); return ""; }
    throw new Error(`Unexpected remote command: ${script}`);
  };
  const connects: Parameters<InstallConnect>[0][] = [], followUps: ((id: string) => void)[] = [], waiters: { phase: string; resolve(): void }[] = [];
  let answer: string | null = null, held: Promise<void> | null = null, cancelled = 0;
  const connect: InstallConnect = ({ onJob, ...asked }) => { connects.push(asked); if (onJob) followUps.push(onJob); return { job_id: "setup-job", cancel: () => { cancelled++; }, finished: (held ?? Promise.resolve()).then(() => answer) }; };
  const onChange = (job: PcInstallJob) => { for (const w of waiters.splice(0)) if (w.phase === job.phase) w.resolve(); else waiters.push(w); };
  const reached = (phase: string) => new Promise<void>((resolve) => { waiters.push({ phase, resolve }); });
  const installer = new PcInstaller({ sshDir: join(dir, "ssh"), connect, release: "v9.9.9", pollMs: 1, startMs: 200, stopMs: 100, onChange, restore: () => !pc.restoreOff });
  cleanups.push(() => installer.stop());
  const settled = async (job: PcInstallJob) => { await installer.finished(job.id); return installer.job(job.id)!; };
  const runPlan = (mode: "replace" | "restart" = "replace", extra: Record<string, unknown> = {}) =>
    settled(installer.start({ target, machine_id: "pc-1", plan: { mode, pid: 4242, ...extra } }));
  const hasCmd = (pat: string | RegExp) => commands.some((c) => (typeof pat === "string" ? c.includes(pat) : pat.test(c)));
  return { installer, commands, challenges, connects, settled, runPlan, hasCmd, alive, registerNew: register, failConnect: (w: string) => { answer = w; }, holdConnect: (g: Promise<void>) => { held = g; }, cancelled: () => cancelled, reached, followUps, installerAnswer: (a: { exit: number; output: string }) => { pc.installer = a; } };
}

const target = { destination: "me@lab.invalid" };
const installs = (commands: string[]) => commands.filter((c) => c.includes("install.sh"));

describe("which PCs an install over SSH is offered for", () => {
  it("offers one on Linux and macOS, never on Windows", () => {
    const t = { destination: "me@pc.invalid" };
    expect(installPlanFor("replace", "posix", 4242, t)).toEqual({ mode: "replace", pid: 4242, target: t });
    expect(installPlanFor("restart", "posix", 4242, t)).toEqual({ mode: "restart", pid: 4242, target: t });
    expect(installPlanFor("replace", "posix", 4242, t, undefined, "/home/u/.local/state/ovis/herdr-core.sock")).toEqual({ mode: "replace", pid: 4242, socket: "/home/u/.local/state/ovis/herdr-core.sock", target: t });
    expect(installPlanFor("replace", "windows", 4242, t)).toBeUndefined();
    expect(installPlanFor(undefined, "posix", 4242, t)).toBeUndefined();
  });
});

describe("installing Ovis on a PC over SSH", () => {
  it("runs the official installer pinned to this app's release with keys only, waits for it to answer, then connects it", async () => {
    const pc = fixture({});
    const job = await pc.settled(pc.installer.start({ target, name: "Lab" }));
    expect(job).toMatchObject({ phase: "connected", error: null, error_code: null, connect_job: "setup-job", mode: "install", machine_id: null });
    expect(pc.challenges).toEqual([undefined]);
    expect(installs(pc.commands)).toHaveLength(1);
    expect(installs(pc.commands)[0]).toContain('curl -fsSL --max-time 120 https://raw.githubusercontent.com/devswha/ovis/v9.9.9/install.sh -o "$script"');
    expect(installs(pc.commands)[0]).toContain('OVIS_REF=v9.9.9 OVIS_RUNTIME=herdr OVIS_NO_OPEN=1 sh "$script" </dev/null');
    expect(installs(pc.commands)[0]).not.toContain("| OVIS_REF");
    expect(pc.connects).toEqual([{ target, name: "Lab", update: false }]);
  });

  it.each([
    ["plugin absent", { herdrRunning: false }, false],
    ["plugin present", { launcher: "plugin" as const, herdrRunning: false }, true],
  ] as const)("starts herdr headless when herdr is not running (%s)", async (_label, cfg, checkNoAction) => {
    const pc = fixture(cfg);
    expect((await pc.settled(pc.installer.start({ target }))).phase).toBe("connected");
    expect(pc.hasCmd("nohup herdr server </dev/null")).toBe(true);
    if (checkNoAction) expect(pc.hasCmd("herdr plugin action invoke")).toBe(false);
  });

  it.each<[string, Pc, PcInstallFailure, RegExp]>([
    ["keys are not let in", { refused: "me@lab.invalid: Permission denied (publickey,password)." }, "ssh_refused", /did not let this app in with SSH keys/],
    ["its host key is unknown", { refused: "Host key verification failed." }, "ssh_host_key", /host key is not known here/],
    ["it cannot be reached", { refused: "ssh: Could not resolve hostname lab.invalid: Name or service not known" }, "ssh_unreachable", /could not be reached over SSH: ssh: Could not resolve hostname/],
    ["probe connection drops", { probeFails: true }, "ssh_unreachable", /.*/],
    ["it runs Windows", { os: "MINGW64_NT-10.0" }, "unsupported", /Linux and macOS/],
    ["it has no curl", { tools: ["git", "tar"] }, "missing_tool", /has no curl/],
    ["its disk is full", { freeKb: 200_000 }, "disk", /only 195 MB free/],
    ["its home is not writable", { writable: false }, "permission", /cannot write to its own home folder/],
    ["this app's bridge serves it", { descriptors: [descriptor(4242, true)] }, "bridge_there", /runs this app's bridge/],
    ["Ovis already runs there", { descriptors: [descriptor(4242)] }, "ovis_there", /Ovis already runs on that PC/],
  ])("says in plain words why it cannot install when %s, and installs nothing", async (_when, pcState, code, words) => {
    const pc = fixture(pcState);
    const job = await pc.settled(pc.installer.start({ target }));
    expect(job.phase).toBe("failed");
    expect(job.error_code).toBe(code);
    expect(job.error).toMatch(words);
    expect(installs(pc.commands)).toEqual([]);
    expect(pc.connects).toEqual([]);
  });

  it("handles named session, installer errors, silent starts, dropped SSH, launcher errors, and failed connects", async () => {
    const named = fixture({});
    expect(await named.settled(named.installer.start({ target: { ...target, session: "work" } }))).toMatchObject({ phase: "failed", error_code: "unsupported" });
    expect(named.commands).toEqual([]);

    const badInst = fixture({ installer: { exit: 1, output: "Ovis: needs herdr 0.9.0 or newer; this is 0.8.1." } });
    const j1 = await badInst.settled(badInst.installer.start({ target }));
    expect(j1).toMatchObject({ phase: "failed", error_code: "installer_failed", error: "The Ovis installer failed on that PC: Ovis: needs herdr 0.9.0 or newer; this is 0.8.1." });

    const silent = fixture({ neverStarts: true });
    expect(await silent.settled(silent.installer.start({ target }))).toMatchObject({ phase: "failed", error_code: "not_started" });

    const refused = fixture({});
    refused.failConnect("This PC needs a password.");
    expect(await refused.settled(refused.installer.start({ target }))).toMatchObject({ phase: "failed", error_code: "connect_failed", error: "This PC needs a password." });

    const dropped = fixture({ installerDrops: "Connection to lab.invalid closed by remote host." });
    expect(await dropped.settled(dropped.installer.start({ target }))).toMatchObject({ phase: "failed", error_code: "ssh_unreachable", error: expect.stringContaining("closed by remote host") });

    const badLaunch = fixture({ launcher: "systemd", launcherFails: "Failed to start ovis.service: Unit not found." });
    expect(await badLaunch.runPlan("restart")).toMatchObject({ phase: "failed", error_code: "not_started", error: expect.stringContaining("Ovis could not be started on that PC: Failed to start ovis.service") });
  });

  it("replaces/restarts servers cleanly, reuses PIDs by token, and retries restarts when stopped", async () => {
    const rep = fixture({ descriptors: [descriptor(4242)] });
    expect(await rep.runPlan("replace")).toMatchObject({ phase: "connected", mode: "replace", machine_id: "pc-1" });
    expect(rep.alive.has(4242)).toBe(false);
    expect(rep.commands.findIndex((c) => c.includes("kill -TERM 4242"))).toBeLessThan(rep.commands.findIndex((c) => c.includes("install.sh")));
    expect(rep.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(true);
    expect(rep.hasCmd('[ -L "$d/exe" ]')).toBe(false);
    expect(rep.connects).toEqual([{ target, machine_id: "pc-1", update: false }]);

    const plugin = fixture({ descriptors: [descriptor(4242)], launcher: "plugin" });
    expect(await plugin.runPlan("restart")).toMatchObject({ phase: "connected", mode: "restart" });
    expect(installs(plugin.commands)).toEqual([]);
    expect(plugin.hasCmd("kill -TERM")).toBe(false);
    expect(plugin.commands.some((c) => c.includes("herdr plugin action invoke devswha.ovis.stop") && c.includes("devswha.ovis.start"))).toBe(true);
    expect(plugin.connects).toEqual([{ target, machine_id: "pc-1", update: true }]);

    const sysd = fixture({ descriptors: [descriptor(4242)], launcher: "systemd" });
    expect(await sysd.runPlan("replace")).toMatchObject({ phase: "connected", mode: "replace" });
    expect(installs(sysd.commands)).toEqual([]);
    expect(sysd.connects).toEqual([{ target, machine_id: "pc-1", update: true }]);

    const reused = fixture({ descriptors: [descriptor(4242)], newPid: 4242 });
    expect((await reused.runPlan("replace")).phase).toBe("connected");

    const retry1 = fixture({ launcher: "systemd" });
    expect(await retry1.runPlan("restart")).toMatchObject({ phase: "connected", error: null });
    expect(retry1.hasCmd("ovis.service")).toBe(true);

    const retry2 = fixture({ launcher: "systemd" });
    retry2.alive.add(4242);
    expect(await retry2.runPlan("restart")).toMatchObject({ phase: "connected", error: null });
    expect(retry2.hasCmd(/kill -TERM 5555/)).toBe(false);

    const born = fixture({ descriptors: [{ ...descriptor(4242), birth: BIRTH_100 }], restoreOff: true });
    expect((await born.runPlan("replace")).phase).toBe("connected");
    expect(born.alive.has(4242)).toBe(false);

    const genuine = fixture({ descriptors: [descriptor(4242)], restoreOff: true });
    expect((await genuine.runPlan("replace")).phase).toBe("connected");
    expect(genuine.alive.has(4242)).toBe(false);
  });

  it.each<[string, Pc, "replace" | "restart", Record<string, unknown>, PcInstallFailure, string | undefined]>([
    ["no launcher for restart", { descriptors: [descriptor(4242)] }, "restart", {}, "no_launcher", undefined],
    ["pid runs another program", { descriptors: [descriptor(4242)], command: "/usr/bin/vim notes.txt" }, "replace", {}, "changed", undefined],
    ["different pid there", { descriptors: [descriptor(4343)] }, "replace", {}, "changed", undefined],
    ["different token at pid", { descriptors: [descriptor(4242, false, "c".repeat(64))] }, "replace", { token: "a".repeat(64) }, "changed", undefined],
    ["birth differs (restoreOff)", { descriptors: [{ ...descriptor(4242), birth: BIRTH_100 }], births: { 4242: "1b4e28ba-2fa1-41d2-883f-0016d3cca427:900" }, restoreOff: true }, "replace", {}, "changed", undefined],
    ["started after registration", { descriptors: [descriptor(4242)], startedLate: [4242], restoreOff: true }, "replace", {}, "changed", "started after that Ovis registered"],
    ["malformed birth shape", { descriptors: [{ ...descriptor(4242), birth: BAD_BIRTH }], restoreOff: true }, "replace", {}, "changed", undefined],
    ["capture fails before stop", { descriptors: [descriptor(4242)], captureFails: true }, "replace", {}, "not_stopped", "could not be copied first"],
  ])("stops nothing when %s", async (_label, cfg, mode, extra, code, msgPart) => {
    const pc = fixture(cfg);
    const job = await pc.runPlan(mode, extra);
    expect(job).toMatchObject({ phase: "failed", error_code: code });
    if (msgPart) expect(job.error).toContain(msgPart);
    expect(pc.hasCmd(/kill -TERM 4242$|&& kill -TERM 4242/)).toBe(false);
    if (cfg.descriptors?.some((d) => d.pid === 4242)) expect(pc.alive.has(4242)).toBe(true);
  });

  it("handles cancellation during install/connect/stopping, follow-up jobs, and busy tracking", async () => {
    const pc1 = fixture({});
    const g1 = Promise.withResolvers<void>();
    pc1.holdConnect(g1.promise);
    const r1 = pc1.reached("connecting_pc");
    const j1 = pc1.installer.start({ target });
    await r1;
    pc1.installer.cancel(j1.id);
    expect(pc1.installer.job(j1.id)?.phase).toBe("cancelled");
    expect(pc1.installer.runningAt(target)?.id).toBe(j1.id);
    g1.resolve();
    expect(await pc1.settled(j1)).toMatchObject({ phase: "cancelled" });
    expect(pc1.cancelled()).toBe(1);
    expect(pc1.installer.runningAt(target)).toBeUndefined();

    const pc2 = fixture({ neverStarts: true });
    const j2 = pc2.installer.start({ target });
    pc2.installer.cancel(j2.id);
    expect((await pc2.settled(j2)).phase).toBe("cancelled");
    expect(pc2.connects).toEqual([]);

    const pc3 = fixture({});
    const g3 = Promise.withResolvers<void>();
    pc3.holdConnect(g3.promise);
    const r3 = pc3.reached("connecting_pc");
    const j3 = pc3.installer.start({ target });
    await r3;
    expect(pc3.installer.job(j3.id)?.connect_job).toBe("setup-job");
    pc3.followUps[0]!("update-job");
    expect(pc3.installer.job(j3.id)?.connect_job).toBe("update-job");
    g3.resolve();
    expect((await pc3.settled(j3)).phase).toBe("connected");
  });

  it("reports stopped vs replaced state across install failures, retries, cancels, and restoreOff", async () => {
    const pc = fixture({ descriptors: [descriptor(4242)], uncapturable: true, installer: DOWNLOAD_FAIL });
    const failed = await pc.runPlan("replace");
    expect(failed).toMatchObject({ phase: "failed", error_code: "installer_failed" });
    expect(failed.error).toContain("already stopped, so none runs there now");
    pc.installerAnswer({ exit: 0, output: "Ovis: installing the herdr plugin" });
    expect(await pc.runPlan("replace")).toMatchObject({ phase: "connected", error: null });
    expect(pc.commands.filter((c) => c.includes("kill -TERM 4242"))).toHaveLength(1);

    const connFail = fixture({ descriptors: [descriptor(4242)] });
    connFail.failConnect("refused by that PC");
    const cf = await connFail.runPlan("replace");
    expect(cf).toMatchObject({ phase: "failed", error_code: "connect_failed" });
    expect(cf.error).not.toContain("none runs there now");
    expect(cf.error).toContain("installed in its place");

    const buildFail = fixture({ descriptors: [descriptor(4242)], restoreOff: true, installer: { exit: 1, output: "Ovis: building failed" } });
    const bf = await buildFail.runPlan("replace");
    expect(bf).toMatchObject({ phase: "failed", error_code: "installer_failed" });
    expect(bf.error).toContain("another may have been installed in its place");

    const unfaithful = fixture({ descriptors: [descriptor(4242)], unfaithful: true, installer: DOWNLOAD_FAIL });
    const uf = await unfaithful.runPlan("replace");
    expect(uf).toMatchObject({ phase: "failed", error_code: "installer_failed" });
    expect(unfaithful.hasCmd("kill -TERM 4242")).toBe(true);
    expect(uf.error).toContain("none runs there now");
    expect(unfaithful.hasCmd('[ -L "$d/exe" ]')).toBe(false);

    for (const how of ["failed", "cancelled"] as const) {
      const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
      const off = fixture({ descriptors: [descriptor(4242)], restoreOff: true, ...(how === "failed" ? { installer: DOWNLOAD_FAIL } : { installerHeld: { started: () => started.resolve(), gate: gate.promise } }) });
      const job = off.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
      if (how === "cancelled") { await started.promise; off.installer.cancel(job.id); gate.reject(new Error("Connection cancelled")); }
      expect((await off.settled(job)).phase).toBe(how);
      expect(off.hasCmd("kill -TERM 4242")).toBe(true);
      expect(off.hasCmd("ovis-restore.")).toBe(false);
      expect(off.hasCmd('[ -L "$d/exe" ]')).toBe(false);
      expect(off.alive.has(4243)).toBe(false);
    }
  });

  it("restores stopped server on early install failure or stopping cancel, and handles restore edge cases", async () => {
    const ok = fixture({ descriptors: [descriptor(4242)], installer: DOWNLOAD_FAIL });
    const okJob = await ok.runPlan("replace");
    expect(okJob).toMatchObject({ phase: "failed", error_code: "installer_failed" });
    expect(okJob.error).toContain("has been started again as it was");
    const at = (p: RegExp) => ok.commands.findIndex((c) => p.test(c));
    expect(at(/ovis-restore\.XXXXXXXX/)).toBeLessThan(at(/kill -TERM 4242/));
    expect(at(/\[ -L "\$d\/exe" \]/)).toBeGreaterThan(at(/install\.sh -o/));
    expect(ok.alive.has(4243)).toBe(true);

    const leftover = { ...descriptor(4300, false, "e".repeat(64)), birth: BIRTH_100 };
    const pastLeftover = fixture({ descriptors: [descriptor(4242), leftover], births: { 4300: "1b4e28ba-2fa1-41d2-883f-0016d3cca427:900" }, installer: DOWNLOAD_FAIL });
    expect((await pastLeftover.runPlan("replace")).error).toContain("has been started again as it was");
    expect(pastLeftover.commands.some((c) => c.includes('[ -L "$d/exe" ]') && c.includes(` '${descriptor(4242).port}' `))).toBe(true);

    for (const cfg of [
      { descriptors: [descriptor(4242), leftover], births: { 4300: "1b4e28ba-2fa1-41d2-883f-0016d3cca427:900" }, restoreFails: true },
      { descriptors: [descriptor(4242)], restoreFails: true },
      { descriptors: [descriptor(4242)], zombies: [4243] },
      { descriptors: [descriptor(4242)], births: { 4243: "1b4e28ba-2fa1-41d2-883f-0016d3cca427:9999" } },
    ] as Pc[]) {
      const f = fixture({ ...cfg, installer: DOWNLOAD_FAIL });
      expect((await f.runPlan("replace")).error).toContain("starting it again as it was failed: it did not start within");
    }
    const otherReg = fixture({ descriptors: [descriptor(4242)], restoreFails: true, otherRegistersOnRestore: true, installer: DOWNLOAD_FAIL });
    expect((await otherReg.runPlan("replace")).error).toContain("another already runs in its place");

    const stale = descriptor(4243, false, "c".repeat(64));
    const stalePc: ReturnType<typeof fixture> = fixture({ descriptors: [descriptor(4242), stale], restoreFails: true, onLaunch: () => { stalePc.alive.add(4243); }, installer: DOWNLOAD_FAIL });
    stalePc.alive.delete(4243);
    expect((await stalePc.runPlan("replace")).error).toContain("starting it again as it was failed: it did not start within");

    for (const cfg of [
      { descriptors: [descriptor(4242), { ...descriptor(4300, true, "e".repeat(64)), birth: BAD_BIRTH }] },
      { descriptors: [descriptor(4242), { ...descriptor(4300, true, "e".repeat(64)), birth: BIRTH_100 }], unreadable: [4300] },
      { descriptors: [descriptor(4242), descriptor(4300, true, "e".repeat(64))] },
      { descriptors: [descriptor(4242)], addressTaken: true },
    ] as Pc[]) {
      const f = fixture({ ...cfg, installer: DOWNLOAD_FAIL });
      const job = await f.runPlan("replace");
      expect(job.error).toContain("another already runs in its place");
      expect(f.alive.has(4243)).toBe(false);
      if (!cfg.addressTaken) expect(f.hasCmd('[ -L "$d/exe" ]')).toBe(false);
    }

    const onProbeStop = fixture({ descriptors: [descriptor(4242)], installer: DOWNLOAD_FAIL, onProbe: () => onProbeStop.installer.stop() });
    await onProbeStop.runPlan("replace");
    expect(onProbeStop.hasCmd('[ -L "$d/exe" ]')).toBe(false);

    const raced: ReturnType<typeof fixture> = fixture({ descriptors: [descriptor(4242)], restoreFails: true, onLaunch: () => { raced.registerNew(); raced.alive.add(4243); }, installer: DOWNLOAD_FAIL });
    expect((await raced.runPlan("replace")).error).toContain("another already runs in its place");
    expect([raced.alive.has(5555), raced.alive.has(4243)]).toEqual([true, false]);

    const closed = new Set<unknown>();
    const watch = () => {
      const run = SshConnection.prototype.run;
      SshConnection.prototype.close = function (this: SshConnection) { closed.add(this); };
      SshConnection.prototype.run = async function (this: SshConnection, ...args: Parameters<SshConnection["run"]>) { if (closed.has(this)) throw new Error("SSH connection closed"); return run.apply(this, args); };
    };
    const stopping = fixture({ descriptors: [descriptor(4242)], installer: DOWNLOAD_FAIL });
    watch();
    let starts = 0, pending: unknown;
    const gate = Promise.withResolvers<void>(), restoring = Promise.withResolvers<void>();
    SshConnection.prototype.start = async function (this: SshConnection) { if (++starts === 2) { pending = this; restoring.resolve(); await gate.promise; } };
    const stopJob = stopping.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
    await restoring.promise;
    stopping.installer.stop();
    expect(closed.has(pending)).toBe(true);
    gate.reject(new Error("Connection cancelled"));
    await stopping.settled(stopJob);
    expect(starts).toBe(2);
    let stoppedAt = 0;
    const waiting: ReturnType<typeof fixture> = fixture({ descriptors: [descriptor(4242)], restoreFails: true, onLaunch: () => { waiting.alive.add(4243); queueMicrotask(() => { waiting.installer.stop(); stoppedAt = waiting.commands.length; }); }, installer: DOWNLOAD_FAIL });
    watch();
    await waiting.runPlan("replace");
    expect(waiting.commands.length - stoppedAt).toBeLessThanOrEqual(1);

    const headless = fixture({ descriptors: [descriptor(4242)], launcher: "plugin", herdrRunning: false, headlessFails: true });
    expect((await headless.runPlan("replace")).phase).toBe("failed");
    expect(headless.hasCmd('[ -L "$d/exe" ]')).toBe(false);

    const late = fixture({ descriptors: [descriptor(4242)], installer: { exit: 1, output: "Ovis: building failed" } });
    expect((await late.runPlan("replace")).phase).toBe("failed");
    expect(late.hasCmd('[ -L "$d/exe" ]')).toBe(false);
    expect(late.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(true);
  });

  it("handles mid-installer, mid-starting, mid-stopping, and shutdown cancellations", async () => {
    for (const [uncapturable, regNew, expectRm] of [[true, false, false], [false, true, false], [false, false, true]] as const) {
      const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
      const pc = fixture({ descriptors: [descriptor(4242)], uncapturable, installerHeld: { started: () => started.resolve(), gate: gate.promise } });
      const job = pc.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
      await started.promise;
      if (regNew) pc.registerNew();
      pc.installer.cancel(job.id);
      gate.reject(new Error("Connection cancelled"));
      const ended = await pc.settled(job);
      expect(ended.phase).toBe("cancelled");
      expect(ended.error).not.toContain("none runs there now");
      expect(ended.error).toContain("being installed in its place");
      expect(pc.hasCmd('[ -L "$d/exe" ]')).toBe(false);
      if (expectRm) expect(pc.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(true);
    }

    const starting = fixture({ descriptors: [descriptor(4242)], neverStarts: true });
    const sj = starting.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
    await starting.reached("starting");
    starting.installer.cancel(sj.id);
    const se = await starting.settled(sj);
    expect(se.phase).toBe("cancelled");
    expect(se.error).toContain("installed in its place");
    expect(starting.hasCmd('[ -L "$d/exe" ]')).toBe(false);
    expect(starting.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(true);

    const stopping = fixture({ descriptors: [descriptor(4242)], exitAfterChecks: 3 });
    const stj = stopping.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
    await stopping.reached("stopping");
    stopping.installer.cancel(stj.id);
    const ste = await stopping.settled(stj);
    expect(ste.phase).toBe("cancelled");
    expect(ste.error).toBe("Cancelled. The Ovis started by hand on that PC was stopped for the install, and has been started again as it was.");
    expect(stopping.alive.has(4243)).toBe(true);

    const ignored = fixture({ descriptors: [descriptor(4242)], killIgnored: true });
    const igj = ignored.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
    await ignored.reached("stopping");
    ignored.installer.cancel(igj.id);
    const ige = await ignored.settled(igj);
    expect(ige.phase).toBe("cancelled");
    expect(ige.error ?? "").not.toContain("stopped");
    expect(ignored.hasCmd('[ -L "$d/exe" ]')).toBe(false);
    expect(ignored.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(true);

    const shutdown = fixture({ descriptors: [descriptor(4242)], exitAfterChecks: 3 });
    const shj = shutdown.installer.start({ target, machine_id: "pc-1", plan: { mode: "replace", pid: 4242 } });
    await shutdown.reached("stopping");
    const conns = shutdown.challenges.length;
    shutdown.installer.stop();
    await shutdown.settled(shj);
    expect(shutdown.hasCmd('[ -L "$d/exe" ]')).toBe(false);
    expect(shutdown.challenges.length).toBe(conns);
    expect(shutdown.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(false);
  });

  it("never leaks token on command lines and aborts when PID is reused at any check", async () => {
    const token = "a".repeat(64);
    for (const birth of [undefined, BIRTH_100]) for (const mode of ["replace", "restart"] as const) {
      const pc = fixture({ descriptors: [{ ...descriptor(4242, false, token), ...(birth ? { birth } : {}) }], restoreOff: true, ...(mode === "restart" ? { launcher: "systemd" as const } : {}) });
      expect(await pc.runPlan(mode, { token })).toMatchObject({ phase: "connected", mode });
      expect(pc.alive.has(4242)).toBe(false);
      expect(pc.commands.some((c) => c.endsWith("&& echo born || true"))).toBe(true);
      for (const c of pc.commands) expect(c).not.toContain(token);
    }
    for (const [after, copied] of [[1, false], [2, false], [3, true]] as const) {
      const pc = fixture({ descriptors: [descriptor(4242)], reusedAfterReads: after });
      const job = await pc.runPlan("replace");
      expect([after, job.phase, job.error_code]).toEqual([after, "failed", "changed"]);
      expect(pc.alive.has(4242)).toBe(true);
      expect(pc.hasCmd("rm -rf '/tmp/ovis-restore.")).toBe(copied);
    }
  });

  it("enforces herdr-core adapter socket rules across replace, restart, plugin, and card install", async () => {
    const live = fixture({ descriptors: [coreDesc], launcher: "systemd", restoreOff: true, ovisSocket: CORE_SOCKET });
    expect(await live.runPlan("replace", { socket: CORE_SOCKET })).toMatchObject({ phase: "failed", error_code: "no_launcher" });
    expect(live.hasCmd("kill -TERM")).toBe(false);
    expect(live.hasCmd("ovis.service </dev/null")).toBe(false);
    expect(live.alive.has(4242)).toBe(true);
    expect(live.connects).toEqual([]);

    const gone = fixture({ descriptors: [coreDesc], launcher: "systemd", restoreOff: true, ovisSocket: CORE_SOCKET });
    gone.alive.delete(4242);
    expect((await gone.runPlan("replace", { socket: CORE_SOCKET })).phase).toBe("connected");
    expect(gone.hasCmd("kill -TERM 4242")).toBe(false);

    for (const mode of ["replace", "restart"] as const) {
      const pl = fixture({ descriptors: [coreDesc], launcher: "plugin", herdrRunning: false, restoreOff: true });
      expect(await pl.runPlan(mode, { socket: CORE_SOCKET })).toMatchObject({ phase: "failed", error_code: "no_launcher" });
      expect(pl.hasCmd(" server </dev/null")).toBe(false);
      expect(pl.hasCmd("herdr plugin action invoke")).toBe(false);
      expect(pl.hasCmd("kill -TERM")).toBe(false);
      expect(installs(pl.commands)).toEqual([]);
      expect(pl.alive.has(4242)).toBe(true);
      expect(pl.connects).toEqual([]);
    }

    const other = fixture({ descriptors: [coreDesc, descriptor(4300, false, "c".repeat(64))], launcher: "systemd", restoreOff: true, ovisSocket: CORE_SOCKET });
    other.alive.delete(4242);
    expect(await other.runPlan("replace", { socket: CORE_SOCKET })).toMatchObject({ phase: "failed", error_code: "changed" });
    expect(installs(other.commands)).toEqual([]);
    expect(other.hasCmd("systemctl --user start ovis.service")).toBe(false);
    expect(other.hasCmd("kill -TERM")).toBe(false);
    expect(other.alive.has(4300)).toBe(true);
    expect(other.connects).toEqual([]);

    const restarted = fixture({ descriptors: [coreDesc], launcher: "systemd", ovisSocket: CORE_SOCKET, restoreOff: true });
    expect(await restarted.runPlan("restart", { socket: CORE_SOCKET })).toMatchObject({ phase: "connected", mode: "restart" });

    const wrongSock = fixture({ descriptors: [coreDesc], launcher: "systemd", ovisSocket: SOCKET, restoreOff: true });
    expect(await wrongSock.runPlan("replace", { socket: CORE_SOCKET })).toMatchObject({ phase: "failed", error_code: "no_launcher" });
    expect(wrongSock.hasCmd("kill -TERM")).toBe(false);
    expect(wrongSock.hasCmd("ovis.service </dev/null")).toBe(false);
    expect(wrongSock.alive.has(4242)).toBe(true);

    const namedSock = "/home/fx/.config/herdr/sessions/work/herdr.sock";
    const named = fixture({ descriptors: [{ ...descriptor(4242), socket_path: namedSock }], launcher: "plugin", ovisSocket: namedSock, restoreOff: true });
    expect(await named.runPlan("restart", { socket: namedSock })).toMatchObject({ phase: "connected", mode: "restart" });

    for (const [desc, sock, launcher] of [[coreDesc, CORE_SOCKET, "systemd"], [descriptor(4242), undefined, "plugin"]] as const) {
      const beside = fixture({ descriptors: [desc], launcher, ovisSocket: sock, besideLauncher: true, restoreOff: true });
      expect(await beside.runPlan("restart", sock ? { socket: sock } : {})).toMatchObject({ phase: "failed", error_code: "not_stopped" });
      if (sock) expect(beside.commands).toContain("kill -TERM 5555 2>/dev/null || true");
      expect(beside.alive.has(5555)).toBe(false);
      expect(beside.alive.has(4242)).toBe(true);
      expect(beside.connects).toEqual([]);
    }

    const token = "a".repeat(64);
    const pc = fixture({ descriptors: [{ ...coreDesc, token }], restoreOff: true });
    const dir = tracker.make("ovis-core-install-");
    const id = "00000000-0000-4000-8000-0000000000cc", saved = { destination: "me@lab.invalid", own_ovis: CORE_SOCKET };
    writeFiles(dir, { "machines.json": JSON.stringify([{ id, name: "Lab", target: saved, enabled: true }]) });
    const reconnect = spyOn(MachineManager.prototype as unknown as { reconnect(r: unknown): Promise<void> }, "reconnect").mockImplementation(async () => {});
    const manager = new MachineManager(dir, {} as PushService, {} as CompletionTracker, async () => { throw new Error("isolated local offline"); });
    cleanups.push(() => { manager.stop(); reconnect.mockRestore(); });
    const runtime = (manager as unknown as { machines: Map<string, { machine: Machine; installFix?: unknown }> }).machines.get(id)!;
    Object.assign(runtime.machine, { state: "error", action_required: "setup", remote_ovis: { version: "0.4.9", latest_version: null, updatable: false, reason: "not started by its updater", address: "lab.invalid:7317", url: null } });
    runtime.installFix = { mode: "replace", pid: 4242, token, socket: CORE_SOCKET, target: saved };
    expect(manager.list().find((m) => m.id === id)?.ovis_update).toMatchObject({ how: "install", updatable: true });
    const started = manager.install({ machine_id: id });
    await (manager as unknown as { installer: { finished(id: string): Promise<void> } }).installer.finished(started.id);
    const job = manager.installJob(started.id)!;
    expect(job).toMatchObject({ phase: "failed", error_code: "no_launcher", error: "Ovis on that PC was started by hand; update it there, or start it with its launcher first." });
    expect(pc.hasCmd("kill -TERM")).toBe(false);
    expect(installs(pc.commands)).toEqual([]);
    expect(pc.hasCmd(" server </dev/null")).toBe(false);
    expect(pc.alive.has(4242)).toBe(true);
    expect(job.connect_job).toBeNull();
  });
});

describe.skipIf(!Bun.which("setsid") || !Bun.which("curl"))("the installer's run on that PC", () => {
  const fakeInstaller = (body: string) => {
    const dir = tracker.make("ovis-installer-");
    const path = join(dir, "install.sh");
    writeFileSync(path, "#!/bin/sh\n" + body.replaceAll("$DIR", dir));
    return { dir, url: "file://" + path };
  };

  it("tells the installer's exit status as its last line, and ends with it", async () => {
    const { url } = fakeInstaller("echo installing\nexit 3\n");
    const run = Bun.spawn(["setsid", "-w", "sh", "-c", installerRun("v0.5.1", url)], { stdout: "pipe", stderr: "ignore" });
    const lines = (await new Response(run.stdout).text()).split("\n").map((l) => l.trim()).filter(Boolean);
    expect(await run.exited).toBe(0);
    expect(lines).toEqual(["installing", "ovis-install-exit=3"]);
  });

  it("stops the installer once nobody reads its output any more", async () => {
    const { dir, url } = fakeInstaller("echo started\nexec sleep 60 3>$DIR/held\n");
    expect(await Bun.spawn(["mkfifo", join(dir, "held")]).exited).toBe(0);
    const held = new Promise<void>((r) => createReadStream(join(dir, "held")).on("close", () => r()).resume());
    const run = Bun.spawn(["setsid", "-w", "sh", "-c", 'sh -c "$1" | { while IFS= read -r line; do [ "$line" = started ] && break; done; }', "ssh", installerRun("v0.5.1", url)], { stdout: "ignore", stderr: "ignore" });
    cleanups.push(() => run.kill());
    await held;
    await run.exited;
  }, 20_000);

  it.each([
    ["while still downloading", false],
    ["just before download ends", true],
  ] as const)("starts no installer when nobody reads (%s)", async (_label, closeBeforeEnd) => {
    const dir = tracker.make("ovis-installer-"), pipe = join(dir, "install.sh");
    expect(await Bun.spawn(["mkfifo", pipe]).exited).toBe(0);
    const script = "#!/bin/sh\necho ran > " + join(dir, "ran") + "\n";
    let download: ReturnType<typeof createWriteStream> | undefined;
    let argv: string[];
    if (closeBeforeEnd) {
      const source = join(dir, "source.sh");
      writeFileSync(source, script);
      argv = ["setsid", "-w", "sh", "-c", 'sh -c "$1" | { IFS= read -r line; exec 0<&-; cat "$2" > "$3"; }', "ssh", installerRun("v0.5.1", "file://" + pipe), source, pipe];
    } else {
      download = createWriteStream(pipe).on("error", () => {});
      download.write(script);
      argv = ["setsid", "-w", "sh", "-c", 'sh -c "$1" | { IFS= read -r line; }', "ssh", installerRun("v0.5.1", "file://" + pipe)];
    }
    const run = Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" });
    cleanups.push(() => run.kill());
    await run.exited;
    download?.end();
    expect(existsSync(join(dir, "ran"))).toBe(false);
  }, 20_000);
});

describe.skipIf(!existsSync("/proc/self/environ") || !Bun.which("setsid"))("starting a stopped server again as it was", () => {
  const UP = 'console.log("up"); setInterval(() => {}, 1000);';
  const shell = async (script: string, env: Record<string, string>) => {
    const run = Bun.spawn(["sh", "-c", script], { env: { PATH: process.env.PATH!, ...env }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    return out.trim();
  };
  const spawnReady = async (argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
    const s = Bun.spawn(argv, { ...opts, stdout: "pipe", stderr: "ignore" });
    cleanups.push(() => s.kill());
    await s.stdout.getReader().read();
    return s;
  };
  const capturePid = async (pid: number, env: Record<string, string>) => shell(captureServer(pid, await shell(processIdentity(pid), {})), env);

  it("copies a server's program, arguments, folder and environment before it is stopped, and starts it again exactly so", async () => {
    const dir = tracker.make("ovis-server-"), home = join(dir, "home"), work = join(dir, "work\n"), mark = join(dir, "mark");
    mkdirSync(home); mkdirSync(work); mkdirSync(join(dir, "x=y"));
    let bun = join(dir, "x=y", "bun");
    try { linkSync(process.execPath, bun); } catch { bun = process.execPath; }
    const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home, OVIS_TOKEN: "tok'en with space", MARK: mark, PORT: String(await freePort()) };
    for (let i = 0; i < 60; i++) env[`OVIS_PAD_${i}`] = "x".repeat(4000);
    const server = await spawnReady([bun, "-e", 'require("node:fs").writeFileSync(process.env.MARK, [process.pid, process.env.OVIS_TOKEN, process.cwd()].join("|")); console.log("up"); setInterval(() => {}, 1000);', "--flag=value"], { cwd: work, env });
    const before = { environ: readFileSync(join("/proc", String(server.pid), "environ")), cmdline: readFileSync(join("/proc", String(server.pid), "cmdline")) };
    const saved = await capturePid(server.pid, { HOME: home, TMPDIR: dir });
    expect(saved).toMatch(SAVED_SERVER);
    expect(statSync(saved).mode & 0o777).toBe(0o700);
    server.kill(); await server.exited;
    rmSync(mark);
    expect(await Bun.spawn(["mkfifo", mark]).exited).toBe(0);
    const told = new Promise<string>((r) => { let said = ""; createReadStream(mark).on("data", (c) => { said += c; }).on("close", () => r(said)); });
    const pid = (await shell(restoreServer(saved), { HOME: home, XDG_STATE_HOME: join(dir, "state") })).split(" ")[0]!;
    cleanups.push(() => { try { process.kill(Number(pid)); } catch {} });
    expect((await told).split("|")).toEqual([pid, "tok'en with space", realpathSync(work)]);
    expect(readFileSync(join("/proc", pid, "environ"))).toEqual(before.environ);
    expect(readFileSync(join("/proc", pid, "cmdline"))).toEqual(before.cmdline);
    expect(existsSync(saved)).toBe(false);
    expect(statSync(join(dir, "state", "ovis", "restored-server.log")).mode & 0o077).toBe(0);
  });

  it("says no faithful copy can be made where its environment cannot be read, its program is deleted, or a byte would not survive", async () => {
    const dir = tracker.make("ovis-server-");
    expect(await shell(captureServer(2 ** 22 + 1, "Sun Nov  8 08:00:00 2026 1000"), { TMPDIR: dir })).toBe("changed");
    const latin = await spawnReady(["sh", "-c", `exec env OVIS_ODD="$(printf '\\377')" "${process.execPath}" -e '${UP}'`]);
    expect(await shell(captureServer(latin.pid, "another process"), { TMPDIR: dir })).toBe("changed");
    expect(await capturePid(latin.pid, { TMPDIR: dir })).toBe("unfaithful");
    const program = join(dir, "bun-copy");
    copyFileSync(process.execPath, program); chmodSync(program, 0o755);
    const orphan = await spawnReady([program, "-e", UP]);
    rmSync(program);
    expect(await capturePid(orphan.pid, { TMPDIR: dir })).toBe("unfaithful");
    const gone = join(dir, "gone");
    mkdirSync(gone);
    const homeless = await spawnReady([process.execPath, "-e", UP], { cwd: gone });
    rmSync(gone, { recursive: true });
    expect(await capturePid(homeless.pid, { TMPDIR: dir })).toBe("unfaithful");
    expect(readdirSync(dir).filter((n) => n.startsWith("ovis-restore."))).toEqual([]);
  });

  it("handles taken addresses, private logs, symlink rejection, and unusable bind addresses", async () => {
    const dir = tracker.make("ovis-server-"), home = join(dir, "home"), state = join(dir, "state"), mark = join(dir, "mark");
    mkdirSync(home);
    const port = await freePort();
    const copy = async () => {
      const s = await spawnReady([process.execPath, "-e", 'require("node:fs").appendFileSync(process.env.MARK, "x"); console.log("up"); setInterval(() => {}, 1000);'], { cwd: dir, env: { PATH: process.env.PATH!, HOME: home, MARK: mark, PORT: String(port) } });
      const saved = await capturePid(s.pid, { HOME: home, TMPDIR: dir });
      s.kill(); await s.exited;
      return saved;
    };
    const taken = await copy();
    const replacement = listenOn(() => {});
    await new Promise<void>((r) => replacement.listen(port, "127.0.0.1", () => r()));
    try { expect(await shell(restoreServer(taken), { HOME: home, XDG_STATE_HOME: state })).toBe("taken"); } finally { replacement.close(); }
    expect(existsSync(taken)).toBe(false);
    expect(readFileSync(mark, "utf8")).toBe("x");
    const logPath = join(state, "ovis", "restored-server.log");
    mkdirSync(join(state, "ovis"), { recursive: true });
    writeFileSync(logPath, "", { mode: 0o644 });
    const pid = (await shell(restoreServer(await copy()), { HOME: home, XDG_STATE_HOME: state })).split(" ")[0]!;
    cleanups.push(() => { try { process.kill(Number(pid)); } catch {} });
    expect(statSync(logPath).mode & 0o777).toBe(0o600);
    process.kill(Number(pid));
    rmSync(logPath);
    symlinkSync(join(dir, "elsewhere"), logPath);
    const linked = Bun.spawn(["sh", "-c", restoreServer(await copy())], { env: { PATH: process.env.PATH!, HOME: home, XDG_STATE_HOME: state }, stdout: "pipe", stderr: "ignore" });
    expect(await linked.exited).not.toBe(0);
    expect(existsSync(join(dir, "elsewhere"))).toBe(false);

    const badHost = await spawnReady([process.execPath, "-e", UP], { cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, HOST: "192.0.2.1", PORT: String(await freePort()) } });
    const badSaved = await capturePid(badHost.pid, { HOME: dir, TMPDIR: dir });
    badHost.kill(); await badHost.exited;
    const run = Bun.spawn(["sh", "-c", restoreServer(badSaved)], { env: { PATH: process.env.PATH!, HOME: dir, XDG_STATE_HOME: join(dir, "state2") }, stdout: "pipe", stderr: "pipe" });
    const [said, why, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect([said.trim(), code]).toEqual(["", 1]);
    expect(why).toContain("cannot be used");
    expect(existsSync(badSaved)).toBe(false);
  });

  it("verifies processIdentity, birth matching, registration timing, non-loopback port probing, and zombie/ps handling", async () => {
    const dir = tracker.make("ovis-server-");
    const server = await spawnReady([process.execPath, "-e", UP]);
    const stat = readFileSync(join("/proc", String(server.pid), "stat"), "utf8");
    const ticks = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
    const identity = await shell(processIdentity(server.pid), {});
    expect(identity).toBe(`${ticks} ${process.getuid!()}`);
    const lost = Bun.spawn(["sh", "-c", 'sh -c "$1" | true', "ssh", captureServer(server.pid, identity)], { env: { PATH: process.env.PATH!, TMPDIR: dir }, stdout: "ignore", stderr: "ignore" });
    await lost.exited;
    expect(readdirSync(dir).filter((n) => n.startsWith("ovis-restore."))).toEqual([]);

    const reading = readProcessBirth(server.pid);
    if (reading.state !== "identified") throw new Error("no birth here");
    expect(await shell(`${bornAs(server.pid, reading.birth)} && echo born || true`, {})).toBe("born");
    expect(await shell(`${bornAs(server.pid, { ...reading.birth, value: reading.birth.value + "0" })} && echo born || true`, {})).toBe("");

    const home = tracker.make("ovis-registry-"), bridges = join(home, ".config", "herdr-web-ui", "bridges");
    mkdirSync(bridges, { recursive: true });
    const token = "c".repeat(64), file = join(bridges, createHash("sha256").update(SOCKET).digest("hex") + ".json");
    const check = () => shell(`${registeredAs(server.pid, { socket_path: SOCKET })} && echo before || true`, { HOME: home });
    writeFileSync(file, JSON.stringify({ pid: server.pid, token }));
    expect(await check()).toBe("before");
    writeFileSync(file, JSON.stringify({ pid: Number(`${server.pid}0`), token }));
    expect(await check()).toBe("");
    writeFileSync(file, JSON.stringify({ pid: server.pid, token }));
    const past = new Date(Date.now() - 600_000);
    utimesSync(file, past, past);
    expect(await check()).toBe("");
    utimesSync(file, new Date(), new Date());
    expect(await check()).toBe("before");
    expect(await shell(`${registeredAs(server.pid, { socket_path: SOCKET, birth: { platform: "linux", value: 7 } })} && echo before || true`, { HOME: home })).toBe("");
    rmSync(file);
    expect(await check()).toBe("");

    // Probes own PORT for 0.0.0.0 bind
    const port = await freePort(), relay = listenOn(() => {});
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => { relay.close(); });
    const registered = (relay.address() as { port: number }).port;
    const anyAddr = await spawnReady([process.execPath, "-e", UP], { cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, HOST: "0.0.0.0", PORT: String(port) } });
    const saved = await capturePid(anyAddr.pid, { HOME: dir, TMPDIR: dir });
    anyAddr.kill(); await anyAddr.exited;
    const said = await shell(restoreServer(saved, registered), { HOME: dir, XDG_STATE_HOME: join(dir, "state3") });
    const [rPid, birth] = said.split(" ");
    cleanups.push(() => { try { process.kill(Number(rPid)); } catch {} });
    expect(said).not.toBe("taken");
    expect(Number(rPid)).toBeGreaterThan(0);
    const rBirth = readProcessBirth(Number(rPid));
    expect(rBirth.state === "identified" ? rBirth.birth.value : null).toBe(birth!);

    // birthNow + runs/zombie/failing ps
    const selfBirth = readProcessBirth(process.pid);
    if (selfBirth.state !== "identified") throw new Error("no birth here");
    expect(await shell(birthNow(process.pid, "linux"), {})).toBe(selfBirth.birth.value);
    expect(await shell(birthNow(process.pid, "darwin"), {})).toBe("");
    expect(await shell(birthNow(2 ** 22 + 1, "linux"), {})).toBe("");
    expect(await shell(`${runs(process.pid)} && echo runs || echo ended`, {})).toBe("runs");
    expect(await shell(`${runs(2 ** 22 + 1)} && echo runs || echo ended`, {})).toBe("ended");
    const zombie = Bun.spawn(["sh", "-c", "sleep 0.05 & exec sleep 30"], { stdout: "ignore" });
    cleanups.push(() => zombie.kill());
    const child = Number((await shell(`for i in $(seq 1 100); do c=$(pgrep -P ${zombie.pid} sleep | head -n 1); case "$(ps -o stat= -p "$c" 2>/dev/null)" in *Z*) echo $c; exit 0;; esac; sleep 0.05; done; echo 0`, {})).trim());
    if (child > 0) expect(await shell(`${runs(child)} && echo runs || echo ended`, {})).toBe("ended");
    const psDir = tracker.make("ovis-ps-");
    writeFileSync(join(psDir, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(await shell(`${runs(process.pid)} && echo runs || echo ended`, { PATH: `${psDir}:${process.env.PATH}` })).toBe("runs");
  });
});
