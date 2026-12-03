import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initGitRepo, sha256, withTempDirSync, writeFiles, writeStub } from "./ci-workflow.test-helpers.ts";
import { ACP_KEEPER, architectures, assetFile, crateTree, expectedArchitectures, install, OVIS_LAUNCHER, PTY_HOST, TREE_RELEASE, type Manifest, type Part } from "./pty-sidecar.ts";
import { DIST_ARCHIVE, generateKeyPair, PTY_ASSETS, RELEASE_PUBLIC_KEY, releaseFile, SERVER_PLATFORMS, signManifest, writeManifest } from "./server-manifest.ts";

const version = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
const HOST = "#!/bin/sh\nprintf 'pty-sidecar: usage: fixture\\n' >&2\nexit 2\n";
const KEEPER = "#!/bin/sh\nprintf 'Usage: ovis-acp-keeper ROOT -- AGENT\\n' >&2\nexit 2\n";
const LAUNCHER = "#!/bin/sh\nprintf 'Usage: ovis-launcher PLAN-COMMAND\\n' >&2\nexit 2\n";

const treeOf = (part: Part): string => {
  const src = crateTree(undefined, part.crate);
  return "tree" in src ? src.tree : "";
};

describe("install", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovis-pty-sidecar-install-"));
  const files = new Map<string, string>();
  let server: ReturnType<typeof Bun.serve>;
  let releases = "";
  const [tree, keeperTree, launcherTree] = [treeOf(PTY_HOST), treeOf(ACP_KEEPER), treeOf(OVIS_LAUNCHER)];
  const trees = new Map<Part, string>([[PTY_HOST, tree], [ACP_KEEPER, keeperTree], [OVIS_LAUNCHER, launcherTree]]);
  const bins = new Map<Part, string>([[PTY_HOST, HOST], [ACP_KEEPER, KEEPER], [OVIS_LAUNCHER, LAUNCHER]]);

  const publish = (binary: string, manifest: Partial<Manifest> = {}, opts: { part?: Part; at?: string; platform?: string } = {}) => {
    const part = opts.part ?? PTY_HOST;
    const platform = opts.platform ?? "linux-x64";
    const at = opts.at ?? `/v${version}`;
    const file = assetFile(part, platform === "win32-x64" ? "windows-x64" : platform);
    files.set(`${at}/${file}`, binary);
    files.set(`${at}/${part.name}.json`, JSON.stringify({
      version, crate: trees.get(part)!, assets: { [platform]: { file, sha256: sha256(bins.get(part)!) } }, ...manifest,
    }));
  };
  const target = (name = "ovis-pty-sidecar") => join(dir, crypto.randomUUID(), name);

  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
      const body = files.get(new URL(req.url).pathname);
      return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
    } });
    releases = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => { void server.stop(true); rmSync(dir, { recursive: true, force: true }); });

  it("installs a verified host, keeps it on rerun, and removes unverified leftovers on failed rerun", async () => {
    publish(HOST);
    const path = target();
    expect((await install({ releases, target: path, platform: "linux-x64" })).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(HOST);
    expect(await install({ releases, target: path, platform: "linux-x64" })).toEqual({ ok: true, message: expect.stringContaining("already installed") });

    files.clear();
    expect((await install({ releases, target: path, platform: "linux-x64" })).ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(HOST);
    writeFileSync(path, `${HOST}# replaced\n`);
    const stale = await install({ releases, target: path, platform: "linux-x64" });
    expect(stale.message).toContain("removed the unverified");
    expect([existsSync(path), existsSync(`${path}.json`)]).toEqual([false, false]);
  });

  it("refuses tampered, mismatched-crate, non-runnable, malformed-manifest, missing-git, and unwritable installs", async () => {
    const other = "#!/bin/sh\nexit 0\n";
    for (const [setup, needle, checkParent] of [
      [() => publish(`${HOST}# tampered\n`), "does not match its SHA-256", true],
      [() => publish(HOST, { crate: "0".repeat(40) }), "other crates/pty-sidecar sources", false],
      [() => publish(other, { assets: { "linux-x64": { file: "ovis-pty-sidecar-linux-x64", sha256: sha256(other) } } }), "does not run on this PC", false],
    ] as const) {
      setup();
      const path = target();
      const result = await install({ releases, target: path, platform: "linux-x64" });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(needle);
      expect(existsSync(path)).toBe(false);
      if (checkParent) expect(existsSync(join(path, ".."))).toBe(false);
    }

    for (const body of ["null", "[]", JSON.stringify({ version: "0.0.0", crate: tree, assets: {} }), JSON.stringify({ version, crate: tree, assets: { "linux-x64": null } })]) {
      files.set(`/v${version}/ovis-pty-sidecar.json`, body);
      expect((await install({ releases, target: target(), platform: "linux-x64" })).ok).toBe(false);
    }

    const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => { throw Object.assign(new Error('Executable not found in $PATH: "git"'), { code: "ENOENT" }); });
    try {
      const noGit = await install({ releases, target: target(), platform: "linux-x64" });
      expect(noGit.ok).toBe(false);
      expect(noGit.message).toContain("git");
    } finally { spawn.mockRestore(); }

    publish(HOST);
    const blocked = join(dir, crypto.randomUUID());
    writeFileSync(blocked, "a file where the directory would go");
    const fsFail = await install({ releases, target: join(blocked, "ovis-pty-sidecar"), platform: "linux-x64" });
    expect(fsFail.ok).toBe(false);
    expect(fsFail.message).toContain("could not install");
  });

  it("falls back to the crate tree prerelease and reports missing releases or platforms", async () => {
    files.clear();
    publish(HOST, { crate: "0".repeat(40) });
    const at = `/${TREE_RELEASE}${tree}`;
    publish(HOST, { version: "0.0.1" }, { at });
    const path = target();
    expect(await install({ releases, target: path, platform: "linux-x64" })).toEqual({ ok: true, message: expect.stringContaining(`prerelease ${TREE_RELEASE}`) });
    expect(readFileSync(path, "utf8")).toBe(HOST);
    expect(JSON.parse(readFileSync(`${path}.json`, "utf8"))).toMatchObject({ crate: tree, version });

    publish(HOST, { version: "0.0.1", crate: "1".repeat(40) }, { at });
    expect((await install({ releases, target: target(), platform: "linux-x64" })).ok).toBe(false);
    publish(`${HOST}# tampered\n`, { version: "0.0.1" }, { at });
    const tampered = await install({ releases, target: target(), platform: "linux-x64" });
    expect([tampered.ok, tampered.message.includes("does not match its SHA-256")]).toEqual([false, true]);

    files.clear();
    expect((await install({ releases, target: target(), platform: "linux-x64" })).message).toContain("HTTP 404");
    expect((await install({ releases, target: target(), platform: "win32-x64" })).message).toContain("no Rust PTY host for win32-x64");
    expect((await install({ releases, target: target(), platform: "win32-x64", part: ACP_KEEPER })).message).toContain("no ACP keeper for win32-x64");
  });

  describe.skipIf(!launcherTree || !keeperTree)("the Ovis launcher", () => {
    it("installs on Linux and Windows, refuses wrong binary, and requires the 3-tree prerelease", async () => {
      files.clear();
      publish(LAUNCHER, {}, { part: OVIS_LAUNCHER });
      const path = target("ovis-launcher");
      expect(await install({ releases, target: path, platform: "linux-x64", part: OVIS_LAUNCHER })).toEqual({ ok: true, message: expect.stringContaining("installed the Ovis launcher") });
      expect(JSON.parse(readFileSync(`${path}.json`, "utf8"))).toEqual({ crate: launcherTree, sha256: sha256(LAUNCHER), version });

      files.clear();
      publish(LAUNCHER, {}, { part: OVIS_LAUNCHER, platform: "win32-x64" });
      expect((await install({ releases, target: target("ovis-launcher"), platform: "win32-x64", part: OVIS_LAUNCHER })).ok).toBe(true);

      files.clear();
      publish(KEEPER, { assets: { "linux-x64": { file: "ovis-launcher-linux-x64", sha256: sha256(KEEPER) } } }, { part: OVIS_LAUNCHER });
      const refused = target("ovis-launcher");
      expect((await install({ releases, target: refused, platform: "linux-x64", part: OVIS_LAUNCHER })).message).toContain("does not run on this PC");
      expect(existsSync(refused)).toBe(false);

      files.clear();
      publish(LAUNCHER, { crate: "0".repeat(40) }, { part: OVIS_LAUNCHER });
      publish(LAUNCHER, { crate: "1".repeat(40) }, { part: OVIS_LAUNCHER, at: `/${TREE_RELEASE}${tree}-${keeperTree}` });
      publish(LAUNCHER, { version: "0.0.1" }, { part: OVIS_LAUNCHER, at: `/${TREE_RELEASE}${tree}-${keeperTree}-${launcherTree}` });
      const pre = target("ovis-launcher");
      expect((await install({ releases, target: pre, platform: "linux-x64", part: OVIS_LAUNCHER })).ok).toBe(true);
      expect(readFileSync(pre, "utf8")).toBe(LAUNCHER);
    });
  });

  describe("the ACP keeper", () => {
    it("installs independently of the host, refuses wrong binary/crate, and uses the 2-tree prerelease", async () => {
      files.clear();
      publish(HOST);
      publish(KEEPER, {}, { part: ACP_KEEPER });
      const [hostPath, keeperPath] = [target(), target("ovis-acp-keeper")];
      const both = await Promise.all([install({ releases, target: hostPath, platform: "linux-x64" }), install({ releases, target: keeperPath, platform: "linux-x64", part: ACP_KEEPER })]);
      expect(both).toEqual([{ ok: true, message: expect.stringContaining("Rust PTY host") }, { ok: true, message: expect.stringContaining("installed the ACP keeper") }]);
      expect(readFileSync(keeperPath, "utf8")).toBe(KEEPER);
      expect(JSON.parse(readFileSync(`${keeperPath}.json`, "utf8"))).toEqual({ crate: keeperTree, sha256: sha256(KEEPER), version });

      publish(`${KEEPER}# tampered\n`, {}, { part: ACP_KEEPER });
      const broken = await Promise.all([install({ releases, target: target(), platform: "linux-x64" }), install({ releases, target: target("ovis-acp-keeper"), platform: "linux-x64", part: ACP_KEEPER })]);
      expect(broken.map((r) => r.ok)).toEqual([true, false]);
      expect(broken[1]!.message).toContain("does not match its SHA-256");

      publish(KEEPER, {}, { part: ACP_KEEPER });
      publish(`${HOST}# tampered\n`);
      const other = await Promise.all([install({ releases, target: target(), platform: "linux-x64" }), install({ releases, target: target("ovis-acp-keeper"), platform: "linux-x64", part: ACP_KEEPER })]);
      expect(other.map((r) => r.ok)).toEqual([false, true]);

      files.clear();
      publish(HOST, { assets: { "linux-x64": { file: "ovis-acp-keeper-linux-x64", sha256: sha256(HOST) } } }, { part: ACP_KEEPER });
      expect((await install({ releases, target: target("ovis-acp-keeper"), platform: "linux-x64", part: ACP_KEEPER })).message).toContain("does not run on this PC");
      publish(KEEPER, { crate: tree }, { part: ACP_KEEPER });
      expect((await install({ releases, target: target("ovis-acp-keeper"), platform: "linux-x64", part: ACP_KEEPER })).message).toContain("other crates/acp-keeper sources");

      files.clear();
      publish(KEEPER, { crate: "0".repeat(40) }, { part: ACP_KEEPER });
      publish(KEEPER, { crate: "1".repeat(40) }, { part: ACP_KEEPER, at: `/${TREE_RELEASE}${tree}` });
      publish(KEEPER, { version: "0.0.1" }, { part: ACP_KEEPER, at: `/${TREE_RELEASE}${tree}-${keeperTree}` });
      const pre = target("ovis-acp-keeper");
      expect(await install({ releases, target: pre, platform: "linux-x64", part: ACP_KEEPER })).toEqual({ ok: true, message: expect.stringContaining(`prerelease ${TREE_RELEASE}${tree.slice(0, 12)}`) });
      expect(readFileSync(pre, "utf8")).toBe(KEEPER);
    });
  });
});

describe.skipIf(!treeOf(PTY_HOST) || !treeOf(ACP_KEEPER) || !treeOf(OVIS_LAUNCHER))("manifest", () => {
  const MANIFEST_CLI = join(import.meta.dir, "pty-sidecar.ts");
  const withSet = (extra: string[], body: (dir: string) => void) => withTempDirSync("ovis-pty-sidecar-manifest-", (dir) => {
    const entries: Record<string, string> = {};
    for (const name of ["ovis-pty-sidecar", "ovis-acp-keeper"]) for (const a of ["linux-x64", "linux-arm64", "darwin-universal"]) entries[`${name}-${a}`] = `${name} ${a}`;
    for (const a of OVIS_LAUNCHER.assets) entries[assetFile(OVIS_LAUNCHER, a)] = `ovis-launcher ${a}`;
    for (const name of extra) entries[name] = "x";
    writeFiles(dir, entries);
    body(dir);
  });

  it("writes manifests for each binary and SHA256SUMS, and refuses unexpected files", () => {
    withSet([], (dir) => {
      expect(Bun.spawnSync([process.execPath, MANIFEST_CLI, "manifest", dir], { stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
      for (const [name, part] of [["ovis-pty-sidecar", PTY_HOST], ["ovis-acp-keeper", ACP_KEEPER]] as const) {
        const m = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as Manifest;
        expect([m.version, m.crate, Object.keys(m.assets).sort()]).toEqual([version, treeOf(part), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]]);
        expect(m.assets["darwin-arm64"]).toEqual({ file: `${name}-darwin-universal`, sha256: sha256(`${name} darwin-universal`) });
      }
      const launcher = JSON.parse(readFileSync(join(dir, "ovis-launcher.json"), "utf8")) as Manifest;
      expect([launcher.crate, Object.keys(launcher.assets).sort()]).toEqual([treeOf(OVIS_LAUNCHER), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]]);
      expect(launcher.assets["win32-x64"]).toEqual({ file: "ovis-launcher-windows-x64.exe", sha256: sha256("ovis-launcher windows-x64") });
      const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split("\n");
      expect(sums).toHaveLength(10);
      expect(sums).toContain(`${sha256("ovis-acp-keeper linux-x64")}  ovis-acp-keeper-linux-x64`);
    });

    withSet(["ovis-acp-keeper-win32-x64"], (dir) => {
      const run = Bun.spawnSync([process.execPath, MANIFEST_CLI, "manifest", dir], { stdout: "pipe", stderr: "pipe" });
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain("Unexpected files");
      expect(existsSync(join(dir, "ovis-acp-keeper.json"))).toBe(false);
    });
  });
});

describe("pty-sidecar-attach.sh", () => {
  const ATTACH = join(import.meta.dir, "pty-sidecar-attach.sh");
  const LAUNCHERS = ["ovis-launcher-linux-x64", "ovis-launcher-linux-arm64", "ovis-launcher-darwin-universal", "ovis-launcher-windows-x64.exe"];
  function attach(view: string | null, signed?: "good" | "changed", launcher = false): { code: number; uploads: string[]; stderr: string } {
    return withTempDirSync("ovis-pty-attach-", (dir) => {
      const set = join(dir, "set");
      const entries: Record<string, string> = { "ovis-pty-sidecar.json": JSON.stringify({ version }), "ovis-acp-keeper.json": "metadata", "ovis-launcher.json": "metadata", SHA256SUMS: "metadata" };
      for (const b of PTY_ASSETS) for (const p of ["ovis-pty-sidecar", "ovis-acp-keeper"]) entries[`${p}-${b}`] = p + b;
      for (const file of LAUNCHERS) entries[file] = file;
      writeFiles(set, entries);
      const docs = join(dir, "docs");
      mkdirSync(docs);
      let script = ATTACH;
      if (signed) {
        const key = generateKeyPair();
        for (const b of PTY_ASSETS) for (const p of ["ovis-pty-sidecar", "ovis-acp-keeper"]) copyFileSync(join(set, `${p}-${b}`), join(docs, `${p}-${b}`));
        if (launcher) for (const file of LAUNCHERS) copyFileSync(join(set, file), join(docs, file));
        for (const file of [...SERVER_PLATFORMS.map(releaseFile), DIST_ARCHIVE]) writeFileSync(join(docs, file), file);
        writeManifest(docs, { version, sources: { server: "a".repeat(40), shared: "b".repeat(40) } });
        signManifest(docs, key.privateKeyPem);
        script = join(dir, "pty-sidecar-attach.sh");
        for (const f of ["pty-sidecar-attach.sh", "verify-repair.ts", "release-assets.ts", "server-release-files.ts", "server-manifest.ts"]) copyFileSync(join(import.meta.dir, f), join(dir, f));
        const verifier = join(dir, "server-manifest.ts");
        writeFileSync(verifier, readFileSync(verifier, "utf8").replace(RELEASE_PUBLIC_KEY, key.publicKey));
        if (signed === "changed") writeFileSync(join(set, "ovis-acp-keeper-linux-arm64"), "different build");
      }
      const bin = join(dir, "bin");
      const [log, assets] = [join(dir, "gh.log"), join(dir, "assets.txt")];
      if (view !== null) writeFileSync(assets, `${view}\n`);
      const answer = view === null ? 'echo "HTTP 502: Bad Gateway" >&2; exit 1' : `cat "${assets}"`;
      writeStub(bin, "gh", `echo "$*" >> "${log}"\ncase "$2" in view) ${answer} ;; download) cp "${docs}/$5" "$7" ;; upload) exit 0 ;; esac\n`);
      const run = Bun.spawnSync(["bash", script, `v${version}`, set], { env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` }, stdout: "pipe", stderr: "pipe" });
      const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
      return { code: run.exitCode, uploads: calls.filter((c) => c.startsWith("release upload")), stderr: run.stderr.toString() };
    });
  }

  it.each([
    ["unauthenticated keeper companion", "ovis-acp-keeper-server.json\novis-acp-keeper-server.json.sig", undefined, false, null],
    ["rebuilt keeper differs from published bytes", "ovis-acp-keeper-server.json", "changed", false, null],
    ["release lookup fails", null, undefined, false, "nothing was uploaded"],
    ["release already has the host", "ovis-pty-sidecar-linux-x64\novis-pty-sidecar.json", undefined, false, null],
    ["launcher missing companion", "ovis-acp-keeper-server.json\novis-launcher-linux-x64", "good", false, null],
  ] as [string, string | null, "good" | "changed" | undefined, boolean, string | null][])("refuses upload when %s", (_label, view, signed, launcher, stderr) => {
    const result = attach(view, signed, launcher);
    expect(result.code).not.toBe(0);
    expect(result.uploads).toEqual([]);
    if (stderr) expect(result.stderr).toContain(stderr);
  });

  it("uploads host alone for unsigned releases, keeper+host in order for signed, and launchers when signed", () => {
    const hostOnly = attach("Ovis.dmg");
    expect([hostOnly.code, hostOnly.uploads.length]).toEqual([0, 2]);
    expect(hostOnly.uploads.join(" ")).not.toContain("ovis-acp-keeper");

    const signed = attach("ovis-acp-keeper-server.json", "good");
    expect([signed.code, signed.uploads.length]).toEqual([0, 3]);
    expect(signed.uploads[0]).toContain("--clobber");
    expect(signed.uploads[0]).toMatch(/ovis-pty-sidecar-linux-x64 .*ovis-acp-keeper-linux-x64 .*SHA256SUMS/);
    expect(signed.uploads[0]).not.toContain(".json");
    expect(signed.uploads[0]).not.toContain("ovis-launcher");
    expect(signed.uploads[1]).toMatch(/ovis-acp-keeper\.json --clobber$/);
    expect(signed.uploads[2]).toMatch(/ovis-pty-sidecar\.json$/);

    const withLaunchers = attach("ovis-acp-keeper-server.json\novis-launcher-server.json", "good", true);
    expect(withLaunchers.code, withLaunchers.stderr).toBe(0);
    expect(withLaunchers.uploads).toHaveLength(4);
    expect(withLaunchers.uploads[0]).toMatch(/ovis-acp-keeper-linux-x64 .*ovis-launcher-windows-x64\.exe .*SHA256SUMS --clobber$/);
    expect(withLaunchers.uploads[2]).toMatch(/ovis-launcher\.json --clobber$/);
    expect(withLaunchers.uploads[3]).toMatch(/ovis-pty-sidecar\.json$/);
  });
});

describe("crateTree and architectures", () => {
  it("refuses crate sources that differ from HEAD", () => {
    withTempDirSync("ovis-pty-sidecar-git-", (dir) => {
      const repo = initGitRepo(dir, { "crates/pty-sidecar/src/main.rs": "fn main() {}\n" }, "crate");
      expect("tree" in crateTree(dir)).toBe(true);
      repo.write({ "crates/pty-sidecar/src/main.rs": "fn main() { loop {} }\n" });
      expect(crateTree(dir)).toEqual({ error: expect.stringContaining("not committed") });
      repo.git("checkout", "-q", "--", ".");
      repo.write({ "crates/pty-sidecar/src/extra.rs": "" });
      expect(crateTree(dir)).toEqual({ error: expect.stringContaining("not committed") });
      expect(crateTree(dir, ACP_KEEPER.crate)).toEqual({ error: expect.stringContaining("not a git checkout") });
      repo.commit("keeper", { "crates/acp-keeper/src/main.rs": "fn main() {}\n" });
      expect("tree" in crateTree(dir, ACP_KEEPER.crate)).toBe(true);
    });
  });

  it("reads ELF and Mach-O headers, every slice of a universal file, and expects them per target", () => {
    withTempDirSync("ovis-pty-sidecar-arch-", (dir) => {
      const file = (bytes: Buffer) => { const p = join(dir, crypto.randomUUID()); writeFileSync(p, Buffer.concat([bytes, Buffer.alloc(64)])); return p; };
      const elf = Buffer.alloc(20); elf.writeUInt32BE(0x7f454c46, 0); elf.writeUInt16LE(0xb7, 18);
      expect(architectures(file(elf))).toEqual(["elf-aarch64"]);
      const fat = Buffer.alloc(48); fat.writeUInt32BE(0xcafebabe, 0); fat.writeUInt32BE(2, 4); fat.writeUInt32BE(0x0100000c, 8); fat.writeUInt32BE(0x01000007, 28);
      expect(architectures(file(fat)).sort()).toEqual(expectedArchitectures(["aarch64-apple-darwin", "x86_64-apple-darwin"]));
      expect(expectedArchitectures(["x86_64-unknown-linux-musl"])).toEqual(["elf-x86_64"]);
      expect(architectures(file(Buffer.from("#!/bin/sh\n")))).toEqual(["unknown"]);
    });
  });
});
