import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireOwnerDirectory, guardLibrary, guardPath, OwnerGuardReleaseFailed, OwnerGuardUnavailable, withOwnerGuard } from "./owner-guard.ts";
import { parseOwnerRecord, readProcessBirth } from "./process-owner.ts";
import { tempTracker } from "./server-test-helpers.ts";

const windows = process.platform === "win32";
const ERRORS = { running: "already running", starting: "another start" };
const MODULE = pathToFileURL(join(import.meta.dir, "owner-guard.ts")).href;
const FIXTURE = `
import { readFileSync, readSync, statSync, writeSync } from "node:fs";
const [module, lock, gateList = "", library = ""] = process.argv.slice(2);
const { acquireOwnerDirectory, guardLibrary } = await import(module);
if (library) guardLibrary.path = library;
const gates = new Set(gateList.split(",").filter(Boolean));
let session = null;
if (process.platform === "win32") {
  const { dlopen } = await import("bun:ffi");
  const kernel = dlopen("kernel32.dll", { ProcessIdToSessionId: { args: ["u32", "ptr"], returns: "i32" } });
  const id = new Uint32Array(1);
  if (kernel.symbols.ProcessIdToSessionId(process.pid, id)) session = id[0];
}
const emit = (event, extra = {}) => writeSync(1, JSON.stringify({ event, pid: process.pid, session, ...extra }) + "\\n");
const wait = (gate) => { if (!gates.has(gate)) return; const one = Buffer.alloc(1); while (readSync(0, one, 0, 1, null) === 1 && one[0] !== 10); };
const owner = () => { try { return JSON.parse(readFileSync(lock + "/owner.json", "utf8")); } catch { return null; } };
emit("started");
try {
  const lease = acquireOwnerDirectory(lock, { running: "already running", starting: "another start" }, {
    observed() { emit("observed"); wait("observed"); emit("acquiring"); },
    locked() { const guard = statSync(lock + ".guard"); emit("locked", { owner: owner(), guard: guard.dev + ":" + guard.ino }); },
    validated() { emit("validated"); wait("validated"); },
    staged(staging) { emit("staged", { staging }); wait("staged"); },
  });
  emit("published", { record: lease.record });
  wait("published");
  if (gates.has("release")) { lease.release(); emit("released"); }
} catch (error) { emit("refused", { message: error.message }); process.exitCode = 3; }
`;

const earlierBirth = {
  platform: process.platform,
  value: process.platform === "linux" ? `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:1` : process.platform === "darwin" ? "Thu Jan 1 00:00:00 1970" : "1",
};
type Event = { event: string; pid: number; session: number | null; [key: string]: unknown };

function within<T>(promise: Promise<T>, what: string, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

class Events {
  readonly seen: Event[] = [];
  private waiters: { name: string; resolve(event: Event): void }[] = [];
  private buffer = "";
  private finished = Promise.withResolvers<void>();
  readonly ended = this.finished.promise;
  constructor(readonly label: string, private readonly send: (text: string) => void) {}
  feed(text: string) {
    this.buffer += text;
    for (let at = this.buffer.indexOf("\n"); at >= 0; at = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      const event = JSON.parse(line) as Event;
      this.seen.push(event);
      for (const w of this.waiters.filter((e) => e.name === event.event)) w.resolve(event);
      this.waiters = this.waiters.filter((e) => e.name !== event.event);
    }
  }
  end() { this.finished.resolve(); }
  next(name: string): Promise<Event> {
    const found = this.seen.find((e) => e.event === name);
    if (found) return Promise.resolve(found);
    const arrived = new Promise<Event>((resolve) => this.waiters.push({ name, resolve }));
    const ended = this.ended.then(() => this.seen.find((e) => e.event === name) ?? Promise.reject(new Error(`${this.label} ended before "${name}": ${JSON.stringify(this.seen)} ${this.detail()}`)));
    return within(Promise.race([arrived, ended]), `"${name}" from ${this.label}`);
  }
  has(name: string) { return this.seen.some((e) => e.event === name); }
  detail() { return ""; }
  release() { this.send("\n"); }
}

class Starter extends Events {
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  stderr = "";
  constructor(label: string, lock: string, gates: string[], library = "") {
    const proc = Bun.spawn([process.execPath, fixture, MODULE, lock, gates.join(","), library], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
    super(label, (text) => { proc.stdin.write(text); proc.stdin.flush(); });
    this.proc = proc;
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) this.feed(decoder.decode(chunk, { stream: true }));
      this.stderr = await new Response(proc.stderr).text();
      this.end();
    })();
    starters.push(this);
  }
  override detail() { return this.stderr; }
  async kill() {
    if (windows) Bun.spawnSync(["taskkill", "/PID", String(this.proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    else this.proc.kill("SIGKILL");
    await this.proc.exited;
  }
  async close() {
    try { this.proc.stdin.end(); } catch { /* already closed */ }
    await this.proc.exited; await this.ended;
  }
}

const temps = tempTracker("owner-guard-");
let root = "", fixture = "", starters: Starter[] = [], others: Bun.Subprocess<"pipe", "ignore", "ignore">[] = [];
beforeEach(() => { root = temps.make(); fixture = join(root, "starter.ts"); writeFileSync(fixture, FIXTURE); });
afterEach(async () => {
  for (const s of starters.splice(0)) await s.close();
  for (const o of others.splice(0)) { o.stdin.end(); await o.exited; }
  temps.cleanup();
});

const unrelated = () => { const o = Bun.spawn([process.execPath, "-e", "for await (const _ of console) break;"], { stdin: "pipe", stdout: "ignore", stderr: "ignore", windowsHide: true }); others.push(o); return o; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const ownerOf = (lock: string) => parseOwnerRecord(readFileSync(join(lock, "owner.json"), "utf8"));
const identity = (path: string) => { const s = statSync(path); return `${s.dev}:${s.ino}`; };
const staging = (dir: string) => readdirSync(dir).filter((name) => name.includes(".tmp-"));
const refusing = (pid: number) => {
  const kill = process.kill.bind(process);
  return spyOn(process, "kill").mockImplementation(((t: number, sig?: NodeJS.Signals | number) => {
    if (t === pid) throw Object.assign(new Error(`kill ${t} EPERM`), { code: "EPERM" });
    return kill(t, sig);
  }) as typeof process.kill);
};
function staleLock(lock: string, pid: number, record: Record<string, unknown> = { pid, generation: "crashed-owner", birth: earlierBirth }) {
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), String(pid));
  writeFileSync(join(lock, "owner.json"), JSON.stringify(record));
}
async function waitAcquiring(starter: Events) {
  await starter.next("observed");
  starter.release();
  await starter.next("acquiring");
  expect(starter.has("locked")).toBe(false);
}
async function contend(lock: string, alias: string) {
  const holder = new Starter("holder", lock, ["validated", "published"]);
  const held = await holder.next("locked");
  await holder.next("validated");
  const rival = new Starter(`rival via ${alias}`, alias, ["observed"]);
  await waitAcquiring(rival);
  holder.release();
  const [published, seen, refused] = await Promise.all([holder.next("published"), rival.next("locked"), rival.next("refused")]);
  expect([seen["guard"], seen["owner"]]).toEqual([held["guard"], published["record"]]);
  expect(String(refused["message"])).toStartWith("another start");
  await Promise.all([holder.close(), rival.close()]);
}

describe("owner guard", () => {
  it("reclaims stale/empty/EPERM locks, preserves live/legacy/unknown owners, and fails closed without guard library or on symlink", () => {
    const other = unrelated(), lock = join(root, "supervisor.lock");
    staleLock(lock, other.pid);
    const lease = acquireOwnerDirectory(lock, ERRORS);
    expect([ownerOf(lock), readFileSync(join(lock, "pid"), "utf8"), alive(other.pid)]).toEqual([lease.record, String(process.pid), true]);
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`already running (lock ${lock}, owner pid ${process.pid} generation ${lease.record.generation})`);
    lease.release();
    expect([existsSync(lock), existsSync(guardPath(lock))]).toEqual([false, true]);

    // EPERM-refused PID
    staleLock(lock, other.pid);
    const reading = readProcessBirth(other.pid);
    if (reading.state !== "identified") throw new Error(`no birth for ${other.pid}`);
    const refused = refusing(other.pid);
    try {
      const lease2 = acquireOwnerDirectory(lock, ERRORS);
      expect(ownerOf(lock)).toEqual(lease2.record);
      lease2.release();
      staleLock(lock, other.pid, { pid: other.pid, generation: "refused-owner", birth: reading.birth });
      expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`already running (lock ${lock}, owner pid ${other.pid} generation refused-owner)`);
    } finally { refused.mockRestore(); }
    rmSync(lock, { recursive: true });

    // Legacy pid-only, corrupt owner.json, unknown pid, empty dir, generation mismatch release
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(other.pid));
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`already running (lock ${lock}, owner pid ${other.pid})`);
    writeFileSync(join(lock, "owner.json"), "{");
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`already running (lock ${lock}, owner pid ${other.pid})`);
    writeFileSync(join(lock, "pid"), "not a pid");
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow("unknown owner");
    expect(readFileSync(join(lock, "pid"), "utf8")).toBe("not a pid");
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    const reclaimed = acquireOwnerDirectory(lock, ERRORS);
    expect(ownerOf(lock)).toEqual(reclaimed.record);
    const later = JSON.stringify({ ...reclaimed.record, generation: "later-owner" });
    writeFileSync(join(lock, "owner.json"), later);
    reclaimed.release();
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(later);
    rmSync(lock, { recursive: true });
    acquireOwnerDirectory(lock, ERRORS).release();
    expect(existsSync(lock)).toBe(false);

    // Missing guard library fails closed without mutating lock; symlinked guard fails closed on POSIX
    staleLock(lock, other.pid);
    const before = { directory: identity(lock), owner: readFileSync(join(lock, "owner.json"), "utf8") }, original = guardLibrary.path;
    guardLibrary.path = join(root, "missing-libc.so.6");
    try {
      let ran = false, locked = false;
      expect(() => withOwnerGuard(lock, () => { ran = true; })).toThrow(OwnerGuardUnavailable);
      expect(() => acquireOwnerDirectory(lock, ERRORS, { locked() { locked = true; } })).toThrow(`another start (lock ${lock}, owner pid ${other.pid} generation crashed-owner; the file lock could not be loaded`);
      expect([ran, locked]).toEqual([false, false]);
    } finally { guardLibrary.path = original; }
    expect([{ directory: identity(lock), owner: readFileSync(join(lock, "owner.json"), "utf8") }, staging(root), alive(other.pid)]).toEqual([before, [], true]);

    if (!windows) {
      const linkLock = join(root, "links", "usage-logins.json"), outside = join(root, "outside-guard");
      mkdirSync(join(root, "links"));
      symlinkSync(outside, guardPath(linkLock));
      let ran = false;
      expect(() => withOwnerGuard(linkLock, () => { ran = true; })).toThrow(OwnerGuardUnavailable);
      expect([ran, existsSync(outside)]).toEqual([false, false]);
    }
  });

  it.skipIf(!windows)("reclaims System and birth-less Windows locks when PID birth is newer", () => {
    const lock = join(root, "supervisor.lock"), oldTime = new Date("2001-01-01T00:00:00Z");
    staleLock(lock, 4);
    acquireOwnerDirectory(lock, ERRORS).release();
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "4");
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`already running (lock ${lock}, owner pid 4)`);
    utimesSync(join(lock, "pid"), oldTime, oldTime);
    acquireOwnerDirectory(lock, ERRORS).release();
    expect(existsSync(lock)).toBe(false);

    const other = unrelated();
    staleLock(lock, other.pid, { pid: other.pid, generation: "birthless-owner" });
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`already running (lock ${lock}, owner pid ${other.pid} generation birthless-owner)`);
    utimesSync(join(lock, "pid"), oldTime, oldTime);
    const lease = acquireOwnerDirectory(lock, ERRORS);
    expect([ownerOf(lock), alive(other.pid)]).toEqual([lease.record, true]);
    lease.release();
  });

  it("serializes competing reclaimers, releases on holder kill, and publishes complete owner dirs", async () => {
    const other = unrelated(), lock = join(root, "supervisor.lock");
    staleLock(lock, other.pid);
    const a = new Starter("A", lock, ["observed"]), b = new Starter("B", lock, ["observed", "validated", "published"]);
    await Promise.all([a.next("observed"), b.next("observed")]);
    b.release(); await b.next("validated");
    a.release(); await a.next("acquiring");
    expect(a.has("locked")).toBe(false);
    b.release();
    const [published, refused, aLocked] = await Promise.all([b.next("published"), a.next("refused"), a.next("locked")]);
    expect([aLocked["owner"], refused["message"], a.has("validated"), ownerOf(lock), staging(root)]).toEqual([
      published["record"], `another start (lock ${lock}, owner pid ${b.proc.pid} generation ${(published["record"] as { generation: string }).generation})`, false, published["record"], [],
    ]);
    await Promise.all([a.close(), b.close()]);

    // Kill holder mid-validation
    rmSync(lock, { recursive: true }); staleLock(lock, other.pid);
    const holder = new Starter("holder", lock, ["validated"]);
    await holder.next("validated");
    const guard = identity(guardPath(lock)), waiter = new Starter("waiter", lock, ["observed"]);
    await waitAcquiring(waiter);
    await holder.kill();
    const pub2 = await waiter.next("published");
    expect([ownerOf(lock), identity(guardPath(lock)), staging(root)]).toEqual([pub2["record"] as never, guard, []]);
    await waiter.close();

    // Kill holder while staged
    rmSync(lock, { recursive: true }); staleLock(lock, other.pid);
    const fixtureOwner = readFileSync(join(lock, "owner.json"), "utf8");
    const dying = new Starter("dying", lock, ["staged"]);
    const staged = String((await dying.next("staged"))["staging"]);
    expect([readFileSync(join(lock, "owner.json"), "utf8"), parseOwnerRecord(readFileSync(join(staged, "owner.json"), "utf8"))?.pid, readFileSync(join(staged, "pid"), "utf8")]).toEqual([fixtureOwner, dying.proc.pid, String(dying.proc.pid)]);
    await dying.kill();
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(fixtureOwner);
    const next = new Starter("next", lock, ["staged"]);
    const nextStaged = String((await next.next("staged"))["staging"]);
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(fixtureOwner);
    next.release();
    const pub3 = await next.next("published");
    expect([ownerOf(lock), readFileSync(join(lock, "pid"), "utf8"), existsSync(nextStaged), alive(other.pid)]).toEqual([pub3["record"] as never, String(next.proc.pid), false, true]);
  }, 60_000);

  it.skipIf(windows)("contends through another spelling of the same path", async () => {
    const other = unrelated();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    const lock = join(root, "real", "supervisor.lock");
    staleLock(lock, other.pid);
    await contend(lock, join(root, "alias", "supervisor.lock"));
  }, 60_000);

  it.skipIf(!windows)("contends through a junction, another letter case and the 8.3 name", async () => {
    const other = unrelated(), real = join(root, "long-directory-name-for-alias"), lock = join(real, "supervisor.lock"), junction = join(root, "junction");
    mkdirSync(real);
    expect(Bun.spawnSync(["cmd", "/d", "/c", "mklink", "/J", junction, real], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    const short = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${real.replaceAll("'", "''")}').ShortPath`], { stdout: "pipe", windowsHide: true }).stdout.toString().trim();
    const aliases = [join(junction, "supervisor.lock"), lock.toUpperCase(), ...(short && short.toLowerCase() !== real.toLowerCase() ? [join(short, "supervisor.lock")] : [])];
    for (const alias of aliases) { rmSync(lock, { recursive: true, force: true }); staleLock(lock, other.pid); await contend(lock, alias); }
  }, 60_000);

  it.skipIf(!windows)("serializes interactive and SSH session reclaimers", async () => {
    const crashed = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    await crashed.exited;
    const other = unrelated(), lock = join(root, "supervisor.lock"), relay = join(root, "relay.ts");
    staleLock(lock, crashed.pid);
    writeFileSync(relay, `
      const [port, ...args] = process.argv.slice(2);
      const child = Bun.spawn([process.execPath, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: Number(port), socket: {
        data(_s, data) { child.stdin.write(data); child.stdin.flush(); }, close() { try { child.stdin.end(); } catch {} },
      } });
      for await (const chunk of child.stdout) socket.write(chunk);
      const stderr = await new Response(child.stderr).text();
      if (stderr.trim()) socket.write(JSON.stringify({ event: "stderr", pid: child.pid, session: null, text: stderr }) + "\\n");
      await child.exited; socket.end();
    `);
    const connected = Promise.withResolvers<Bun.Socket<undefined>>(), decoder = new TextDecoder();
    let relayed = false, ssh: Starter | null = null;
    const interactive = new Events("interactive", (text) => { void connected.promise.then((s) => s.write(text)); });
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: {
      open(s) { relayed = true; connected.resolve(s); }, data(_s, data) { interactive.feed(decoder.decode(data, { stream: true })); }, close() { interactive.end(); },
    } });
    const task = `herdr-owner-guard-${process.pid}-${Date.now()}`, command = join(root, "interactive.cmd");
    writeFileSync(command, `@"${process.execPath}" "${relay}" ${server.port} "${fixture}" "${MODULE}" "${lock}" observed,validated,published\r\n`);
    const user = Bun.spawnSync(["whoami"], { stdout: "pipe" }).stdout.toString().trim();
    const at = new Date(Date.now() + 60_000), time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    const schtasks = (...args: string[]) => {
      const r = Bun.spawnSync(["schtasks", ...args], { stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`schtasks ${args[0]} failed: ${r.stderr.toString().trim()}`);
    };
    try {
      schtasks("/Create", "/TN", task, "/SC", "ONCE", "/ST", time, "/RU", user, "/IT", "/TR", command, "/F");
      schtasks("/Run", "/TN", task);
      ssh = new Starter("ssh", lock.toUpperCase(), ["observed"]);
      const [mine, theirs] = await Promise.all([ssh.next("observed"), interactive.next("observed")]);
      expect(mine.session).not.toBe(theirs.session);
      interactive.release();
      const held = await interactive.next("locked");
      await interactive.next("validated");
      ssh.release(); await ssh.next("acquiring");
      expect(ssh.has("locked")).toBe(false);
      interactive.release();
      const [published, refused, seen] = await Promise.all([interactive.next("published"), ssh.next("refused"), ssh.next("locked")]);
      expect([seen["guard"], seen["owner"], ownerOf(lock)]).toEqual([held["guard"], published["record"], published["record"]]);
      expect(String(refused["message"])).toStartWith("another start");
    } finally {
      Bun.spawnSync(["schtasks", "/Delete", "/TN", task, "/F"], { stdout: "ignore", stderr: "ignore" });
      if (relayed) { void connected.promise.then((s) => s.end()); await within(interactive.ended, "the interactive starter to exit"); }
      await ssh?.close(); server.stop(true);
      expect(alive(other.pid)).toBe(true);
    }
  }, 60_000);
});

describe("owner guard native failures", () => {
  const LOCK_EX = 2, LOCK_UN = 8, EBADF = 9, ERROR_NOT_LOCKED = 158, ERROR_INVALID_HANDLE = 6, ERROR_LOCK_VIOLATION = 33;
  let closes = 0;
  function failing(...fail: ("lock" | "unlock" | "close")[]) {
    closes = 0;
    let code: number | null = null;
    if (windows) {
      guardLibrary.windows = (calls) => ({
        ...calls,
        LockFileEx: (...args: Parameters<typeof calls.LockFileEx>) => fail.includes("lock") ? (code = ERROR_LOCK_VIOLATION, 0) : calls.LockFileEx(...args),
        UnlockFileEx: (...args: Parameters<typeof calls.UnlockFileEx>) => { const ok = calls.UnlockFileEx(...args); return fail.includes("unlock") ? (code = ERROR_NOT_LOCKED, 0) : ok; },
        CloseHandle: (h: Parameters<typeof calls.CloseHandle>[0]) => { closes++; const ok = calls.CloseHandle(h); return fail.includes("close") ? (code = ERROR_INVALID_HANDLE, 0) : ok; },
        GetLastError: () => code ?? calls.GetLastError(),
      });
    } else {
      guardLibrary.posix = (calls) => ({
        flock: (fd, op) => ((op === LOCK_EX && fail.includes("lock")) || (op === LOCK_UN && fail.includes("unlock"))) ? (code = EBADF, -1) : calls.flock(fd, op),
        errno: () => code ?? calls.errno(),
        close: (fd) => { closes++; calls.close(fd); if (fail.includes("close")) throw Object.assign(new Error("input/output error"), { code: "EIO" }); },
      });
    }
  }
  const unlockFailed = windows ? `unlocking failed (error ${ERROR_NOT_LOCKED})` : `unlocking failed (errno ${EBADF})`;
  const closeFailed = windows ? `closing failed (error ${ERROR_INVALID_HANDLE})` : "closing failed (EIO)";
  const lockFailed = windows ? `could not be locked (error ${ERROR_LOCK_VIOLATION})` : `could not be locked (errno ${EBADF})`;
  afterEach(() => { delete guardLibrary.posix; delete guardLibrary.windows; });
  const free = (lock: string) => expect(withOwnerGuard(lock, () => "taken")).toBe("taken");

  it("reports unlock/close/lock failures, preserves callback errors, and logs failed directory release", () => {
    const lock = join(root, "supervisor.lock");
    for (const [fail, detail] of [[["unlock"], unlockFailed], [["unlock", "close"], `${unlockFailed}; ${closeFailed}`], [["close"], closeFailed]] as const) {
      failing(...fail);
      let ran = false;
      expect(() => withOwnerGuard(lock, () => { ran = true; return "result"; })).toThrow(new OwnerGuardReleaseFailed(`${guardPath(lock)} was not released cleanly: ${detail}`));
      expect([ran, closes]).toEqual([true, 1]);
      failing(); free(lock);
    }

    for (const fail of [["lock"], ["lock", "close"]] as const) {
      failing(...fail);
      let ran = false;
      const closing = fail.length === 2 ? `; closing it failed too (${windows ? `error ${ERROR_INVALID_HANDLE}` : "EIO"})` : "";
      expect(() => withOwnerGuard(lock, () => { ran = true; })).toThrow(new OwnerGuardUnavailable(`${guardPath(lock)} ${lockFailed}${closing}`));
      expect([ran, closes]).toEqual([false, 1]);
    }

    failing("unlock");
    const thrown = (() => { try { withOwnerGuard(lock, () => { throw new Error("callback failed"); }); } catch (e) { return e as Error; } })();
    expect(thrown).toBeInstanceOf(OwnerGuardReleaseFailed);
    expect([thrown?.message, (thrown?.cause as Error).message, closes]).toEqual([`${guardPath(lock)} was not released cleanly: ${unlockFailed}, after: callback failed`, "callback failed", 1]);

    const other = unrelated();
    staleLock(lock, other.pid);
    failing("unlock");
    expect(() => acquireOwnerDirectory(lock, ERRORS)).toThrow(`another start (lock ${lock}; ${guardPath(lock)} was not released cleanly: ${unlockFailed})`);
    expect([ownerOf(lock)?.pid, closes]).toEqual([process.pid, 1]);
    rmSync(lock, { recursive: true });
    failing();
    const lease = acquireOwnerDirectory(lock, ERRORS);
    failing("close");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    let message = "";
    try { lease.release(); message = String(logged.mock.calls[0]?.[0]); } finally { logged.mockRestore(); }
    expect([message, existsSync(lock), alive(other.pid)]).toEqual([`Releasing the startup lock ${lock} failed: ${guardPath(lock)} was not released cleanly: ${closeFailed}`, false, true]);
    failing(); free(lock);
  });
});
