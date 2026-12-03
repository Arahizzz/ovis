import { afterEach, expect, it, setSystemTime, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { coreSocket, plainSession } from "./core-socket.ts";
import { aclReader, discoverHc, findHc, harmlessGroups, herdrCoreFacts, macAclGrantsWrite, ownedByUser, privateGroup, PROBE_TIMEOUT_MS, trustRefusal } from "./discovery.ts";

const unix = process.platform !== "win32";
const setfacl = Bun.which("setfacl");
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.reverse()) fn();
  cleanups = [];
});

function scratch(): { root: string; log: string; unlock: (...paths: string[]) => void } {
  // under root's sticky /tmp: a candidate is run only when every folder above it is safe, which a
  // shared, group-writable TMPDIR need not be
  const root = mkdtempSync(join(unix ? "/tmp" : tmpdir(), "ovis-hc-discovery-"));
  const unlocked: string[] = [];
  cleanups.push(() => {
    for (const p of unlocked) try { chmodSync(p, 0o755); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  return { root, log: join(root, "argv.log"), unlock: (...paths) => unlocked.push(...paths) };
}

function mkExec(dir: string, name: string, content: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o755 });
  return path;
}

const script = (dir: string, name: string, body: string, log: string) =>
  mkExec(dir, name, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${body}\n`);
const fake = (dir: string, name: string, output: string, log: string, exit = 0) =>
  script(dir, name, `printf '%s\\n' '${output}'\nexit ${exit}`, log);
const planted = (dir: string, mode: number, marker: string) => {
  mkExec(dir, "hc", `#!/bin/sh\n: > '${marker}'\nprintf 'hc 0.1.99\\n'\n`);
  chmodSync(dir, mode);
};
const runs = (log: string): string[] => {
  try { return readFileSync(log, "utf8").split("\n").filter(Boolean); } catch { return []; }
};
const findIn = (root: string, env: Record<string, string>, extra: Partial<Parameters<typeof findHc>[0]> = {}) =>
  findHc({ env, home: root, loginShellPath: async () => null, usualDirs: [], ...extra });
const facl = (...args: string[]) => expect(Bun.spawnSync([setfacl!, ...args]).exitCode).toBe(0);
const writeConfig = (root: string, content: string) => {
  const config = join(root, "config");
  mkdirSync(join(config, "herdr-core"), { recursive: true });
  writeFileSync(join(config, "herdr-core", "config.toml"), content);
  return config;
};

it.skipIf(!unix)("looks in OVIS_HC_BIN, the usual places, the PATH, then the login shell's PATH", async () => {
  const { root, log } = scratch();
  const named = fake(join(root, "named"), "my-hc", "hc 0.1.20", log);
  const onPath = fake(join(root, "path"), "hc", "hc 0.1.19", log);
  const onLogin = fake(join(root, "login"), "hc", "hc 0.1.18", log);
  const usual = fake(join(root, "usual"), "hc", "hc 0.1.17", log);
  const look = (env: Record<string, string>, login: string | null) =>
    findIn(root, env, { loginShellPath: async () => login, usualDirs: [join(root, "usual")] });
  expect(await look({ OVIS_HC_BIN: named, PATH: join(root, "path") }, join(root, "login"))).toEqual({ bin: named, version: "0.1.20" });
  expect(await look({ PATH: join(root, "path") }, join(root, "login"))).toEqual({ bin: usual, version: "0.1.17" });
  rmSync(usual);
  expect(await look({ PATH: join(root, "path") }, join(root, "login"))).toEqual({ bin: onPath, version: "0.1.19" });
  expect(await look({ PATH: join(root, "empty") }, join(root, "login"))).toEqual({ bin: onLogin, version: "0.1.18" });
  expect(await look({ PATH: join(root, "empty") }, null)).toBeNull();
});

it.skipIf(!unix)("never runs an hc from a folder another account can write, earlier on the PATH", async () => {
  const { root, log, unlock } = scratch();
  const marker = join(root, "ran");
  for (const [dir, mode] of [["open", 0o777], ["others", 0o757], ["stickybin", 0o1777], ["open2", 0o777]] as const) {
    planted(join(root, dir), mode, marker);
    unlock(join(root, dir));
  }
  planted(join(root, "shared", "bin"), 0o755, marker);
  chmodSync(join(root, "shared"), 0o777);
  unlock(join(root, "shared"));
  mkdirSync(join(root, "linked"), { mode: 0o755 });
  symlinkSync(join(root, "open2", "hc"), join(root, "linked", "hc"));
  planted(join(root, "loose"), 0o755, marker);
  chmodSync(join(root, "loose", "hc"), 0o777);
  const real = fake(join(root, "real"), "hc", "hc 0.1.17", log);
  chmodSync(join(root, "real"), 0o755);
  const PATH = ["open", "others", "stickybin", "shared/bin", "linked", "loose", "real"].map((d) => join(root, d)).join(":");
  expect(await findIn(root, { PATH }, { loginShellPath: async () => PATH, usualDirs: [join(root, "open")] })).toEqual({ bin: real, version: "0.1.17" });
  expect(existsSync(marker)).toBe(false);
});

it.skipIf(!unix)("regression: a set OVIS_HC_BIN that fails is not swapped for another hc", async () => {
  const { root, log } = scratch();
  const broken = fake(join(root, "named"), "my-hc", "not hc", log);
  fake(join(root, "path"), "hc", "hc 0.1.19", log);
  fake(join(root, "usual"), "hc", "hc 0.1.17", log);
  const look = (OVIS_HC_BIN: string) => findIn(root, { OVIS_HC_BIN, PATH: join(root, "path") }, { loginShellPath: async () => join(root, "path"), usualDirs: [join(root, "usual")] });
  for (const named of [broken, join(root, "missing", "hc"), "no-such-hc"]) expect(await look(named)).toBeNull();
});

it.skipIf(!unix)("looks in the usual places when the app's own hc (OVIS_HC_BIN_BUNDLED) fails, and says which it used instead", async () => {
  const { root, log } = scratch();
  const broken = fake(join(root, "app"), "herdr-core", "not hc", log);
  const usual = fake(join(root, "usual"), "hc", "hc 0.1.17", log);
  const options = { env: { OVIS_HC_BIN: broken, OVIS_HC_BIN_BUNDLED: "1", PATH: join(root, "empty") }, home: root, usualDirs: [join(root, "usual")] };
  expect(await findHc({ ...options, loginShellPath: async () => null })).toEqual({ bin: usual, version: "0.1.17", insteadOf: broken });
  expect(runs(log)).toEqual(["--version", "--version"]);
  await discoverHc(options);
  expect(herdrCoreFacts()).toMatchObject({ version: "0.1.17", bundled_unused: true });
});

it.skipIf(!unix)("gives the app's own hc longer to answer --version than any other", async () => {
  const { root, log } = scratch();
  const own = fake(join(root, "app"), "herdr-core", "hc 0.1.17", log);
  const usual = fake(join(root, "usual"), "hc", "hc 0.1.17", log);
  const asked: [string, number][] = [];
  const version = async (bin: string, _env: unknown, timeoutMs: number) => { asked.push([bin, timeoutMs]); return bin === usual ? "0.1.17" : null; };
  const look = (env: Record<string, string>) => findIn(root, { ...env, OVIS_HC_BIN: own, PATH: join(root, "empty") }, { usualDirs: [join(root, "usual")], version });
  expect(await look({ OVIS_HC_BIN_BUNDLED: "1" })).toEqual({ bin: usual, version: "0.1.17", insteadOf: own });
  expect(asked.splice(0)).toEqual([[own, 10_000], [usual, 3_000]]);
  expect(await look({})).toBeNull();
  expect(asked).toEqual([[own, 3_000]]);
});

it.skipIf(!unix)("runs one in the user's own folder, through a sticky shared one and a link, and an explicit OVIS_HC_BIN anywhere", async () => {
  const { root, log, unlock } = scratch();
  mkdirSync(join(root, "sticky"), { mode: 0o755 });
  chmodSync(join(root, "sticky"), 0o1777);
  const mine = fake(join(root, "sticky", "mine"), "hc", "hc 0.1.17", log);
  chmodSync(join(root, "sticky", "mine"), 0o755);
  expect(await findIn(root, { PATH: join(root, "sticky", "mine") })).toEqual({ bin: mine, version: "0.1.17" });
  mkdirSync(join(root, "links"), { mode: 0o755 });
  symlinkSync(mine, join(root, "links", "herdr-core"));
  expect(await findIn(root, { PATH: join(root, "links") })).toEqual({ bin: join(root, "links", "herdr-core"), version: "0.1.17" });
  const named = fake(join(root, "open"), "my-hc", "hc 0.1.20", log);
  chmodSync(join(root, "open"), 0o777);
  unlock(join(root, "open"));
  expect(await findIn(root, { OVIS_HC_BIN: named, PATH: join(root, "links") })).toEqual({ bin: named, version: "0.1.20" });
  expect(await findIn(root, { OVIS_HC_BIN: "my-hc", PATH: join(root, "open") })).toBeNull();
  const later = fake(join(root, "later"), "my-hc", "hc 0.1.21", log);
  expect(await findIn(root, { OVIS_HC_BIN: "my-hc", PATH: [join(root, "open"), join(root, "later")].join(":") })).toEqual({ bin: later, version: "0.1.21" });
});

it("counts group write as harmless only in the user's own private group, known from local files alone", () => {
  const passwd = "root:x:0:0::/root:/bin/sh\nme:x:1000:1000::/home/me:/bin/sh\nyou:x:1001:100::/home/you:/bin/sh\n";
  const local = "passwd: files systemd\ngroup: files [SUCCESS=merge] systemd\n";
  const cases: [number, string, string, string, number | null][] = [
    [1000, "root:x:0:\nme:x:1000:\nusers:x:100:me,you\n", passwd, local, 1000],
    [1000, "me:x:1000:me\n", passwd, local, 1000],
    [1000, "me:x:1000:you\n", passwd, local, null],
    [1000, "staff:x:1000:\n", passwd, local, null],
    [1000, "me:x:1000:\n", passwd + "other:x:1002:1000::/:/bin/sh\n", local, null],
    [100, "users:x:100:\n", passwd, local, null],
    [1000, "", passwd, local, null],
    [1000, "me:x:1000:\n", passwd, "passwd: files systemd sss\ngroup: files systemd sss\n", null],
    [1000, "me:x:1000:\n", passwd, "group: files ldap\n", null],
    [1000, "me:x:1000:\n", "", local, null],
    [1000, "me:x:1000:\n", passwd, "passwd: files\n", null],
    [1000, "me:x:1000:\n", passwd, "", null],
    [1000, "me:x:1000:\n", passwd, "passwd: compat\ngroup: compat\n", null],
    [1000, "me:x:1000:\n", passwd, "passwd: files\ngroup: files\ninitgroups: files ldap\n", null],
  ];
  for (const [gid, group, pw, nss, expected] of cases) expect(privateGroup("me", gid, group, pw, nss)).toBe(expected);
});

it("trusts no root or admin group write but Homebrew's", () => {
  const linux = harmlessGroups("linux", () => 1000);
  expect([linux(1000, "/home/me/.local/bin"), linux(0, "/usr/local/bin"), linux(80, "/opt/homebrew/bin")]).toEqual([true, false, false]);
  const mac = harmlessGroups("darwin", () => null);
  expect([mac(80, "/opt/homebrew/bin"), mac(80, "/opt/homebrew"), mac(80, "/usr/local/bin"), mac(80, "/Users/me/bin"), mac(80, "/opt/homebrewx/bin"), mac(0, "/opt/homebrew/bin")])
    .toEqual([true, true, true, false, false, false]);
});

it("reads a macOS ACL that lets anybody but the user write", () => {
  const head = "drwxr-x---+ 75 me staff 2400 Nov  8 13:57 /Users/me\n";
  const cases: [string, boolean][] = [
    [" 0: group:everyone deny delete\n", false],
    [" 0: user:me allow add_file,delete_child\n", false],
    [" 0: group:everyone deny delete\n 1: user:you allow list,add_file\n", true],
    [" 0: group:staff inherited allow write,append\n", true],
    [" 0: group:staff allow list,search,readattr\n", false],
    [" 0: group:Domain Users allow add_file,delete_child\n", true],
    [" 0: group:Domain Users deny add_file\n", false],
    [" 0: something new: write\n", true],
    [" 0: user:me inherited allow write,append\n", false],
  ];
  for (const [entry, expected] of cases) expect(macAclGrantsWrite(head + entry, "me")).toBe(expected);
});

it.skipIf(process.platform !== "linux" || setfacl === null)("refuses a group-writable folder whose ACL lets another account write, even in a harmless group", () => {
  const { root, log } = scratch();
  const dir = join(root, "bin");
  const bin = fake(dir, "hc", "hc 0.1.17", log);
  chmodSync(dir, 0o775);
  const anyGroup = () => true;
  expect(ownedByUser(bin, anyGroup)).toBe(true);
  facl("-m", "u:nobody:r-x", dir);
  expect(ownedByUser(bin, anyGroup)).toBe(true);
  facl("-m", "u:nobody:rwx", dir);
  expect(ownedByUser(bin, anyGroup)).toBe(false);
  facl("-x", "u:nobody", "-m", "g:nogroup:rwx", dir);
  expect(ownedByUser(bin, (gid) => gid === process.getgid!())).toBe(false);
});

it.skipIf(process.platform !== "linux" || setfacl === null)("reads the owning group's write from the ACL when the group bits show its mask", () => {
  const { root, log } = scratch();
  const dir = join(root, "bin");
  const bin = fake(dir, "hc", "hc 0.1.17", log);
  chmodSync(dir, 0o755);
  facl("-m", `u:${process.getuid!()}:rwx`, dir);
  expect(statSync(dir).mode & 0o020).toBe(0o020);
  expect(ownedByUser(bin, () => false)).toBe(true);
  facl("-m", "g::rwx", dir);
  expect(ownedByUser(bin, () => false)).toBe(false);
});

it.skipIf(process.platform !== "linux" || setfacl === null)("leaves a folder's default ACL, which only shapes what is made later, to what is made", () => {
  const { root, log } = scratch();
  const dir = join(root, "bin");
  const bin = fake(dir, "hc", "hc 0.1.17", log);
  chmodSync(dir, 0o775);
  const ownGroup = (gid: number) => gid === process.getgid!();
  facl("-d", "-m", "u::rwx,g::r-x,o::r-x", dir);
  expect(ownedByUser(bin, ownGroup)).toBe(true);
  facl("-d", "-m", "u:nobody:rwx", dir);
  expect(ownedByUser(bin, ownGroup)).toBe(true);
  const later = fake(dir, "herdr-core", "hc 0.1.17", log);
  chmodSync(later, 0o775);
  expect(ownedByUser(later, ownGroup)).toBe(false);
});

it.skipIf(!unix)("keeps a macOS ACL read until the path changes, not shorter than a look for hc stands", () => {
  const { root } = scratch();
  const listing = "drwxr-xr-x+ 2 me staff 64 Nov  8 13:57 x\n 0: group:everyone deny delete\n";
  const reads = spyOn(Bun, "spawnSync").mockImplementation((() => ({ exitCode: 0, stdout: Buffer.from(listing) })) as unknown as typeof Bun.spawnSync);
  cleanups.push(() => { setSystemTime(); reads.mockRestore(); });
  const ask = () => aclReader({ platform: "darwin" }).grantsWrite(root, process.getuid!(), () => false);
  expect(ask()).toBe(false);
  expect(reads).toHaveBeenCalledTimes(1);
  setSystemTime(new Date(Date.now() + 2 * 60_000));
  expect(ask()).toBe(false);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(statSync(root).mode & 0o777).not.toBe(0o711);
  chmodSync(root, 0o711);
  expect(ask()).toBe(false);
  expect(reads).toHaveBeenCalledTimes(2);
});

it.skipIf(!unix)("reads a Linux ACL again once the path changes, within one reader", () => {
  const { root } = scratch();
  const listing = join(root, "listing");
  const getfacl = mkExec(root, "getfacl", `#!/bin/sh\ncat '${listing}'\n`);
  writeFileSync(listing, "user::rwx\ngroup::r-x\nmask::rwx\nother::r-x\n");
  const folder = join(root, "bin");
  mkdirSync(folder, { mode: 0o755 });
  const ask = () => aclReader({ platform: "linux", getfacl }).grantsWrite(folder, process.getuid!(), () => false);
  expect(ask()).toBe(false);
  writeFileSync(listing, "user::rwx\ngroup::rwx\nmask::rwx\nother::r-x\n");
  chmodSync(folder, 0o775);
  expect(ask()).toBe(true);
});

it.skipIf(!unix)("gives the probe a PATH nothing can be found in when no folder passes the check, not one an account could create", async () => {
  const { root } = scratch();
  const seenPath = join(root, "path.seen");
  const named = mkExec(join(root, "named"), "hc", `#!/bin/sh\nprintf '%s' "$PATH" > '${seenPath}'\nprintf 'hc 0.1.17\\n'\n`);
  const uid = spyOn(process, "getuid").mockReturnValue(undefined as unknown as number);
  cleanups.push(() => uid.mockRestore());
  expect((await findIn(root, { OVIS_HC_BIN: named, PATH: "/usr/bin:/bin" }))?.version).toBe("0.1.17");
  for (const dir of readFileSync(seenPath, "utf8").split(":")) expect(statSync(dir).isDirectory()).toBe(false);
});

it.skipIf(process.platform !== "linux" || setfacl === null)("without getfacl, trusts a group-writable private folder that has no ACL, and refuses one that has", async () => {
  const { root, log } = scratch();
  const dir = join(root, "bin");
  const bin = fake(dir, "hc", "hc 0.1.17", log);
  chmodSync(dir, 0o775);
  const ownGroup = (gid: number) => gid === process.getgid!();
  const check = () => ownedByUser(bin, ownGroup, false, aclReader({ platform: "linux", getfacl: null }));
  expect(check()).toBe(true);
  facl("-m", "u:nobody:r-x", dir);
  expect(check()).toBe(false);
  facl("-b", dir);
  expect(check()).toBe(true);
});

it.skipIf(process.platform !== "linux")("on Windows runs only an hc inside the user's profile, never one a folder like C:\\tools holds", async () => {
  const { root } = scratch();
  const [home, outside, marker] = [join(root, "home"), join(root, "tools"), join(root, "ran")];
  const plantExe = (dir: string, m: string) => { planted(dir, 0o755, m); writeFileSync(join(dir, "hc.exe"), readFileSync(join(dir, "hc")), { mode: 0o755 }); };
  plantExe(outside, marker);
  const win = (env: Record<string, string>, useHome = true) => findHc({ env, ...(useHome ? { home } : {}), platform: "win32", loginShellPath: async () => null, usualDirs: [] });
  mkdirSync(home, { mode: 0o755 });
  expect(await win({ PATH: outside })).toBeNull();
  expect(existsSync(marker)).toBe(false);
  symlinkSync(outside, join(home, "tools"));
  expect(await win({ PATH: join(home, "tools") })).toBeNull();
  expect(existsSync(marker)).toBe(false);
  plantExe(join(home, "scoop"), join(root, "ran-home"));
  expect((await win({ PATH: [outside, join(home, "scoop")].join(";") }))?.version).toBe("0.1.99");
  expect(existsSync(marker)).toBe(false);
  symlinkSync(join(home, "scoop"), join(root, "tools-link"));
  expect(await win({ PATH: join(root, "tools-link") })).toBeNull();
  expect((await win({ PATH: [outside, join(home, "scoop")].join(";"), OVIS_HC_BIN: "hc" }))?.bin).toBe(join(home, "scoop", "hc.exe"));
  expect(existsSync(marker)).toBe(false);
  expect(await win({ PATH: outside, HOME: outside }, false)).toBeNull();
  expect(existsSync(marker)).toBe(false);
});

it.skipIf(process.platform !== "linux")("on Windows keeps the real path it checked, so a link through a folder outside the profile cannot be repointed after the probe", async () => {
  const { root, unlock } = scratch();
  const home = join(root, "home");
  planted(join(home, "real"), 0o755, join(root, "ran-home"));
  const real = join(home, "real", "hc.exe");
  writeFileSync(real, readFileSync(join(home, "real", "hc")), { mode: 0o755 });
  mkdirSync(join(root, "shared"), { mode: 0o755 });
  symlinkSync(real, join(root, "shared", "hc.exe"));
  symlinkSync(join(root, "shared"), join(home, "tools"));
  chmodSync(join(root, "shared"), 0o777);
  unlock(join(root, "shared"));
  expect(await findIn(home, { PATH: join(home, "tools") }, { platform: "win32" })).toEqual({ bin: realpathSync(real), version: "0.1.99" });
});

it.skipIf(!unix)("says which entry a refused candidate fails on, and which rule", () => {
  const { root, log } = scratch();
  const dir = join(root, "bin");
  const bin = fake(dir, "hc", "hc 0.1.17", log);
  chmodSync(dir, 0o775);
  const gid = statSync(dir).gid;
  expect(trustRefusal(bin, () => false)).toBe(`${dir} is group-writable by gid ${gid}, not trusted as your own private group (it has other members, or /etc/nsswitch.conf reads accounts from more than files and systemd, as sss does)`);
  chmodSync(dir, 0o755);
  chmodSync(bin, 0o757);
  expect(trustRefusal(bin, () => false)).toBe(`${bin} is writable by everyone`);
  chmodSync(bin, 0o755);
  expect(trustRefusal(bin, () => false)).toBeNull();
});

it.skipIf(!unix)("tells the caller each candidate it refuses", async () => {
  const { root, log, unlock } = scratch();
  planted(join(root, "open"), 0o777, join(root, "ran"));
  unlock(join(root, "open"));
  const real = fake(join(root, "real"), "hc", "hc 0.1.17", log);
  const refused: string[] = [];
  expect(await findIn(root, { PATH: [join(root, "open"), join(root, "real")].join(":") }, { onRefused: (bin, reason) => refused.push(`${bin}: ${reason}`) }))
    .toEqual({ bin: real, version: "0.1.17" });
  expect(refused).toEqual([`${join(root, "open", "hc")}: ${join(root, "open")} is writable by everyone`]);
});

it.skipIf(!unix)("gives the probe only absolute, checked PATH folders, never an empty PATH that would search the server's folder", async () => {
  const { root, unlock } = scratch();
  const seenPath = join(root, "path.seen");
  mkExec(join(root, "real"), "hc", `#!/bin/sh\nprintf '%s' "$PATH" > '${seenPath}'\nprintf 'hc 0.1.17\\n'\n`);
  expect((await findIn(root, { PATH: relative(process.cwd(), join(root, "real")) }))?.version).toBe("0.1.17");
  expect(readFileSync(seenPath, "utf8")).toBe(join(root, "real"));
  mkdirSync(join(root, "open"), { mode: 0o755 });
  chmodSync(join(root, "open"), 0o777);
  unlock(join(root, "open"));
  expect((await findIn(root, { PATH: join(root, "open") }, { usualDirs: [join(root, "real")] }))?.version).toBe("0.1.17");
  const given = readFileSync(seenPath, "utf8").split(":");
  expect(given.length).toBeGreaterThan(0);
  expect(given.every((dir) => isAbsolute(dir) && dir !== join(root, "open"))).toBe(true);
});

it.skipIf(!unix)("runs a candidate with only the PATH folders that pass the same check", async () => {
  const { root, log, unlock } = scratch();
  const marker = join(root, "ran");
  const real = script(join(root, "real"), "hc", "helper\nprintf 'hc 0.1.17\\n'", log);
  mkExec(join(root, "open"), "helper", `#!/bin/sh\n: > '${marker}'\n`);
  chmodSync(join(root, "open"), 0o777);
  unlock(join(root, "open"));
  expect(await findIn(root, { PATH: [join(root, "open"), join(root, "real")].join(":") })).toEqual({ bin: real, version: "0.1.17" });
  expect(existsSync(marker)).toBe(false);
});

it.skipIf(!unix)("asks --version in the environment given for it, and takes only which hc and where from the other", async () => {
  const { root, log } = scratch();
  const seen = join(root, "version-env");
  const named = script(join(root, "named"), "my-hc", `env > '${seen}'\necho 'hc 0.1.20'`, log);
  expect(await findIn(root, { OVIS_HC_BIN: named, PATH: "/usr/bin:/bin", OVIS_TOKEN: "secret" }, { versionEnv: { PATH: "/usr/bin:/bin", KEPT: "yes" } }))
    .toEqual({ bin: named, version: "0.1.20" });
  const names = readFileSync(seen, "utf8").split("\n").map((l) => l.split("=")[0]);
  expect(["OVIS_TOKEN", "OVIS_HC_BIN", "KEPT"].filter((n) => names.includes(n))).toEqual(["KEPT"]);
});

it.skipIf(!unix)("takes herdr-core before hc in the same folder, as the app does", async () => {
  const { root, log } = scratch();
  fake(join(root, "bin"), "hc", "hc 0.1.17", log);
  const core = fake(join(root, "bin"), "herdr-core", "hc 0.1.17", log);
  expect(await findIn(root, { PATH: join(root, "bin") })).toEqual({ bin: core, version: "0.1.17" });
});

it.skipIf(!unix)("passes over an hc that is not herdr-core's, and one that fails, for the next candidate", async () => {
  const { root, log } = scratch();
  fake(join(root, "wm"), "hc", "herbstclient 0.9.5", log);
  fake(join(root, "broken"), "hc", "hc 0.1.17", log, 1);
  const real = fake(join(root, "login"), "hc", "hc 0.1.17", log);
  expect(await findIn(root, { PATH: [join(root, "wm"), join(root, "broken")].join(":") }, { loginShellPath: async () => join(root, "login") }))
    .toEqual({ bin: real, version: "0.1.17" });
  expect(await findIn(root, { PATH: join(root, "wm") })).toBeNull();
});

it.skipIf(!unix)("never runs any hc command but --version: any other one can start a core", async () => {
  const { root, log } = scratch();
  fake(join(root, "wm"), "hc", "herbstclient 0.9.5", log);
  fake(join(root, "path"), "herdr-core", "hc 0.1.17", log);
  fake(join(root, "path"), "hc", "hc 0.1.17", log);
  await findIn(root, { PATH: [join(root, "wm"), join(root, "path")].join(":") });
  await findIn(root, { PATH: join(root, "wm") }, { loginShellPath: async () => join(root, "path"), usualDirs: [join(root, "path")] });
  expect(runs(log).length).toBeGreaterThan(0);
  expect(new Set(runs(log))).toEqual(new Set(["--version"]));
});

it("finds the core's socket the way hc does, and calls it running only when the file is there", () => {
  const { root } = scratch();
  const [home, run] = [join(root, "home"), join(root, "run")];
  const base = { home, platform: "linux" as NodeJS.Platform, userRuntimeDir: null };
  expect(coreSocket({ ...base, env: { XDG_RUNTIME_DIR: run, HC_SESSION: " work " } })).toEqual({ session: "work", path: join(run, "herdr-core", "work.sock"), running: false });
  expect(coreSocket({ ...base, env: {}, userRuntimeDir: run }).path).toBe(join(run, "herdr-core", "default.sock"));
  expect(coreSocket({ ...base, env: {} }).path).toBe(join(home, ".local", "state", "herdr-core", "default", "default.sock"));
  expect(coreSocket({ ...base, env: { XDG_STATE_HOME: join(root, "state"), HC_SESSION: "" } }).path).toBe(join(root, "state", "herdr-core", "default", "default.sock"));
  const config = writeConfig(root, `# hc\nsocket = "${join(root, "configured.sock")}"\n`);
  expect(coreSocket({ ...base, env: { XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: run } }).path).toBe(join(root, "configured.sock"));
  const chosen = join(root, "chosen.sock");
  writeFileSync(chosen, "");
  expect(coreSocket({ ...base, env: { HC_SOCKET: chosen, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: run } })).toEqual({ session: "default", path: chosen, running: true });
});

it.skipIf(!unix)("takes only output that starts with hc and a version, never a path or junk after a blank line", async () => {
  const { root, log } = scratch();
  script(join(root, "blank"), "hc", "printf '\\nhc 0.1.17\\n'", log);
  script(join(root, "path"), "hc", "printf 'hc /home/someone/bin\\n'", log);
  script(join(root, "real"), "hc", "printf 'hc 0.1.17-rc.1\\n'", log);
  expect(await findIn(root, { PATH: join(root, "blank") })).toBeNull();
  expect(await findIn(root, { PATH: join(root, "path") })).toBeNull();
  expect((await findIn(root, { PATH: join(root, "real") }))?.version).toBe("0.1.17-rc.1");
});

it.skipIf(!unix)("looks a bare OVIS_HC_BIN up on the PATH, before anything else there", async () => {
  const { root, log } = scratch();
  fake(join(root, "bin"), "herdr-core", "hc 0.1.16", log);
  const named = fake(join(root, "bin"), "my-hc", "hc 0.1.17", log);
  expect(await findIn(root, { OVIS_HC_BIN: "my-hc", PATH: join(root, "bin") })).toEqual({ bin: named, version: "0.1.17" });
});

it.skipIf(!unix)("does not wait on what a candidate left holding its output, and kills it", async () => {
  const { root, log } = scratch();
  const pidFile = join(root, "left.pid");
  script(join(root, "bin"), "hc", `/bin/sleep 30 & echo $! > '${pidFile}'\nprintf 'hc 0.1.17\\n'`, log);
  expect((await findIn(root, { PATH: join(root, "bin") }, { timeoutMs: 10_000 }))?.version).toBe("0.1.17");
  const left = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try { process.kill(left, 0); await Bun.sleep(20); } catch { alive = false; }
  }
  expect(alive).toBe(false);
});

it.skipIf(!unix)("passes over a candidate that does not answer in time", async () => {
  const { root, log } = scratch();
  script(join(root, "slow"), "hc", "exec /bin/sleep 30", log);
  const real = fake(join(root, "real"), "hc", "hc 0.1.17", log);
  expect(await findIn(root, { PATH: [join(root, "slow"), join(root, "real")].join(":") })).toEqual({ bin: real, version: "0.1.17" });
  expect(runs(log)).toEqual(["--version", "--version"]);
}, 3 * PROBE_TIMEOUT_MS);

it.skipIf(!unix)("waits for a candidate that closed its output to exit, within the time it is given", async () => {
  const { root, log } = scratch();
  const slow = script(join(root, "bin"), "hc", "printf 'hc 0.1.17\\n'\nexec 1>&-\n/bin/sleep 1", log);
  expect(await findIn(root, { PATH: join(root, "bin") }, { timeoutMs: 5_000 })).toEqual({ bin: slow, version: "0.1.17" });
});

it("reads the configured socket as TOML, escapes and all", () => {
  const { root } = scratch();
  const config = writeConfig(root, `socket = "${join(root, "core")}\\u002Dsock"\n[other]\nsocket = "no"\n`);
  expect(coreSocket({ env: { XDG_CONFIG_HOME: config }, home: root, platform: "linux", userRuntimeDir: null }).path).toBe(join(root, "core-sock"));
});

it("tells a session only when it is a plain name, as hc takes one", () => {
  expect([plainSession("default"), plainSession("work.2_a-b")]).toEqual(["default", "work.2_a-b"]);
  for (const name of ["/home/someone/private", "a\\b", "..", ".", "a b", ""]) expect(plainSession(name)).toBeNull();
});

it.skipIf(!unix)("looks for the Settings facts without running the login shell: its profile could start a core", async () => {
  const { root, log } = scratch();
  const shell = script(join(root, "shell"), "sh", `printf 'login\\n' >> '${join(root, "shell.log")}'`, log);
  const core = fake(join(root, "bin"), "herdr-core", "hc 0.1.17", log);
  expect(await discoverHc({ env: { SHELL: shell, PATH: join(root, "empty") }, home: root, usualDirs: [join(root, "bin")] })).toEqual({ bin: core, version: "0.1.17" });
  expect(runs(join(root, "shell.log"))).toEqual([]);
});

it.skipIf(!unix)("answers the hc it found as an absolute path, whatever folder the server runs in", async () => {
  const { root, log } = scratch();
  fake(join(root, "bin"), "hc", "hc 0.1.17", log);
  const found = await findIn(root, { PATH: relative(process.cwd(), join(root, "bin")) });
  expect(found?.bin).toBe(join(root, "bin", "hc"));
  expect(isAbsolute(found!.bin)).toBe(true);
});

it("takes no socket from a config.toml too big to be a config, so a health poll never reads it whole", () => {
  const { root } = scratch();
  const config = writeConfig(root, `socket = "${join(root, "configured.sock")}"\n# ${"x".repeat(2 * 1024 * 1024)}\n`);
  expect(coreSocket({ env: { XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: join(root, "run") }, home: root, platform: "linux", userRuntimeDir: null }).path).toBe(join(root, "run", "herdr-core", "default.sock"));
});
