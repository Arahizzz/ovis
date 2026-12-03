import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRelease, installerCopy, REPO_ROOT, sha256File, snapshotTree, SOURCES, tempDirs, writeOldShapeRelease, writeSh, writeTarGz } from "./install.test-helpers.ts";
import { DIST_ARCHIVE, generateKeyPair, PTY_ASSETS, ptyFile, releaseFile, signManifest, writeManifest } from "./server-manifest.ts";

const PLATFORM = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}` as const;
const tmp = tempDirs("ovis-install-binary-");
afterEach(tmp.cleanup);

const release = (base: string, version: string, privateKeyPem: string, host?: string) =>
  buildRelease(base, version, privateKeyPem, { host, executableHost: true });

function pc({ lockWait }: { lockWait?: number } = {}) {
  const scratch = tmp.make(), home = join(scratch, "home"), releases = join(scratch, "release"), stand = join(scratch, "stand-ins");
  mkdirSync(home);
  mkdirSync(stand);
  const key = generateKeyPair();
  const copy = installerCopy(key.publicKey, REPO_ROOT, lockWait === undefined ? undefined : ["\nINSTALL_LOCK_WAIT_SECONDS=600\n", `\nINSTALL_LOCK_WAIT_SECONDS=${lockWait}\n`]);
  const argv = (call: string) => ["/bin/sh", "-c", `set -eu\nos=${PLATFORM.split("-")[0]}; arch=${PLATFORM.split("-")[1]}; platform=${PLATFORM}\n${copy}\n${call}`];
  const environment = (env: Record<string, string>) => ({ HOME: home, PATH: `${stand}:${process.env["PATH"]}`, OVIS_RELEASES_URL: `file://${releases}`, ...env });
  const run = (call: string, env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(argv(call), { env: environment(env), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    return { code: r.exitCode, signal: r.signalCode, out: r.stdout.toString() + r.stderr.toString() };
  };
  const start = async (call: string, env: Record<string, string> = {}) => {
    const child = Bun.spawn(argv(call), { env: environment(env), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out + err };
  };
  const standIn = (name: string, script: string) => writeSh(join(stand, name), script);
  if (!Bun.which("node")) standIn("node", `exec "${process.execPath}" "$@"`);
  const dropStandIn = (name: string) => rmSync(join(stand, name));
  const syncDir = () => { const s = join(home, "sync"); mkdirSync(s, { recursive: true }); return s; };
  return { home, releases, key, run, start, standIn, dropStandIn, syncDir, binary: join(home, ".local/share/ovis/bin/ovis-server"), ovis: join(home, ".local/share/ovis") };
}

describe.skipIf(process.platform === "win32")("install.sh installs the release's verified binary", () => {
  it("verifies signature/SHA-256, swaps bin atomically, skips rerun, repairs missing client, and keeps one prior release", () => {
    const { releases, key, run, binary, ovis } = pc();
    const dir = release(releases, "1.2.3", key.privateKeyPem);
    const first = run("install_binary 1.2.3");
    expect([first.code, first.out.includes("installed Ovis 1.2.3")]).toEqual([0, true]);
    expect(sha256File(binary)).toBe(sha256File(join(dir, releaseFile(PLATFORM))));
    expect([lstatSync(join(ovis, "bin")).isSymbolicLink(), readFileSync(join(ovis, "bin/dist/index.html"), "utf8").includes("1.2.3")]).toEqual([true, true]);

    const before = snapshotTree(ovis);
    const again = run("install_binary 1.2.3");
    expect([again.code, again.out.includes("nothing to do")]).toEqual([0, true]);
    expect(snapshotTree(ovis)).toEqual(before);

    rmSync(join(ovis, "bin", "dist", "index.html"));
    const repaired = run("install_binary 1.2.3");
    expect([repaired.code, repaired.out.includes("installed Ovis 1.2.3"), readFileSync(join(ovis, "bin", "dist", "index.html"), "utf8").includes("1.2.3")]).toEqual([0, true, true]);

    const kept = () => readdirSync(join(ovis, "releases")).sort().map((n) => n.split("-")[0]);
    for (const v of ["1.2.4", "1.2.5"]) release(releases, v, key.privateKeyPem);
    expect(run("install_binary 1.2.4").code).toBe(0);
    expect(kept()).toEqual(["1.2.3", "1.2.4"]);
    expect(run("install_binary 1.2.5").code).toBe(0);
    expect(kept()).toEqual(["1.2.4", "1.2.5"]);
  });

  const spoilers: [string, (dir: string, pem: string) => void, string][] = [
    ["a corrupt binary", (d) => writeFileSync(join(d, releaseFile(PLATFORM)), readFileSync(join(d, releaseFile(PLATFORM))).map((b, i) => (i === 12 ? b ^ 1 : b))), "does not match its SHA-256"],
    ["a truncated binary", (d) => writeFileSync(join(d, releaseFile(PLATFORM)), "#!/bin"), "bytes, not the"],
    ["a binary larger than the manifest says", (d) => writeFileSync(join(d, releaseFile(PLATFORM)), Buffer.concat([readFileSync(join(d, releaseFile(PLATFORM))), Buffer.alloc(8192)])), "larger than"],
    ["a corrupt client archive", (d) => writeFileSync(join(d, DIST_ARCHIVE), "x"), DIST_ARCHIVE],
    ["a manifest signed by another key", (d) => signManifest(d, generateKeyPair().privateKeyPem), "signature"],
    ["a manifest for another version", (d, pem) => { writeManifest(d, { version: "1.2.2", sources: SOURCES }); signManifest(d, pem); }, "is for version 1.2.2, not 1.2.4"],
    ["a manifest edited after it was signed", (d) => writeFileSync(join(d, "ovis-server.json"), readFileSync(join(d, "ovis-server.json"), "utf8").replace('"version": "1.2.4"', '"version": "1.2.5"')), "signature"],
  ];
  it.each(spoilers)("refuses %s and leaves the previous install byte for byte as it was", (_what, spoil, says) => {
    const { releases, key, run, binary, ovis } = pc();
    release(releases, "1.2.3", key.privateKeyPem);
    expect(run("install_binary 1.2.3").code).toBe(0);
    const before = snapshotTree(ovis), kept = sha256File(binary);
    spoil(release(releases, "1.2.4", key.privateKeyPem), key.privateKeyPem);
    const result = run("install_binary 1.2.4");
    expect([result.code !== 0, result.out.includes(says), result.out.includes("nothing was changed"), sha256File(binary) === kept]).toEqual([true, true, true, true]);
    expect(snapshotTree(ovis)).toEqual(before);
  });

  it("refuses escaping/symlinked client archives, unknown schema, bad OVIS_RELEASES_URL, and non-owned bin folder", () => {
    const esc = pc(), escDir = release(esc.releases, "1.2.3", esc.key.privateKeyPem), evil = join(esc.releases, "evil", "inner");
    mkdirSync(evil, { recursive: true });
    writeFileSync(join(evil, "..", "escaped"), "x");
    writeTarGz(join(escDir, DIST_ARCHIVE), evil, ["../escaped"], "-czPf");
    writeManifest(escDir, { version: "1.2.3", sources: SOURCES });
    signManifest(escDir, esc.key.privateKeyPem);
    const rEsc = esc.run("install_binary 1.2.3");
    expect([rEsc.code !== 0, rEsc.out.includes("outside"), existsSync(join(esc.ovis, "bin")), existsSync(join(esc.ovis, "escaped"))]).toEqual([true, true, false, false]);

    const lnk = pc();
    release(lnk.releases, "1.2.3", lnk.key.privateKeyPem);
    expect(lnk.run("install_binary 1.2.3").code).toBe(0);
    const before = snapshotTree(lnk.ovis), lnkDir = release(lnk.releases, "1.2.4", lnk.key.privateKeyPem), client = join(lnk.releases, "linked-client");
    mkdirSync(client);
    writeFileSync(join(client, "index.html"), "<!doctype html>");
    symlinkSync("/etc/passwd", join(client, "passwd"));
    writeTarGz(join(lnkDir, DIST_ARCHIVE), client);
    writeManifest(lnkDir, { version: "1.2.4", sources: SOURCES });
    signManifest(lnkDir, lnk.key.privateKeyPem);
    const rLnk = lnk.run("install_binary 1.2.4");
    expect([rLnk.code !== 0, rLnk.out.includes("something other than files and folders")]).toEqual([true, true]);
    expect(snapshotTree(lnk.ovis)).toEqual(before);

    const sch = pc(), schDir = release(sch.releases, "1.2.3", sch.key.privateKeyPem);
    writeFileSync(join(schDir, "ovis-server.json"), readFileSync(join(schDir, "ovis-server.json"), "utf8").replace('"schema": 1,', '"schema": 2,'));
    signManifest(schDir, sch.key.privateKeyPem);
    const rSch = sch.run("install_binary 1.2.3");
    expect([rSch.code !== 0, rSch.out.includes("schema"), existsSync(join(sch.ovis, "bin"))]).toEqual([true, true, false]);

    for (const url of ["http://mirror.example/ovis", "ftp://mirror.example", "/srv/release"]) {
      const r = sch.run("install_binary 1.2.3", { OVIS_RELEASES_URL: url });
      expect([r.code !== 0, r.out.includes("OVIS_RELEASES_URL")]).toEqual([true, true]);
    }

    const own = pc();
    release(own.releases, "1.2.3", own.key.privateKeyPem);
    mkdirSync(join(own.ovis, "bin"), { recursive: true });
    writeFileSync(join(own.ovis, "bin", "mine"), "x");
    expect([own.run("install_binary 1.2.3").code !== 0, readFileSync(join(own.ovis, "bin", "mine"), "utf8")]).toEqual([true, "x"]);
  });

  it("never leaves bin without a whole release when two installs overlap, and at least one succeeds", async () => {
    const { releases, key, start, ovis, home } = pc();
    const shas = new Map(["1.2.3", "1.2.4"].map((v) => [sha256File(join(release(releases, v, key.privateKeyPem), releaseFile(PLATFORM))), v]));
    for (let pair = 0; pair < 20; pair++) {
      const barrier = join(home, `barrier-${pair}`), wait = `while [ ! -e "${barrier}" ]; do sleep 0.01; done; `;
      const [first, second] = pair % 2 ? ["1.2.3", "1.2.4"] : ["1.2.4", "1.2.3"];
      const runs = [start(`${wait}install_binary ${first}`), start(`${wait}install_binary ${second}`)];
      writeFileSync(barrier, "");
      const results = await Promise.all(runs);
      expect(results.some((r) => r.code === 0), results.map((r) => r.out).join("\n")).toBe(true);
      for (const r of results) if (r.code !== 0) expect(r.out).toContain("another install is running");
      const running = join(ovis, "bin"), version = shas.get(sha256File(join(running, "ovis-server")));
      expect(version, `pair ${pair}: bin holds no whole release`).toBeDefined();
      expect(readFileSync(join(running, "ovis-server.json"), "utf8")).toContain(`"version": "${version}"`);
      expect(readFileSync(join(running, "dist", "index.html"), "utf8")).toContain(version!);
      expect([readdirSync(join(ovis, "releases")).filter((n) => n.startsWith(".")), existsSync(join(ovis, ".install.lock"))]).toEqual([[], false]);
    }
  }, 120_000);

  it.each([true, false])("lets a second install in only after the first swaps bin (mkdirExcludes=%p)", async (mkdirExcludes) => {
    const { releases, key, start, standIn, syncDir, ovis } = pc();
    if (!mkdirExcludes) standIn("mkdir", `exec "${Bun.which("mkdir")}" -p "$@"`);
    release(releases, "1.2.3", key.privateKeyPem);
    release(releases, "1.2.4", key.privateKeyPem);
    const sync = syncDir();
    standIn("tar", `if [ "$RUN" = first ] && [ "$1" = -tzf ]; then\n  : > "${sync}/first-in"\n  n=0; until [ -e "${sync}/second-in" ] || grep -qs "waiting for it" "${sync}/second.out"; do n=$((n + 1)); [ "$n" -lt 3000 ] || break; sleep 0.01; done\nfi\n[ "$RUN" != second ] || [ "$1" != -tzf ] || : > "${sync}/second-in"\nexec "${Bun.which("tar")}" "$@"`);
    const [one, two] = await Promise.all([start("install_binary 1.2.3", { RUN: "first" }), start(`until [ -e "${sync}/first-in" ]; do sleep 0.01; done; install_binary 1.2.4 > "${sync}/second.out" 2>&1`, { RUN: "second" })]);
    const said = readFileSync(join(sync, "second.out"), "utf8");
    expect([one.code, two.code, said.includes("waiting for it"), existsSync(join(sync, "second-in"))]).toEqual([0, 0, true, true]);
    expect(readFileSync(join(ovis, "bin", "ovis-server.json"), "utf8")).toContain('"version": "1.2.4"');
  });

  it("serializes six waiters taking a dead lock and six waiters breaking a stale lock under permissive mkdir", async () => {
    const deadCase = pc();
    for (const v of ["1.2.3", "1.2.4"]) release(deadCase.releases, v, deadCase.key.privateKeyPem);
    deadCase.standIn("mkdir", `exec "${Bun.which("mkdir")}" -p "$@"`);
    const dSync = deadCase.syncDir();
    deadCase.standIn("tar", `if [ "$1" = -tzf ]; then\n  if (set -C; : > "${dSync}/inside") 2>/dev/null; then sleep 0.05; rm -f "${dSync}/inside"; else : > "${dSync}/overlap"; fi\nfi\nexec "${Bun.which("tar")}" "$@"`);
    const dead = Bun.spawn(["sh", "-c", "exit 0"]);
    await dead.exited;
    mkdirSync(join(deadCase.ovis, ".install.lock"), { recursive: true });
    writeFileSync(join(deadCase.ovis, ".install.lock", "pid"), `${dead.pid}\n`);
    const dBar = join(deadCase.home, "barrier");
    const dRuns = [0, 1, 2, 3, 4, 5].map((n) => deadCase.start(`while [ ! -e "${dBar}" ]; do sleep 0.01; done; install_binary ${n % 2 ? "1.2.4" : "1.2.3"}`));
    writeFileSync(dBar, "");
    for (const r of await Promise.all(dRuns)) expect(r.code, r.out).toBe(0);
    expect([existsSync(join(dSync, "overlap")), existsSync(join(deadCase.ovis, ".install.lock")), existsSync(join(deadCase.ovis, ".install.lock.break"))]).toEqual([false, false, false]);
    expect(readFileSync(join(deadCase.ovis, "bin", "dist", "index.html"), "utf8")).toMatch(/1\.2\.[34]/);

    const staleCase = pc();
    release(staleCase.releases, "1.2.3", staleCase.key.privateKeyPem);
    staleCase.standIn("mkdir", `exec "${Bun.which("mkdir")}" -p "$@"`);
    const sSync = staleCase.syncDir(), lock = join(staleCase.ovis, ".install.lock");
    staleCase.standIn("find", `if [ "$1" = "${lock}" ]; then\n  if (set -C; : > "${sSync}/breaking") 2>/dev/null; then sleep 0.1; rm -f "${sSync}/breaking"; else : > "${sSync}/two-breakers"; fi\nfi\nexec "${Bun.which("find")}" "$@"`);
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), "");
    utimesSync(lock, new Date(Date.now() - 300_000), new Date(Date.now() - 300_000));
    const sBar = join(staleCase.home, "barrier");
    const sRuns = [0, 1, 2, 3, 4, 5].map(() => staleCase.start(`while [ ! -e "${sBar}" ]; do sleep 0.01; done; install_binary 1.2.3`));
    writeFileSync(sBar, "");
    for (const r of await Promise.all(sRuns)) expect(r.code, r.out).toBe(0);
    expect(existsSync(join(sSync, "two-breakers")), "two waiters broke the lock at once").toBe(false);
  }, 90_000);

  it("handles lock release handoff and concurrent busybox rm -rf sweep/release races", async () => {
    const rm = Bun.which("rm")!, tar = Bun.which("tar")!;
    const handoff = pc();
    for (const v of ["1.2.3", "1.2.4"]) release(handoff.releases, v, handoff.key.privateKeyPem);
    const hSync = handoff.syncDir(), hLock = join(handoff.ovis, ".install.lock");
    handoff.standIn("tar", `[ "$RUN" != first ] || [ "$1" != -tzf ] || : > "${hSync}/first-holds"\nexec "${tar}" "$@"`);
    handoff.standIn("rm", `case "$*" in "-rf ${hLock}"*) if [ -d "$2" ] && (set -C; : > "${hSync}/paused") 2>/dev/null; then\n  "${rm}" -f "$2/pid"\n  end=$(($(date +%s) + 20)); until [ -s "${hLock}/pid" ] || [ "$(date +%s)" -ge "$end" ]; do sleep 0.01; done\n  [ ! -s "${hLock}/pid" ] || : > "${hSync}/claimed"\n  rmdir "$2" 2>/dev/null || [ ! -e "$2" ] || exec rmdir "$2"\n  exit 0\nfi ;; esac\nexec "${rm}" "$@"`);
    const waitFirst = (sync: string) => `end=$(($(date +%s) + 20)); until [ -e "${sync}/first-holds" ]; do [ "$(date +%s)" -lt "$end" ] || exit 3; sleep 0.01; done; install_binary 1.2.4`;
    const [h1, h2] = await Promise.all([handoff.start("install_binary 1.2.3", { RUN: "first" }), handoff.start(waitFirst(hSync))]);
    expect([h1.code, h2.code, existsSync(join(hSync, "claimed"))]).toEqual([0, 0, true]);
    expect(readFileSync(join(handoff.ovis, "bin", "ovis-server.json"), "utf8")).toContain('"version": "1.2.4"');
    expect(readdirSync(handoff.ovis).filter((n) => n.startsWith(".install.lock"))).toEqual([]);

    for (const paused of ["release", "sweep"] as const) {
      const p = pc();
      for (const v of ["1.2.3", "1.2.4"]) release(p.releases, v, p.key.privateKeyPem);
      const sync = p.syncDir(), lock = join(p.ovis, ".install.lock"), inside = paused === "release" ? "first" : "second";
      p.standIn("tar", `[ "$RUN" != first ] || [ "$1" != -tzf ] || : > "${sync}/first-holds"\nexec "${tar}" "$@"`);
      p.standIn("rm", `case "$*" in "-rf ${lock}.gone-"*) if [ -d "$2" ]; then\n  end=$(($(date +%s) + 20))\n  if [ "$RUN" = ${inside} ] && (set -C; : > "${sync}/inside") 2>/dev/null; then\n    "${rm}" -f "$2/pid"\n    until [ ! -e "$2" ] || [ "$(date +%s)" -ge "$end" ]; do sleep 0.01; done\n    [ ! -e "$2" ] || exec rmdir "$2"\n    : > "${sync}/refused"; echo "rm: can't remove '$2': No such file or directory" >&2; exit 1\n  elif [ "$RUN" != ${inside} ] && (set -C; : > "${sync}/other") 2>/dev/null; then\n    until { [ -e "${sync}/inside" ] && [ ! -e "$2/pid" ]; } || [ "$(date +%s)" -ge "$end" ]; do sleep 0.01; done\n  fi\nfi ;; esac\nexec "${rm}" "$@"`);
      const [one, two] = await Promise.all([p.start("install_binary 1.2.3", { RUN: "first" }), p.start(waitFirst(sync), { RUN: "second" })]);
      expect([one.code, two.code, existsSync(join(sync, "refused"))]).toEqual([0, 0, true]);
      expect(readFileSync(join(p.ovis, "bin", "ovis-server.json"), "utf8")).toContain('"version": "1.2.4"');
      expect(readdirSync(p.ovis).filter((n) => n.startsWith(".install.lock"))).toEqual([]);
    }
  }, 120_000);

  it("sweeps leftover gone locks, protects fresh holders from slow breakers, takes dead locks, and waits out live locks", async () => {
    const sweep = pc();
    release(sweep.releases, "1.2.3", sweep.key.privateKeyPem);
    mkdirSync(join(sweep.ovis, ".install.lock.gone-1"), { recursive: true });
    writeFileSync(join(sweep.ovis, ".install.lock.gone-1", "pid"), "1\n");
    const rSweep = sweep.run(`mkdir -p "${sweep.ovis}/.install.lock.gone-$$/.install.lock" && echo 1 > "${sweep.ovis}/.install.lock.gone-$$/.install.lock/pid" && install_binary 1.2.3`);
    expect([rSweep.code, rSweep.out.includes("installed Ovis 1.2.3"), readdirSync(sweep.ovis).filter((n) => n.startsWith(".install.lock"))]).toEqual([0, true, []]);

    const slow = pc({ lockWait: 1 });
    release(slow.releases, "1.2.3", slow.key.privateKeyPem);
    slow.standIn("mkdir", `exec "${Bun.which("mkdir")}" -p "$@"`);
    const sSync = slow.syncDir(), lockPid = join(slow.ovis, ".install.lock", "pid");
    slow.standIn("cat", `if [ "$1" = "${lockPid}" ] && [ ! -e "${sSync}/judged" ]; then\n  "${Bun.which("cat")}" "$1"; : > "${sSync}/judged"\n  until [ -e "${sSync}/fresh" ]; do sleep 0.01; done; exit 0\nfi\nexec "${Bun.which("cat")}" "$@"`);
    const dead = Bun.spawn(["sh", "-c", "exit 0"]);
    await dead.exited;
    mkdirSync(join(slow.ovis, ".install.lock"), { recursive: true });
    writeFileSync(lockPid, `${dead.pid}\n`);
    const breaker = slow.start("install_binary 1.2.3");
    const deadline = Date.now() + 20_000;
    while (!existsSync(join(sSync, "judged"))) { if (Date.now() > deadline) throw new Error("the breaker never read the holder"); await Bun.sleep(10); }
    writeFileSync(lockPid, `${process.pid}\n`);
    writeFileSync(join(sSync, "fresh"), "");
    const rSlow = await breaker;
    expect([rSlow.code !== 0, rSlow.out.includes(`(pid ${process.pid})`), readFileSync(lockPid, "utf8")]).toEqual([true, true, `${process.pid}\n`]);

    const deadTake = pc();
    release(deadTake.releases, "1.2.3", deadTake.key.privateKeyPem);
    mkdirSync(join(deadTake.ovis, ".install.lock"), { recursive: true });
    writeFileSync(join(deadTake.ovis, ".install.lock", "pid"), `${Bun.spawnSync(["sh", "-c", "echo $$"]).stdout.toString().trim()}\n`);
    expect([deadTake.run("install_binary 1.2.3").code, existsSync(join(deadTake.ovis, ".install.lock"))]).toEqual([0, false]);

    const waiting = pc({ lockWait: 2 });
    release(waiting.releases, "1.2.3", waiting.key.privateKeyPem);
    const holder = Bun.spawn(["sleep", "30"]);
    try {
      mkdirSync(join(waiting.ovis, ".install.lock"), { recursive: true });
      writeFileSync(join(waiting.ovis, ".install.lock", "pid"), `${holder.pid}\n`);
      const refused = waiting.run("install_binary 1.2.3");
      expect([refused.code !== 0, refused.out.includes(`another install is running in ${waiting.ovis} (pid ${holder.pid})`), readFileSync(join(waiting.ovis, ".install.lock", "pid"), "utf8").trim(), existsSync(join(waiting.ovis, "bin"))]).toEqual([true, true, String(holder.pid), false]);
    } finally { holder.kill(); }
  }, 60_000);

  it("survives SIGKILL before rename, rejects lying openssl, writes launcher with ~/.local/bin, and verifies PTY host", () => {
    const killCase = pc();
    release(killCase.releases, "1.2.3", killCase.key.privateKeyPem);
    expect(killCase.run("install_binary 1.2.3").code).toBe(0);
    const kept = sha256File(killCase.binary);
    release(killCase.releases, "1.2.4", killCase.key.privateKeyPem);
    killCase.standIn("tar", 'kill -9 "$INSTALLER_PID"; exit 1');
    expect(killCase.run("INSTALLER_PID=$$; export INSTALLER_PID; install_binary 1.2.4").signal).toBe("SIGKILL");
    expect([sha256File(killCase.binary), Bun.spawnSync([killCase.binary, "plugin", "status"]).stdout.toString().includes("ovis-server 1.2.3 plugin status")]).toEqual([kept, true]);
    killCase.dropStandIn("tar");
    expect([killCase.run("install_binary 1.2.4").code, Bun.spawnSync([killCase.binary]).stdout.toString().includes("ovis-server 1.2.4")]).toEqual([0, true]);
    expect(readdirSync(join(killCase.ovis, "releases")).filter((n) => n.startsWith("."))).toEqual([]);

    const fakeSsl = 'case "$1" in pkeyutl) echo "Signature Verified Successfully"; exit 0 ;; *) exec /usr/bin/openssl "$@" ;; esac';
    const sslOk = pc();
    release(sslOk.releases, "1.2.3", sslOk.key.privateKeyPem);
    sslOk.standIn("openssl", fakeSsl);
    const rSsl = sslOk.run("install_binary 1.2.3");
    expect([rSsl.code, /checked the signature with (node|Node v\d)/.test(rSsl.out)]).toEqual([0, true]);
    const sslBad = pc(), badDir = release(sslBad.releases, "1.2.3", sslBad.key.privateKeyPem);
    signManifest(badDir, generateKeyPair().privateKeyPem);
    sslBad.standIn("openssl", fakeSsl);
    expect(sslBad.run("install_binary 1.2.3").code).not.toBe(0);

    const lnch = pc();
    release(lnch.releases, "1.2.3", lnch.key.privateKeyPem);
    expect(lnch.run("install_binary 1.2.3").code).toBe(0);
    const launcher = join(lnch.home, "ovis");
    expect(lnch.run(`launcher_text > "${launcher}" && chmod 755 "${launcher}"`).code).toBe(0);
    const ran = Bun.spawnSync([launcher, "status", "--json"], { env: { HOME: lnch.home, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
    expect([ran.exitCode, ran.stdout.toString(), Bun.spawnSync(["find", lnch.ovis, "-name", "*.ts"]).stdout.toString()]).toEqual([0, "ovis-server 1.2.3 plugin status --json\n", ""]);
    writeSh(join(lnch.home, ".local", "bin", "herdr"), "");
    const binReal = realpathSync(join(lnch.ovis, "bin", "ovis-server"));
    rmSync(binReal);
    writeSh(binReal, "command -v herdr || echo none");
    expect(Bun.spawnSync([launcher, "status"], { env: { HOME: lnch.home, PATH: "/usr/bin:/bin" }, stdout: "pipe" }).stdout.toString().trim()).toBe(join(lnch.home, ".local", "bin", "herdr"));

    const pty = pc(), ranAt = join(pty.home, "host-ran");
    const hostScript = (marker: string) => `#!/bin/sh\n: > "${marker}"\n[ $# -gt 0 ] && exit 0\necho "pty-sidecar: usage: ovis-pty-sidecar" >&2\nexit 2\n`;
    const ptyDir = release(pty.releases, "1.2.3", pty.key.privateKeyPem, hostScript(ranAt));
    const hostPath = join(ptyDir, ptyFile(PLATFORM.startsWith("darwin") ? "darwin-universal" : PLATFORM as "linux-x64"));
    writeFileSync(join(ptyDir, "ovis-pty-sidecar.json"), JSON.stringify({ version: "1.2.3", crate: "c".repeat(40), assets: {} }));
    expect([pty.run("install_binary 1.2.3").code, existsSync(ranAt), sha256File(join(pty.ovis, "bin", "bin", "ovis-pty-sidecar"))]).toEqual([0, true, sha256File(hostPath)]);
    expect(JSON.parse(readFileSync(join(pty.ovis, "bin", "bin", "ovis-pty-sidecar.json"), "utf8"))).toEqual({ sha256: sha256File(hostPath), version: "1.2.3" });

    const badPty = pc(), badRan = join(badPty.home, "host-ran"), otherMarker = join(badPty.home, "host-RAN");
    const badPtyDir = release(badPty.releases, "1.2.3", badPty.key.privateKeyPem, hostScript(otherMarker));
    for (const b of PTY_ASSETS) writeFileSync(join(badPtyDir, ptyFile(b)), hostScript(badRan), { mode: 0o755 });
    expect(hostScript(badRan).length).toBe(hostScript(otherMarker).length);
    const rBadPty = badPty.run("install_binary 1.2.3");
    expect([rBadPty.code, rBadPty.out.includes("does not match its SHA-256 and size in ovis-server.json, so it is not run"), existsSync(badRan), existsSync(join(badPty.ovis, "bin", "bin", "ovis-pty-sidecar")), existsSync(join(badPty.ovis, "bin", "ovis-server"))]).toEqual([0, true, false, false, true]);
  });

  it("pick_install chooses newest binary, falls back to source for old shapes, blocks source over binary, and preserves install when probe fails", () => {
    const p = pc();
    release(p.releases, "1.2.3", p.key.privateKeyPem);
    release(p.releases, "1.10.0", p.key.privateKeyPem);
    mkdirSync(join(p.releases, "v1.9.9"));
    const pick = (env: Record<string, string> = {}) => p.run('pick_install; echo "PICKED binary=$binary version=${version:-} ref=$ref"', { PATH: `${join(p.home, "no-herdr")}:/usr/bin:/bin`, ...env }).out;
    expect(pick()).toContain("PICKED binary=1 version=1.10.0 ref=v1.10.0");
    expect(pick({ OVIS_REF: "v1.2.3" })).toContain("PICKED binary=1 version=1.2.3");
    const old = pick({ OVIS_REF: "v1.9.9" });
    expect([old.includes("ships no compiled server, so it is installed from source"), old.includes("PICKED binary=0")]).toEqual([true, true]);
    expect(pick({ OVIS_REF: "main" })).toContain("PICKED binary=0");
    expect(pick({ OVIS_FROM_SOURCE: "1" })).toContain("PICKED binary=0");
    expect(pick({ OVIS_RELEASES_URL: "http://mirror.example" })).toContain("OVIS_RELEASES_URL must be");

    const pre = pc();
    writeOldShapeRelease(pre.releases, "0.5.4", pre.key.privateKeyPem);
    writeOldShapeRelease(pre.releases, "0.5.5", generateKeyPair().privateKeyPem);
    writeOldShapeRelease(pre.releases, "0.5.6", pre.key.privateKeyPem, (m) => { m["schema"] = 2; });
    const r54 = pre.run('pick_install; echo "binary=$binary"', { OVIS_REF: "v0.5.4" });
    expect([r54.code, r54.out.includes("v0.5.4's signed ovis-server.json has the shape from before this installer"), r54.out.includes("ships no compiled server, so it is installed from source"), r54.out.includes("binary=0")]).toEqual([0, true, true, true]);
    const r55 = pre.run('pick_install; echo "binary=$binary"', { OVIS_REF: "v0.5.5" });
    expect([r55.code !== 0, r55.out.includes("is not signed by the key")]).toEqual([true, true]);
    const r56 = pre.run('pick_install && install_binary "$version"', { OVIS_REF: "v0.5.6" });
    expect([r56.code !== 0, r56.out.includes("of a schema this installer does not know"), existsSync(join(pre.ovis, "bin"))]).toEqual([true, true, false]);

    const over = pc();
    release(over.releases, "1.2.3", over.key.privateKeyPem);
    expect(over.run("install_binary 1.2.3").code).toBe(0);
    const before = snapshotTree(over.ovis);
    mkdirSync(join(over.releases, "v1.2.2"), { recursive: true });
    for (const env of [{ OVIS_FROM_SOURCE: "1" }, { OVIS_REF: "feature/x" }, { OVIS_REF: "v1.2.2" }]) {
      const r = over.run("pick_install; echo picked", env);
      expect([r.code !== 0, r.out.includes("installed here as the release's binary"), r.out.includes("herdr plugin uninstall devswha.ovis"), r.out.includes("picked")]).toEqual([true, true, true, false]);
    }
    expect(snapshotTree(over.ovis)).toEqual(before);

    mkdirSync(join(over.releases, "v1.2.9"), { recursive: true });
    const failedProbe = over.run("pick_install; echo picked");
    expect([failedProbe.code, failedProbe.out.includes("the installed Ovis stays as it is, nothing was changed"), failedProbe.out.includes("picked")]).toEqual([0, true, false]);
    expect(snapshotTree(over.ovis)).toEqual(before);
  });
});
