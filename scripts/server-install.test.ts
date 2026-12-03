import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Bytes, sha256File, snapshotTree, tempDirs, writeOldShapeRelease, writeTarGz } from "./install.test-helpers.ts";
import { DIST_ARCHIVE, generateKeyPair, MANIFEST, ptyFile, releaseFile, signManifest, writeManifest } from "./server-manifest.ts";
import { download, installServer, NoBinaryRelease, releasesBase, verifiedInstall } from "./server-install.ts";
import { release, SOURCES as sources } from "./server-release.test-helpers.ts";

const tmp = tempDirs("ovis-server-install-");
afterEach(tmp.cleanup);
const PLATFORM = "linux-x64";
const keptVersions = (home: string) => readdirSync(join(home, "releases")).filter((n) => !n.startsWith(".")).sort().map((n) => n.split("-")[0]);

function fixture(version = "1.2.3") {
  const root = tmp.make(), releases = join(root, "release"), home = join(root, "home"), key = generateKeyPair();
  const dir = release(releases, version, key.privateKeyPem);
  const install = (opts: { version?: string; releases?: string; lockWaitMs?: number } = {}) =>
    installServer({ home, version: opts.version ?? version, platform: PLATFORM, releases: opts.releases ?? `file://${releases}`, publicKey: key.publicKey, lockWaitMs: opts.lockWaitMs });
  return { root, releases, home, key, dir, install, binary: join(home, "bin", "ovis-server") };
}

describe.skipIf(process.platform === "win32")("installing the server from a release", () => {
  it("installs checked binary and client behind a link, is a no-op on rerun, and keeps one prior release across upgrades", async () => {
    const { install, releases, key, home, dir, binary } = fixture();
    expect((await install()).installed).toBe(true);
    expect(sha256File(binary)).toBe(sha256File(join(dir, releaseFile(PLATFORM))));
    expect(readFileSync(join(home, "bin", "dist", "index.html"), "utf8")).toBe("<!doctype html>");
    expect(lstatSync(join(home, "bin")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "bin", MANIFEST), "utf8")).version).toBe("1.2.3");
    expect(lstatSync(binary).mode & 0o111).not.toBe(0);

    const before = snapshotTree(home, true);
    rmSync(releases, { recursive: true });
    const again = await install();
    expect([again.installed, again.message.includes("nothing to do")]).toEqual([false, true]);
    expect(snapshotTree(home, true)).toEqual(before);

    const newer = release(releases, "1.2.4", key.privateKeyPem);
    expect((await install({ version: "1.2.4" })).installed).toBe(true);
    expect(sha256File(binary)).toBe(sha256File(join(newer, releaseFile(PLATFORM))));
    expect(keptVersions(home)).toEqual(["1.2.3", "1.2.4"]);
    release(releases, "1.2.5", key.privateKeyPem);
    expect((await install({ version: "1.2.5" })).installed).toBe(true);
    expect(keptVersions(home)).toEqual(["1.2.4", "1.2.5"]);
  });

  it("stages an in-app update beside bin without swapping it, keeping the release that runs and bin's", async () => {
    const { install, releases, key, home, binary } = fixture();
    await install();
    const before = readlinkSync(join(home, "bin"));
    const stage = (version: string, keep: string[]) =>
      installServer({ home, version, platform: PLATFORM, releases: `file://${releases}`, publicKey: key.publicKey, repairKeeper: false, stage: { keep } });
    release(releases, "1.2.4", key.privateKeyPem);
    const staged = await stage("1.2.4", []);
    expect([staged.installed, readlinkSync(join(home, "bin"))]).toEqual([true, before]);
    expect(sha256File(join(staged.release, "ovis-server"))).toBe(sha256File(join(releases, "v1.2.4", releaseFile(PLATFORM))));
    expect(readFileSync(join(binary, "..", MANIFEST), "utf8")).toContain('"version": "1.2.3"');
    release(releases, "1.2.5", key.privateKeyPem);
    const next = await stage("1.2.5", [staged.release.split("/").at(-1)!]);
    expect(keptVersions(home)).toEqual(["1.2.3", "1.2.4", "1.2.5"]);
    rmSync(join(releases, "v1.2.3"), { recursive: true });
    expect(await stage("1.2.3", [])).toMatchObject({ installed: false, release: realpathSync(join(home, "bin")) });
    expect(next.release).not.toBe(staged.release);
  });

  const binOf = (dir: string) => join(dir, releaseFile(PLATFORM));
  it.each<[string, (dir: string, pem: string) => void, string]>([
    ["a binary that does not match its SHA-256", (d) => writeFileSync(binOf(d), readFileSync(binOf(d)).map((b, i) => (i === 12 ? b ^ 1 : b))), "does not match its SHA-256"],
    ["a truncated binary", (d) => writeFileSync(binOf(d), readFileSync(binOf(d)).subarray(0, 5)), "bytes, not the"],
    ["a binary larger than the manifest says", (d) => writeFileSync(binOf(d), Buffer.concat([readFileSync(binOf(d)), Buffer.alloc(4096)])), "larger than the"],
    ["a client archive that does not match", (d) => writeFileSync(join(d, DIST_ARCHIVE), "x"), DIST_ARCHIVE],
    ["a manifest signed by another key", (d) => signManifest(d, generateKeyPair().privateKeyPem), "is not a signature of this ovis-server.json"],
    ["a manifest for another version, signed by the right key", (d, pem) => { writeManifest(d, { version: "1.2.2", sources }); signManifest(d, pem); }, "is for version 1.2.2, not the expected 1.2.4"],
  ])("refuses %s, says why, and leaves the previous install byte for byte as it was", async (_what, spoil, says) => {
    const { install, home, releases, key } = fixture();
    await install();
    const before = snapshotTree(home, true);
    spoil(release(releases, "1.2.4", key.privateKeyPem), key.privateKeyPem);
    await expect(install({ version: "1.2.4" })).rejects.toThrow(says);
    expect(snapshotTree(home, true)).toEqual(before);
    expect(readdirSync(join(home, "releases")).filter((n) => n.startsWith(".stage-"))).toEqual([]);
  });

  it("refuses a client archive with a path out of its folder, even signed by the right key", async () => {
    const { install, dir, key, root, home } = fixture(), outside = join(root, "evil");
    mkdirSync(join(outside, "inner"), { recursive: true });
    writeFileSync(join(outside, "escaped"), "x");
    writeTarGz(join(dir, DIST_ARCHIVE), join(outside, "inner"), ["../escaped"], "-czPf");
    writeManifest(dir, { version: "1.2.3", sources });
    signManifest(dir, key.privateKeyPem);
    await expect(install()).rejects.toThrow("outside");
    expect([existsSync(join(home, "escaped")), existsSync(join(home, "bin"))]).toEqual([false, false]);
  });

  it("validates releasesBase, cleans interrupted staging, repairs missing client, and distinguishes NoBinaryRelease", async () => {
    expect(releasesBase(undefined)).toBe("https://github.com/devswha/ovis/releases/download");
    expect(releasesBase("https://mirror.example/ovis/")).toBe("https://mirror.example/ovis");
    expect(releasesBase("file:///srv/release")).toBe("file:///srv/release");
    for (const bad of ["http://mirror.example/ovis", "ftp://mirror.example", "/srv/release", "file://relative"]) expect(() => releasesBase(bad)).toThrow("OVIS_RELEASES_URL");

    const { install, home, binary, releases, key, dir } = fixture();
    expect(await install({ version: "9.9.9" }).catch((e) => e)).toBeInstanceOf(NoBinaryRelease);
    expect(existsSync(join(home, "bin"))).toBe(false);
    signManifest(dir, generateKeyPair().privateKeyPem);
    expect(await install().catch((e) => e)).not.toBeInstanceOf(NoBinaryRelease);
    rmSync(join(dir, "ovis-server.json.sig"));
    expect(await install().catch((e) => e)).not.toBeInstanceOf(NoBinaryRelease);

    release(releases, "1.2.4", key.privateKeyPem);
    expect((await install({ version: "1.2.4" })).installed).toBe(true);
    const before = sha256File(binary);
    mkdirSync(join(home, "releases", ".stage-interrupted"));
    writeFileSync(join(home, "releases", ".stage-interrupted", "ovis-server"), "half");
    expect(sha256File(binary)).toBe(before);
    expect((await install({ version: "1.2.4" })).installed).toBe(false);
    release(releases, "1.2.5", key.privateKeyPem);
    expect((await install({ version: "1.2.5" })).installed).toBe(true);
    expect(readdirSync(join(home, "releases")).filter((n) => n.startsWith(".stage-"))).toEqual([]);

    rmSync(join(home, "bin", "dist"), { recursive: true });
    expect(verifiedInstall(home, "1.2.5", PLATFORM, key.publicKey)).toBeNull();
    expect((await install({ version: "1.2.5" })).installed).toBe(true);
    expect(existsSync(join(home, "bin", "dist", "index.html"))).toBe(true);
  });

  it("reads a pre-schema-1 signed manifest as NoBinaryRelease and refuses bad signature or unknown schema", async () => {
    const root = tmp.make(), releases = join(root, "release"), key = generateKeyPair();
    writeOldShapeRelease(releases, "0.5.4", key.privateKeyPem);
    writeOldShapeRelease(releases, "0.5.5", generateKeyPair().privateKeyPem);
    writeOldShapeRelease(releases, "0.5.6", key.privateKeyPem, (m) => { m["schema"] = 2; });
    const run = (version: string) => installServer({ home: join(root, "home"), version, platform: PLATFORM, releases: `file://${releases}`, publicKey: key.publicKey });
    await expect(run("0.5.4")).rejects.toBeInstanceOf(NoBinaryRelease);
    await expect(run("0.5.4")).rejects.toThrow("ships no compiled server this installer runs");
    for (const [v, says] of [["0.5.5", "not a signature"], ["0.5.6", "schema 2"]] as const) {
      const err = await run(v).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(NoBinaryRelease);
      expect(String(err)).toContain(says);
    }
    expect(existsSync(join(root, "home", "bin"))).toBe(false);
  });

  it("ties binary installs to matching source trees and verifies only the signed PTY host", async () => {
    const { releases, home, key } = fixture();
    const run = (src: { server: string; shared: string } | { error: string }, at = `file://${releases}`, fetchFile?: typeof fetch) =>
      installServer({ home, version: "1.2.3", platform: PLATFORM, releases: at, publicKey: key.publicKey, sources: src, fetchFile });
    await expect(run({ server: "c".repeat(40), shared: "b".repeat(40) })).rejects.toBeInstanceOf(NoBinaryRelease);
    const asked: string[] = [];
    const offline = (async (url: string | URL | Request) => { asked.push(String(url)); throw new TypeError("fetch failed"); }) as typeof fetch;
    const untied = await run({ error: "git is not on PATH, so the binaries cannot be tied to their sources" }, "https://releases.invalid", offline).catch((e: unknown) => e);
    expect([untied instanceof NoBinaryRelease, String(untied).includes("git is not on PATH")]).toEqual([true, true]);
    await expect(run({ error: "server/ or shared/ has changes that are not committed" })).rejects.toBeInstanceOf(NoBinaryRelease);
    expect([asked, existsSync(join(home, "bin"))]).toEqual([[], false]);
    expect((await run(sources)).installed).toBe(true);
    expect(await run({ error: "git is not on PATH, so the binaries cannot be tied to their sources" }, "https://releases.invalid", offline)).toMatchObject({ installed: false });
    expect(asked).toEqual([]);

    const root = tmp.make(), ptyRel = join(root, "release"), ptyKey = generateKeyPair();
    const dir = release(ptyRel, "1.2.3", ptyKey.privateKeyPem, undefined, "the signed host\n");
    writeFileSync(join(dir, "ovis-pty-sidecar.json"), JSON.stringify({ version: "1.2.3", crate: "c".repeat(40), assets: {} }));
    const ran: string[] = [];
    const installPty = (h: string) => installServer({ home: h, version: "1.2.3", platform: PLATFORM, releases: `file://${ptyRel}`, publicKey: ptyKey.publicKey, ptyRuns: (p) => { ran.push(readFileSync(p, "utf8")); return true; } });
    const first = await installPty(join(root, "home"));
    expect(first.message).toContain("the Rust PTY host checked against ovis-server.json");
    expect(ran).toEqual(["the signed host\n"]);
    expect(JSON.parse(readFileSync(join(root, "home", "bin", "bin", "ovis-pty-sidecar.json"), "utf8")).sha256).toBe(sha256Bytes("the signed host\n"));
    writeFileSync(join(dir, ptyFile("linux-x64")), "a mirror's host\n");
    const second = await installPty(join(root, "other"));
    expect([second.installed, second.message.includes("the Rust PTY host was not taken"), existsSync(join(root, "other", "bin", "bin", "ovis-pty-sidecar"))]).toEqual([true, true, false]);
    expect(ran).toEqual(["the signed host\n"]);
  });

  it("re-hashes installed binary on mtime/inode/byte/key/version change", async () => {
    const { install, home, key, binary } = fixture();
    await install();
    expect(verifiedInstall(home, "1.2.3", PLATFORM, key.publicKey)).toBe(binary);
    expect(existsSync(join(home, ".verified.json"))).toBe(true);
    expect(verifiedInstall(home, "1.2.4", PLATFORM, key.publicKey)).toBeNull();
    expect(verifiedInstall(home, "1.2.3", PLATFORM, generateKeyPair().publicKey)).toBeNull();

    // mutated with bumped mtime
    const bytes = readFileSync(binary);
    bytes[bytes.length - 2] ^= 1;
    writeFileSync(binary, bytes);
    utimesSync(binary, new Date(), new Date(Date.now() + 5_000));
    expect(verifiedInstall(home, "1.2.3", PLATFORM, key.publicKey)).toBeNull();

    // reinstall, then replace via rename keeping exact size and mtime (different inode)
    expect((await install()).installed).toBe(true);
    const mtime = new Date(1_700_000_000_000);
    utimesSync(binary, mtime, mtime);
    expect(verifiedInstall(home, "1.2.3", PLATFORM, key.publicKey)).toBe(binary);
    const swapped = readFileSync(binary);
    swapped[swapped.length - 2] ^= 1;
    writeFileSync(`${binary}.other`, swapped, { mode: 0o755 });
    utimesSync(`${binary}.other`, mtime, mtime);
    renameSync(`${binary}.other`, binary);
    expect([statSync(binary).size, statSync(binary).mtimeMs]).toEqual([swapped.length, mtime.getTime()]);
    expect(verifiedInstall(home, "1.2.3", PLATFORM, key.publicKey)).toBeNull();

    writeFileSync(binary, "#!/bin/sh\necho swapped\n");
    expect(verifiedInstall(home, "1.2.3", PLATFORM, key.publicKey)).toBeNull();
    expect((await install()).installed).toBe(true);
  });

  it("serializes overlapping installs, takes over dead locks, and waits out live locks", async () => {
    const { install, releases, key, home } = fixture();
    const shas = new Map(["1.2.3", "1.2.4"].map((v) => [sha256File(join(release(releases, v, key.privateKeyPem), releaseFile(PLATFORM))), v]));
    for (let pair = 0; pair < 10; pair++) {
      const results = await Promise.allSettled([install({ version: pair % 2 ? "1.2.3" : "1.2.4" }), install({ version: pair % 2 ? "1.2.4" : "1.2.3" })]);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      expect(shas.get(sha256File(join(home, "bin", "ovis-server"))), `pair ${pair}`).toBeDefined();
      expect(readFileSync(join(home, "bin", "dist", "index.html"), "utf8")).toBe("<!doctype html>");
      expect(existsSync(join(home, ".install.lock"))).toBe(false);
    }

    const events: string[] = [];
    let secondIn = false, waited!: () => void;
    const secondWaits = new Promise<void>((r) => { waited = r; });
    const wHome = fixture();
    release(wHome.releases, "1.2.4", wHome.key.privateKeyPem);
    const runWin = (v: string, hold: boolean) => installServer({
      home: wHome.home, version: v, platform: PLATFORM, releases: `file://${wHome.releases}`, publicKey: wHome.key.publicKey, onLockWait: hold ? undefined : waited,
      inWindow: async () => {
        events.push(`${v} in`);
        if (!hold) secondIn = true;
        if (hold) await Promise.race([secondWaits, new Promise<void>((resolve) => { const t = setInterval(() => { if (secondIn) { clearInterval(t); resolve(); } }, 10); })]);
        events.push(`${v} out`);
      },
    });
    await Promise.all([runWin("1.2.3", true), runWin("1.2.4", false)]);
    expect(events).toEqual(["1.2.3 in", "1.2.3 out", "1.2.4 in", "1.2.4 out"]);
    expect(readFileSync(join(wHome.home, "bin", MANIFEST), "utf8")).toContain('"version": "1.2.4"');

    const lockCase = fixture(), lock = join(lockCase.home, ".install.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), `${Bun.spawnSync(["sh", "-c", "echo $$"]).stdout.toString().trim()}\n`);
    expect((await lockCase.install()).installed).toBe(true);
    expect(existsSync(lock)).toBe(false);
    rmSync(join(lockCase.home, "bin", MANIFEST));
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), `${process.pid}\n`);
    await expect(lockCase.install({ lockWaitMs: 300 })).rejects.toThrow(`another install is running in ${lockCase.home} (pid ${process.pid})`);
    expect(readFileSync(join(lock, "pid"), "utf8").trim()).toBe(String(process.pid));
  });
});

describe("downloading a release file", () => {
  it("handles 404/500/200, refuses non-https redirects without hitting plain http, and honors abort deadline", async () => {
    const answer = (status: number) => (async () => new Response(status === 200 ? "x" : null, { status })) as unknown as typeof fetch;
    expect(await download("https://example.invalid/ovis-server.json", 100, "ovis-server.json", answer(404))).toBeNull();
    await expect(download("https://example.invalid/ovis-server.json", 100, "ovis-server.json", answer(500))).rejects.toThrow("HTTP 500");
    expect(new TextDecoder().decode((await download("https://example.invalid/a", 100, "a", answer(200)))!)).toBe("x");

    let plainHits = 0;
    const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { plainHits++; return new Response("x"); } });
    try {
      const target = `http://127.0.0.1:${plain.port}/ovis-server.json`;
      const fetchFile = (async (url: string | URL | Request, init?: RequestInit) => !String(url).startsWith("https://") ? fetch(url, init)
        : init?.redirect === "manual" ? new Response(null, { status: 302, headers: { location: target } }) : fetch(target)) as typeof fetch;
      await expect(download("https://example.invalid/ovis-server.json", 100, "ovis-server.json", fetchFile)).rejects.toThrow("which is not https");
      expect(plainHits).toBe(0);
    } finally { plain.stop(true); }

    const controller = new AbortController();
    const aborted = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/one")) { controller.abort(new Error("keeper deadline")); return new Response(null, { status: 302, headers: { location: "/two" } }); }
      init?.signal?.throwIfAborted();
      return new Response("too late");
    }) as typeof fetch;
    await expect(download("https://example.invalid/one", 32, "keeper", aborted, controller.signal)).rejects.toThrow("keeper deadline");
  });
});
