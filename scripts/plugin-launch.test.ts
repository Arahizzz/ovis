import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CheckoutCommit, checkoutCommit, gitFailed, main, run } from "./plugin-launch.ts";
import { generateKeyPair, MANIFEST, PTY_ASSETS, ptyFile, releaseFile, SERVER_PLATFORMS, signManifest, sourceTrees, writeManifest } from "./server-manifest.ts";
import { createScratchPool, gitHead, gitInitCommit, isAlive, ROOT, spawnText, withEnv, within, writeFile } from "./plugin.test-helpers.ts";

const version = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
const BUILT_FROM = { server: "a".repeat(40), shared: "b".repeat(40) };
const statusFetch = (status: number, asked?: string[]): typeof fetch =>
  (async (url: string | URL | Request) => { asked?.push(String(url)); return new Response(null, { status }); }) as typeof fetch;
const offline = (asked: string[]): typeof fetch =>
  (async (url: string | URL | Request) => { asked.push(String(url)); throw new TypeError("fetch failed"); }) as typeof fetch;

const pool = createScratchPool("ovis-plugin-launch-");
let scratch = "";
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  scratch = pool.make();
  saved = { OVIS_RELEASES_URL: process.env["OVIS_RELEASES_URL"], OVIS_FROM_SOURCE: process.env["OVIS_FROM_SOURCE"] };
  delete process.env["OVIS_FROM_SOURCE"];
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  pool.cleanup();
});

async function launch(args: string[], fetchFile?: typeof fetch, sources: { server: string; shared: string } | { error: string } = BUILT_FROM) {
  const home = join(scratch, "server");
  const sourced: string[][] = [];
  const code = await main(args, { home, fetchFile, sources, source: async (command, rest) => { sourced.push([command, ...rest]); return 7; } });
  return { code, sourced, home };
}

function writeReleaseAssets(dir: string) {
  mkdirSync(dir, { recursive: true });
  for (const platform of SERVER_PLATFORMS) writeFileSync(join(dir, releaseFile(platform)), `binary for ${platform}\n`);
  for (const build of PTY_ASSETS) writeFileSync(join(dir, ptyFile(build)), `pty host ${build}\n`);
  writeFileSync(join(dir, "ovis-dist.tar.gz"), "client\n");
  writeManifest(dir, { version, sources: BUILT_FROM });
}

describe("the herdr plugin's launcher", () => {
  const head = gitHead(ROOT);
  const finished = `${[version, head].filter(Boolean).join(" ")}\n`;
  const stampIn = (dir: string, stamp: string) => writeFile(join(dir, ".ovis", "server", "source-build"), `${stamp}\n`);
  const noCompiledServer = () => { mkdirSync(join(scratch, "release", `v${version}`), { recursive: true }); return pathToFileURL(join(scratch, "release")).href; };

  async function build(exitCode: number, fetchFile?: typeof fetch) {
    const home = join(scratch, "server");
    let during = "";
    const code = await main(["install"], { home, fetchFile, source: async () => { during = readFileSync(join(home, "source-build"), "utf8"); return exitCode; } });
    return { code, during, after: readFileSync(join(home, "source-build"), "utf8") };
  }

  function checkout({ packages = true, client = true, stamp, git = false, key }: { packages?: boolean; client?: boolean; stamp?: string; git?: boolean; key?: string } = {}): string {
    const dir = pool.make("ovis-plugin-launch-co-");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    for (const file of ["plugin-launch.ts", "server-install.ts", "install-keeper.ts", "server-release-files.ts", "server-manifest.ts", "release-assets.ts", "pty-sidecar.ts"]) copyFileSync(join(import.meta.dir, file), join(dir, "scripts", file));
    if (key !== undefined) {
      const manifest = join(dir, "scripts", "server-manifest.ts");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/export const RELEASE_PUBLIC_KEY = "[^"]*";/, `export const RELEASE_PUBLIC_KEY = ${JSON.stringify(key)};`));
    }
    copyFileSync(join(ROOT, "package.json"), join(dir, "package.json"));
    writeFileSync(join(dir, "scripts", "plugin.ts"), `import { existsSync, readFileSync, rmSync } from "node:fs";
await Bun.write(${JSON.stringify(join(dir, "ran"))}, process.argv.slice(2).join(" "));
const record = ${JSON.stringify(join(dir, "server.pid"))};
const pid = existsSync(record) ? Number(readFileSync(record, "utf8")) : null;
if (process.argv[2] === "stop" && pid !== null) { process.kill(pid, "SIGTERM"); rmSync(record); }
if (process.argv[2] === "status") console.log(pid === null ? "down" : \`running (pid \${pid})\`);
`);
    if (packages) mkdirSync(join(dir, "node_modules"));
    if (client) writeFile(join(dir, "dist", "index.html"), "");
    if (stamp !== undefined) stampIn(dir, stamp);
    if (git) gitInitCommit(dir, { addAll: true });
    return dir;
  }

  async function startIn(dir: string, { git = false, sources, releases = "https://releases.invalid", command = "start" }: { git?: boolean; sources?: { error: string }; releases?: string; command?: string } = {}) {
    const bin = join(scratch, "no-git");
    mkdirSync(bin, { recursive: true });
    rmSync(join(dir, "ran"), { force: true });
    const script = `const { main } = await import(${JSON.stringify(pathToFileURL(join(dir, "scripts", "plugin-launch.ts")).href)});
const asked = [];
const fetchFile = async (url) => { asked.push(String(url)); throw new TypeError("fetch failed"); };
const code = await main([${JSON.stringify(command)}], { fetchFile${sources ? `, sources: ${JSON.stringify(sources)}` : ""} });
console.log(JSON.stringify({ code, asked }));`;
    const { out, err } = await spawnText([process.execPath, "-e", script], { env: { ...process.env, PATH: git ? process.env["PATH"] : bin, OVIS_RELEASES_URL: releases } });
    const ran = existsSync(join(dir, "ran")) ? readFileSync(join(dir, "ran"), "utf8") : null;
    return { ...(JSON.parse(out.trim().split("\n").at(-1)!) as { code: number; asked: string[] }), ran, marker: existsSync(join(dir, ".ovis", "server", "from-source")), err, out };
  }

  it("handles missing manifest, 404, 500, and bad-key manifest on release lookup", async () => {
    process.env["OVIS_RELEASES_URL"] = noCompiledServer();
    const first = await launch(["status", "--json"]);
    expect(first).toMatchObject({ code: 7, sourced: [["status", "--json"]] });
    expect([existsSync(join(first.home, "from-source")), existsSync(join(first.home, "bin"))]).toEqual([false, false]);

    scratch = pool.make();
    delete process.env["OVIS_RELEASES_URL"];
    const asked: string[] = [];
    expect(await launch(["install"], statusFetch(404, asked))).toMatchObject({ code: 7, sourced: [["install"]] });
    expect(asked).toEqual([`https://github.com/devswha/ovis/releases/download/v${version}/ovis-server.json`]);

    scratch = pool.make();
    const err500 = await launch(["start"], statusFetch(500));
    expect(err500).toMatchObject({ code: 1, sourced: [] });
    expect(existsSync(join(err500.home, "from-source"))).toBe(false);

    scratch = pool.make();
    const dir = join(scratch, "release", `v${version}`);
    writeReleaseAssets(dir);
    signManifest(dir, generateKeyPair().privateKeyPem);
    process.env["OVIS_RELEASES_URL"] = pathToFileURL(join(scratch, "release")).href;
    const unsigned = await launch(["start"]);
    expect(unsigned).toMatchObject({ code: 1, sourced: [] });
    expect(existsSync(join(unsigned.home, "from-source"))).toBe(false);
    rmSync(join(dir, MANIFEST));
    expect((await launch(["status"])).sourced).toEqual([["status"]]);
  });

  it("honors OVIS_FROM_SOURCE, remembers build-step choice for same version, and drops stale/re-checked markers", async () => {
    writeFile(join(scratch, "server", "from-source"), `${version}\n`);
    process.env["OVIS_RELEASES_URL"] = "http://nowhere.invalid";
    expect(await launch(["install"])).toMatchObject({ code: 1, sourced: [] });

    process.env["OVIS_FROM_SOURCE"] = "1";
    expect(await launch(["phone-setup"])).toMatchObject({ code: 7, sourced: [["phone-setup"]] });
    expect(await launch(["install"])).toMatchObject({ code: 7, sourced: [["install"]] });
    delete process.env["OVIS_FROM_SOURCE"];
    expect(await launch(["start"], statusFetch(500))).toMatchObject({ code: 7, sourced: [["start"]] });

    // stale version marker ignored; install without env drops marker
    writeFile(join(scratch, "server", "from-source"), "0.0.1\n");
    expect(await launch(["start"], statusFetch(500))).toMatchObject({ code: 1, sourced: [] });
    writeFile(join(scratch, "server", "from-source"), `${version}\n`);
    expect(await launch(["install"], statusFetch(500))).toMatchObject({ code: 1, sourced: [] });
    expect(existsSync(join(scratch, "server", "from-source"))).toBe(false);

    // older launcher marker without stamp keeps running from source
    writeFile(join(scratch, "server", "from-source"), `${version}\n`);
    expect(await launch(["start"], statusFetch(500))).toMatchObject({ code: 7, sourced: [["start"]] });
    expect(existsSync(join(scratch, "server", "source-build"))).toBe(false);
  });

  it("stamps source-build on success, leaves unfinished on failure/no-repo/dubious-owner/commit-move", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    expect(await build(0)).toEqual({ code: 0, during: "started\n", after: finished });
    delete process.env["OVIS_FROM_SOURCE"];
    expect(await build(0, statusFetch(404))).toEqual({ code: 0, during: "started\n", after: finished });

    process.env["OVIS_FROM_SOURCE"] = "1";
    await withEnv({ GIT_DIR: join(scratch, "no-git") }, async () => {
      expect(await checkoutCommit()).toEqual({ none: "no checkout" });
      expect(await build(0)).toEqual({ code: 0, during: "started\n", after: `${version}\n` });
    });

    await withEnv({ GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: join(scratch, "no-config"), GIT_CONFIG_NOSYSTEM: "1" }, async () => {
      expect(await checkoutCommit()).toMatchObject({ failed: expect.stringMatching(/^fatal: detected dubious ownership in repository at /), trust: expect.stringContaining("git config --global --add safe.directory ") });
      expect(await build(0)).toEqual({ code: 0, during: "started\n", after: "started\n" });
    });

    expect(await build(0)).toMatchObject({ after: finished });
    expect(await build(1)).toEqual({ code: 1, during: "started\n", after: "started\n" });
    delete process.env["OVIS_FROM_SOURCE"];
    expect(await launch(["install"], statusFetch(500))).toMatchObject({ code: 1, sourced: [] });
    expect(existsSync(join(scratch, "server", "source-build"))).toBe(false);

    process.env["OVIS_FROM_SOURCE"] = "1";
    const home = join(scratch, "server");
    const stamped = async (answers: readonly CheckoutCommit[]) => {
      const given = [...answers];
      const code = await main(["install"], { home, source: async () => 0, commit: async () => given.shift()! });
      return { code, after: readFileSync(join(home, "source-build"), "utf8") };
    };
    expect(await stamped([{ commit: "a".repeat(40) }, { commit: "a".repeat(40) }])).toEqual({ code: 0, after: `${version} ${"a".repeat(40)}\n` });
    expect(await stamped([{ commit: "a".repeat(40) }, { commit: "b".repeat(40) }])).toEqual({ code: 0, after: "started\n" });
    for (const answers of [[{ commit: "a".repeat(40) }, { failed: "git exited with 128" }], [{ failed: "git exited with 128" }, { commit: "a".repeat(40) }]] as const) {
      expect(await stamped(answers)).toEqual({ code: 0, after: "started\n" });
    }
  });

  it("reports moved vs changed git answers accurately and stamps version alone in nested folders", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    const home = join(scratch, "server");
    const said: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { said.push(args.join(" ")); };
    try {
      const a = { commit: "a".repeat(40) }, b = { commit: "b".repeat(40) };
      const nested = { none: "nested" } as const, none = { none: "no checkout" } as const;
      for (const [before, after, moved] of [[a, b, true], [none, nested, false], [none, a, false], [a, nested, false]] as const) {
        said.length = 0;
        const given: CheckoutCommit[] = [before, after];
        expect(await main(["install"], { home, source: async () => 0, commit: async () => given.shift()! })).toBe(0);
        expect(readFileSync(join(home, "source-build"), "utf8")).toBe("started\n");
        expect(said.some((line) => line.includes("moved to another commit"))).toBe(moved);
        expect(said.some((line) => line.includes("git's answer for the checkout changed while it was built"))).toBe(!moved);
      }
    } finally { console.error = origError; }

    const around = join(scratch, "around");
    const plugin = join(around, "plugin");
    mkdirSync(plugin, { recursive: true });
    gitInitCommit(around);
    expect(await checkoutCommit(around)).toEqual({ commit: gitHead(around) });
    expect(await checkoutCommit(plugin)).toEqual({ none: "nested" });
    expect(await main(["install"], { home, source: async () => 0, commit: () => checkoutCommit(plugin) })).toBe(0);
    expect(readFileSync(join(home, "source-build"), "utf8")).toBe(`${version}\n`);
  });

  it("prints a quoted safe.directory trust command for distrusted folders and checks cmd.exe quoting", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    const folder = join(scratch, "John Doe's plugin");
    gitInitCommit(folder);
    const set = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: join(scratch, "global-config"), GIT_CONFIG_NOSYSTEM: "1" };
    const said: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { said.push(args.join(" ")); };
    try {
      await withEnv(set, async () => {
        const answer = await checkoutCommit(folder);
        if (!("failed" in answer) || !answer.trust) throw new Error(`no trust command: ${JSON.stringify(answer)}`);
        expect(sourceTrees(folder)).toEqual({ error: "git does not trust this folder (another account owns it), so the binaries cannot be tied to their sources" });
        const home = join(scratch, "server");
        expect(await main(["install"], { home, source: async () => 0, commit: () => checkoutCommit(folder) })).toBe(0);
        expect(readFileSync(join(home, "source-build"), "utf8")).toBe("started\n");
        const lines = said.join("\n").split("\n");
        expect(lines).toContain(answer.trust);
        const shell = process.platform === "win32" ? ["powershell", "-NoProfile", "-Command", answer.trust] : ["sh", "-c", answer.trust];
        expect(Bun.spawnSync(shell, { env: process.env }).exitCode).toBe(0);
        expect(await checkoutCommit(folder)).toEqual({ commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
        if (process.platform === "win32") {
          expect(answer.trustCmd).toBeDefined();
          expect(lines).toContain(answer.trustCmd!);
          rmSync(set.GIT_CONFIG_GLOBAL);
          expect(await checkoutCommit(folder)).toMatchObject({ failed: expect.any(String) });
          const cmd = Bun.spawnSync(["cmd", "/d", "/q"], { env: process.env, stdin: Buffer.from(`${answer.trustCmd}\r\nexit %errorlevel%\r\n`) });
          expect(cmd.exitCode, cmd.stdout.toString()).toBe(0);
          expect(await checkoutCommit(folder)).toEqual({ commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
        } else expect(answer.trustCmd).toBeUndefined();
        expect(await checkoutCommit(join(scratch, "no such dubious ownership folder"))).toEqual({ failed: expect.stringContaining("cannot change to") });
      });
    } finally { console.error = origError; }

    const at = (p: string) => gitFailed(`fatal: detected dubious ownership in repository at '${p}'\n'${p}' is owned by:`, "win32");
    expect(at("C:/Users/John O'Brien/plugin")).toMatchObject({ trust: "git config --global --add safe.directory 'C:/Users/John O''Brien/plugin'", trustCmd: `git config --global --add safe.directory "C:/Users/John O'Brien/plugin"` });
    for (const p of ["C:/100%done/plugin", "C:/work/!USER!/plugin"]) expect(at(p)).not.toHaveProperty("trustCmd");
    expect(gitFailed("fatal: detected dubious ownership in repository at '/home/x/it''s'", "linux")).not.toHaveProperty("trustCmd");
  });

  it("runs without git on PATH and skips release lookup when sources cannot be tied", async () => {
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    const home = join(scratch, "server");
    const script = `const { main } = await import(${JSON.stringify(join(import.meta.dir, "plugin-launch.ts"))});
const { sourceTrees } = await import(${JSON.stringify(join(import.meta.dir, "server-manifest.ts"))});
const { readFileSync } = await import("node:fs");
const home = ${JSON.stringify(home)}, calls = [], source = async (c) => { calls.push(c); return 0; };
const install = await main(["install"], { home, source });
const stamp = readFileSync(${JSON.stringify(join(home, "source-build"))}, "utf8");
delete process.env.OVIS_FROM_SOURCE;
const status = await main(["status"], { home, source });
console.log(JSON.stringify({ install, stamp, status, calls, trees: sourceTrees() }));`;
    const { out, err, exitCode } = await spawnText([process.execPath, "-e", script], { env: { ...process.env, PATH: bin, OVIS_FROM_SOURCE: "1" } });
    expect(exitCode, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ install: 0, stamp: "started\n", status: 0, calls: ["install", "status"], trees: { error: "git is not on PATH, so the binaries cannot be tied to their sources" } });
    expect(err).toContain("git could not read the checkout's commit (git is not on PATH)");

    scratch = pool.make();
    const asked: string[] = [];
    const code = await main(["install"], { home: join(scratch, "server"), fetchFile: offline(asked), sources: { error: "git is not on PATH, so the binaries cannot be tied to their sources" }, source: async () => 0, commit: async () => ({ failed: "git is not on PATH" }) });
    expect({ code, asked, stamp: readFileSync(join(scratch, "server", "source-build"), "utf8") }).toEqual({ code: 0, asked: [], stamp: "started\n" });

    scratch = pool.make();
    expect(await launch(["start"], offline(asked))).toMatchObject({ code: 1, sourced: [] });
    expect(asked).toEqual([`https://github.com/devswha/ovis/releases/download/v${version}/ovis-server.json`]);
  });

  it.each([
    ["its client is gone", (dir: string) => rmSync(join(dir, "dist", "index.html"))],
    ["its packages are gone", (dir: string) => rmSync(join(dir, "node_modules"), { recursive: true })],
    ["a later build was cut off", (dir: string) => stampIn(dir, "started")],
  ] as const)("stops and reports a running server from an untied checkout once %s", async (_state, unfinish) => {
    const dir = checkout();
    const server = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1 << 30)"], { stdout: "ignore", stderr: "ignore" });
    try {
      writeFileSync(join(dir, "server.pid"), String(server.pid));
      unfinish(dir);
      const status = await startIn(dir, { command: "status" });
      expect(status).toMatchObject({ code: 0, asked: [], ran: "status", marker: false });
      expect(status.out).toContain(`running (pid ${server.pid})`);
      expect(await startIn(dir, { command: "stop" })).toMatchObject({ code: 0, asked: [], ran: "stop", marker: false });
      expect(await Promise.race([server.exited.then(() => "stopped"), Bun.sleep(10_000).then(() => "still running")])).toBe("stopped");
    } finally { server.kill(); }
  });

  const uncommitted = { error: "server/ or shared/ has changes that are not committed, so the binaries would not be built from HEAD's sources" };
  it.each([
    ["another version", true, `0.1.0 ${"a".repeat(40)}`, (_dir: string) => ["version 0.1.0", `version ${version}`]],
    ["another commit", true, `${version} ${"a".repeat(40)}`, (dir: string) => ["commit aaaaaaaaaaaa", `commit ${gitHead(dir).slice(0, 12)}`]],
    ["another version", false, `0.1.0 ${"a".repeat(40)}`, (_dir: string) => ["version 0.1.0", `version ${version}`]],
    ["another commit", false, `${version} ${"a".repeat(40)}`, (dir: string) => ["commit aaaaaaaaaaaa", `commit ${gitHead(dir).slice(0, 12)}`]],
  ] as const)("starts a complete build of %s (tied=%p) saying how to rebuild", async (_what, tied, stamp, said) => {
    const dir = checkout({ git: true });
    stampIn(dir, stamp);
    const result = await startIn(dir, tied ? { git: true, releases: noCompiledServer() } : { git: true, sources: uncommitted });
    expect(result).toMatchObject({ code: 0, asked: [], ran: "start", marker: tied });
    const line = result.err.split("\n").find((t) => t.includes("this checkout's build is of")) ?? "";
    const [built, now] = said(dir);
    expect(line.indexOf(built)).toBeGreaterThan(-1);
    expect(line.indexOf(now)).toBeGreaterThan(line.indexOf(built));
    expect(line).toContain(process.platform === "win32" ? "$env:OVIS_FROM_SOURCE = '1'; bun " : "OVIS_FROM_SOURCE=1 bun ");
    expect(result.err.indexOf(line)).toBeLessThan(result.err.indexOf("so this checkout runs"));
  });

  it("requires a complete build when release has no compiled server or incompatible manifest", async () => {
    const dir = checkout({ git: true, client: false });
    const releases = noCompiledServer();
    const start = await startIn(dir, { git: true, releases });
    expect(start).toMatchObject({ code: 1, ran: null, marker: false });
    expect(start.err).toContain("ships no compiled server");
    expect(start.err).toContain("no dist/index.html");
    for (const command of ["stop", "status"]) expect(await startIn(dir, { git: true, releases, command })).toMatchObject({ code: 0, ran: command, marker: false });
    expect(await startIn(dir, { git: true, releases })).toMatchObject({ code: 1, ran: null, marker: false });
    writeFile(join(dir, "dist", "index.html"), "");
    expect(await startIn(dir, { git: true, releases })).toMatchObject({ code: 0, ran: "start", marker: true });

    for (const [said, write] of [
      ["shape from before schema 1", (d: string) => writeFile(join(d, MANIFEST), JSON.stringify({ version }))],
      ["other git trees", writeReleaseAssets],
    ] as const) {
      const keys = generateKeyPair();
      const cdir = checkout({ git: true, client: false, key: keys.publicKey });
      const relRoot = pool.make("ovis-plugin-launch-rel-");
      const release = join(relRoot, `v${version}`);
      write(release);
      signManifest(release, keys.privateKeyPem);
      const rUrl = pathToFileURL(relRoot).href;
      const bad = await startIn(cdir, { git: true, releases: rUrl });
      expect(bad).toMatchObject({ code: 1, ran: null, marker: false });
      expect(bad.err).toContain(said);
      expect(bad.err).toContain("no dist/index.html");
      writeFile(join(cdir, "dist", "index.html"), "");
      expect(await startIn(cdir, { git: true, releases: rUrl })).toMatchObject({ code: 0, ran: "start", marker: true });
    }
  });

  it("stops and reports a running server when tied release is unreachable, and handles offline/untied starts", async () => {
    const dir = checkout({ git: true });
    const server = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1 << 30)"], { stdout: "ignore", stderr: "ignore" });
    try {
      writeFileSync(join(dir, "server.pid"), String(server.pid));
      const start = await startIn(dir, { git: true });
      expect(start).toMatchObject({ code: 1, ran: null, marker: false });
      expect(start.err).toContain("could not install the server");
      const status = await startIn(dir, { git: true, command: "status" });
      expect(status).toMatchObject({ code: 0, ran: "status", marker: false });
      expect(status.asked).toEqual([`https://releases.invalid/v${version}/ovis-server.json`]);
      expect(status.out).toContain(`running (pid ${server.pid})`);
      expect(await startIn(dir, { git: true, command: "stop" })).toMatchObject({ code: 0, ran: "stop", marker: false });
      expect(await Promise.race([server.exited.then(() => "stopped"), Bun.sleep(10_000).then(() => "still running")])).toBe("stopped");
    } finally { server.kill(); }

    const finishedDir = checkout({ stamp: `${version} ${"a".repeat(40)}` });
    expect(await startIn(finishedDir)).toMatchObject({ code: 0, asked: [], ran: "start", marker: false });
    expect(readFileSync(join(finishedDir, ".ovis", "server", "source-build"), "utf8")).toBe(`${version} ${"a".repeat(40)}\n`);

    for (const [given, missing] of [
      [{ client: false }, "no dist/index.html"],
      [{ packages: false }, "no node_modules"],
      [{ stamp: "started" }, "its last build did not finish"],
    ] as const) {
      const res = await startIn(checkout(given));
      expect(res).toMatchObject({ code: 1, asked: [], ran: null, marker: false });
      expect(res.err).toContain(missing);
      expect(res.err).toContain("OVIS_FROM_SOURCE");
    }

    for (const why of ["not a git checkout, so the binaries cannot be tied to their sources", uncommitted.error]) {
      expect(await startIn(checkout(), { git: true, sources: { error: why } })).toMatchObject({ code: 0, asked: [], ran: "start", marker: false });
    }

    const backDir = checkout({ git: true });
    expect(await startIn(backDir)).toMatchObject({ code: 0, ran: "start", marker: false });
    const back = await startIn(backDir, { git: true, releases: noCompiledServer() });
    expect(back.err).toContain("ships no compiled server");
    expect(back).toMatchObject({ code: 0, ran: "start", marker: true });
  });
});

describe("the launcher's child", () => {
  const posix = it.skipIf(process.platform === "win32");
  const launcherModule = JSON.stringify(join(import.meta.dir, "plugin-launch.ts"));
  const spawnLauncher = (script: string, env: Record<string, string> = {}) =>
    Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, ...env }, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr")) });
  const said = () => readFileSync(join(scratch, "stderr"), "utf8");
  function cleanUp(launcher: ReturnType<typeof spawnLauncher>, pidFile: string): void {
    launcher.kill("SIGKILL");
    const child = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    if (child > 0 && isAlive(child)) process.kill(child, "SIGKILL");
  }

  posix("forwards SIGTERM to child and exits with child's status", async () => {
    const pidFile = join(scratch, "child");
    const launcher = spawnLauncher(`const { run } = await import(${launcherModule});
process.exit(await run(["sh", "-c", 'trap "exit 3" TERM; echo $$ > ${pidFile}; echo up; while :; do sleep 0.05; done']));`);
    try {
      const up = await within(launcher.stdout.getReader().read(), "the child never started");
      expect(new TextDecoder().decode(up.value)).toBe("up\n");
      launcher.kill("SIGTERM");
      const code = await within(launcher.exited, "the launcher never exited");
      expect({ code, childLeft: isAlive(Number(readFileSync(pidFile, "utf8"))) }, said()).toEqual({ code: 3, childLeft: false });
    } finally { cleanUp(launcher, pidFile); }
  }, 30_000);

  posix.each([["SIGTERM", 3], ["SIGHUP", 4]] as const)("forwards %s arriving immediately at spawn", async (signal, exit) => {
    const pidFile = join(scratch, "child"), sent = join(scratch, "sent"), name = signal.slice(3);
    const launcher = spawnLauncher(`import { existsSync } from "node:fs";
let spawned = false; const spawn = Bun.spawn;
Bun.spawn = (...args) => { spawned = true; return spawn(...args); };
process.on("newListener", (event) => {
  if (event !== "${signal}" || !spawned) return;
  for (const deadline = Date.now() + 10_000; !existsSync(${JSON.stringify(sent)});) if (Date.now() > deadline) throw new Error("the child never sent the signal");
});
const { run } = await import(${launcherModule});
process.exit(await run(["sh", "-c", 'trap "exit ${exit}" ${name}; echo $$ > ${pidFile}; kill -${name} $PPID; : > ${sent}; while :; do sleep 0.05; done']));`);
    try {
      const code = await within(launcher.exited, "the launcher never exited");
      expect({ code, childLeft: isAlive(Number(readFileSync(pidFile, "utf8"))) }, said()).toEqual({ code: exit, childLeft: false });
    } finally { cleanUp(launcher, pidFile); }
  }, 30_000);

  posix.each([["SIGTERM", 143], ["SIGHUP", 129]] as const)("stops further build steps after %s on an already-ended step", async (signal, exit) => {
    const second = join(scratch, "second-step"), pidFile = join(scratch, "child");
    const launcher = spawnLauncher(`const spawn = Bun.spawn; let steps = 0;
Bun.spawn = (argv, options) => {
  if (argv[0] !== process.execPath) return spawn(argv, options);
  if (++steps > 1) return spawn(["sh", "-c", ": >> ${second}"], options);
  process.kill(process.pid, "${signal}");
  const child = spawn(["true"], options);
  for (const deadline = Date.now() + 10_000; !/^(Z|$)/.test(Bun.spawnSync(["ps", "-o", "stat=", "-p", String(child.pid)]).stdout.toString().trim());) if (Date.now() > deadline) throw new Error("the first step never ended");
  return child;
};
const { main } = await import(${launcherModule});
process.exit(await main(["install"], { home: ${JSON.stringify(join(scratch, "server"))} }));`, { OVIS_FROM_SOURCE: "1" });
    try {
      const code = await within(launcher.exited, "the launcher never exited");
      expect({ code, secondStep: existsSync(second) }, said()).toEqual({ code: exit, secondStep: false });
    } finally { cleanUp(launcher, pidFile); }
  }, 30_000);

  posix("reports first of two signals during a build step and does not leak earlier run signals", async () => {
    const second = join(scratch, "second-step"), pidFile = join(scratch, "child");
    const first = spawnLauncher(`const spawn = Bun.spawn; let steps = 0;
Bun.spawn = (argv, options) => {
  if (argv[0] !== process.execPath) return spawn(argv, options);
  if (++steps > 1) return spawn(["sh", "-c", ": >> ${second}"], options);
  return spawn(["sh", "-c", 'trap "kill -HUP $PPID" TERM; trap "exit 0" HUP; echo $$ > ${pidFile}; kill -TERM $PPID; while :; do sleep 0.05; done'], options);
};
const { main } = await import(${launcherModule});
process.exit(await main(["install"], { home: ${JSON.stringify(join(scratch, "server"))} }));`, { OVIS_FROM_SOURCE: "1" });
    try {
      const code = await within(first.exited, "the launcher never exited");
      expect({ code, secondStep: existsSync(second) }, said()).toEqual({ code: 143, secondStep: false });
    } finally { cleanUp(first, pidFile); }

    const next = spawnLauncher(`const { main, run } = await import(${launcherModule});
const first = await run(["sh", "-c", 'echo $$ > ${pidFile}; kill -TERM $PPID; while :; do sleep 0.05; done']);
const spawn = Bun.spawn; let steps = 0;
Bun.spawn = (argv, options) => argv[0] !== process.execPath ? spawn(argv, options) : (steps++, spawn(["true"], options));
const code = await main(["install"], { home: ${JSON.stringify(join(scratch, "server"))} });
console.log(JSON.stringify({ first, code, steps })); process.exit(0);`, { OVIS_FROM_SOURCE: "1" });
    try {
      const [out, code] = await within(Promise.all([new Response(next.stdout).text(), next.exited]), "the launcher never exited");
      expect(code, said()).toBe(0);
      expect(JSON.parse(out)).toEqual({ first: 143, code: 0, steps: 3 });
    } finally { cleanUp(next, pidFile); }
  }, 30_000);

  posix("exits with 128 + signal number for killed child", async () => {
    for (const [signal, code] of [["KILL", 137], ["QUIT", 131], ["TERM", 143]] as const) expect([signal, await run(["sh", "-c", `kill -${signal} $$`])]).toEqual([signal, code]);
  });
});
