import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initGitCommit, REPO_ROOT, sha256File, SOURCES, tempDirs, writeTree } from "./install.test-helpers.ts";
import { DIST_ARCHIVE, generateKeyPair, MANIFEST, PTY_ASSETS, ptyFile, RELEASE_PUBLIC_KEY, releaseFile, SERVER_PLATFORMS, SIGNATURE, signManifest, sourceTrees, SUMS, verifyRelease, writeManifest } from "./server-manifest.ts";

const tmp = tempDirs("ovis-server-release-");
afterEach(tmp.cleanup);

const RELEASE_FILES = [...SERVER_PLATFORMS.map(releaseFile), DIST_ARCHIVE, ...PTY_ASSETS.map(ptyFile)];
const script = join(import.meta.dir, "build-server.ts");

function releaseDir(): string {
  const dir = tmp.make();
  for (const p of SERVER_PLATFORMS) writeFileSync(join(dir, releaseFile(p)), `binary for ${p}\n`);
  for (const b of PTY_ASSETS) writeFileSync(join(dir, ptyFile(b)), `pty host ${b}\n`);
  writeFileSync(join(dir, DIST_ARCHIVE), "the built client\n");
  return dir;
}
function signedRelease() {
  const dir = releaseDir(), pair = generateKeyPair();
  writeManifest(dir, { version: "1.2.3", sources: SOURCES });
  signManifest(dir, pair.privateKeyPem);
  return { dir, ...pair };
}
function resigned(dir: string, privateKeyPem: string, edit: (text: string) => string): void {
  writeFileSync(join(dir, MANIFEST), edit(readFileSync(join(dir, MANIFEST), "utf8")));
  signManifest(dir, privateKeyPem);
}
const rejects = (dir: string, publicKey: string, expected: string, options: { version?: string } = {}) => {
  const result = verifyRelease(dir, publicKey, options);
  expect(result.ok).toBe(false);
  expect(result.problems).toHaveLength(1);
  expect(result.problems[0]).toContain(expected);
};
const cli = (args: string[], env: Record<string, string> = {}) => {
  const result = Bun.spawnSync([process.execPath, script, ...args], { env: { ...process.env, OVIS_SERVER_PUBLIC_KEY: undefined, OVIS_SERVER_SIGNING_KEY: undefined, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};

describe("the server's release manifest", () => {
  it("names each platform's binary and PTY host with SHA-256 and size, lists sums, and drops stale signatures", () => {
    const dir = releaseDir();
    const manifest = writeManifest(dir, { version: "1.2.3", sources: SOURCES });
    expect(JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"))).toEqual(manifest);
    expect(manifest.version).toBe("1.2.3");
    expect(manifest.sources).toEqual(SOURCES);
    expect(Object.keys(manifest.assets).sort()).toEqual([...SERVER_PLATFORMS].sort());
    for (const p of SERVER_PLATFORMS) {
      const f = join(dir, releaseFile(p));
      expect(manifest.assets[p]).toEqual({ file: releaseFile(p), sha256: sha256File(f), size: statSync(f).size });
    }
    expect(manifest.dist).toEqual({ file: DIST_ARCHIVE, sha256: sha256File(join(dir, DIST_ARCHIVE)), size: statSync(join(dir, DIST_ARCHIVE)).size });
    for (const b of PTY_ASSETS) {
      const f = join(dir, ptyFile(b));
      expect(manifest.pty[b]).toEqual({ file: ptyFile(b), sha256: sha256File(f), size: readFileSync(f).length });
      expect(readFileSync(join(dir, SUMS), "utf8")).toContain(`${sha256File(f)}  ${ptyFile(b)}\n`);
    }
    expect(readFileSync(join(dir, SUMS), "utf8").trim().split("\n").sort()).toEqual(RELEASE_FILES.map((n) => `${sha256File(join(dir, n))}  ${n}`).sort());
    signManifest(dir, generateKeyPair().privateKeyPem);
    writeManifest(dir, { version: "1.2.4", sources: SOURCES });
    expect(() => statSync(join(dir, SIGNATURE))).toThrow();
  });

  it("refuses a folder that misses a platform, misses the client archive, or holds anything else", () => {
    for (const [mutate, err] of [
      [(d: string) => rmSync(join(d, releaseFile("darwin-x64"))), releaseFile("darwin-x64")],
      [(d: string) => rmSync(join(d, DIST_ARCHIVE)), DIST_ARCHIVE],
      [(d: string) => writeFileSync(join(d, "notes.txt"), "x"), "notes.txt"],
    ] as const) {
      const dir = releaseDir();
      mutate(dir);
      expect(() => writeManifest(dir, { version: "1.2.3", sources: SOURCES })).toThrow(err);
    }
  });
});

describe("signing and verifying a release", () => {
  it("accepts a valid signed release and rejects altered manifest, wrong key, or altered binary", () => {
    const { dir, privateKeyPem, publicKey } = signedRelease();
    expect(signManifest(dir, privateKeyPem)).toBe(publicKey);
    expect(verifyRelease(dir, publicKey)).toEqual({ ok: true, problems: [] });
    expect(verifyRelease(dir, generateKeyPair().publicKey).ok).toBe(false);
    const bytes = readFileSync(join(dir, MANIFEST));
    bytes[bytes.length - 2] ^= 1;
    writeFileSync(join(dir, MANIFEST), bytes);
    const altered = verifyRelease(dir, publicKey);
    expect(altered.ok).toBe(false);
    expect(altered.problems.join("\n")).toContain(SIGNATURE);

    const binCase = signedRelease();
    const binary = join(binCase.dir, releaseFile("linux-arm64"));
    const b = readFileSync(binary);
    b[0] ^= 1;
    writeFileSync(binary, b);
    rejects(binCase.dir, binCase.publicKey, "linux-arm64");
  });

  it("pins file names and public key across install.sh and install.ps1", () => {
    expect(SERVER_PLATFORMS.map(releaseFile)).toEqual(["ovis-server-linux-x64", "ovis-server-linux-arm64", "ovis-server-darwin-arm64", "ovis-server-darwin-x64", "ovis-server-windows-x64.exe"]);
    expect(RELEASE_PUBLIC_KEY).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(readFileSync(join(REPO_ROOT, "install.sh"), "utf8")).toContain(`\nRELEASE_PUBLIC_KEY="${RELEASE_PUBLIC_KEY}"\n`);
    expect(readFileSync(join(REPO_ROOT, "install.ps1"), "utf8")).toContain(`\n$releasePublicKey = '${RELEASE_PUBLIC_KEY}'\n`);
  });

  it("rejects every altered platform binary, tampered dist, bad manifest fields, extra/missing files and altered PTY hosts", () => {
    for (const p of SERVER_PLATFORMS) {
      const { dir, publicKey } = signedRelease();
      const bin = join(dir, releaseFile(p));
      writeFileSync(bin, Buffer.concat([readFileSync(bin), Buffer.from("x")]));
      rejects(dir, publicKey, `${p}: ${releaseFile(p)} does not match`);
    }
    const cases: [string, (r: ReturnType<typeof signedRelease>) => void, string][] = [
      ["swapped platform file", ({ dir, privateKeyPem }) => {
        const other = releaseFile("linux-arm64");
        resigned(dir, privateKeyPem, (t) => t.replace(`"file": "${releaseFile("linux-x64")}"`, `"file": "${other}"`).replace(/("linux-x64": \{\s*"file": "[^"]+",\s*"sha256": ")[0-9a-f]{64}/, `$1${sha256File(join(dir, other))}`));
      }, "linux-x64"],
      ["unknown schema", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => t.replace('"schema": 1,', '"schema": 2,')), "schema 2"],
      ["changed dist", ({ dir }) => writeFileSync(join(dir, DIST_ARCHIVE), "another client\n"), `${DIST_ARCHIVE} does not match`],
      ["extra platform", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => t.replace('"assets": {', `"assets": {\n    "freebsd-x64": { "file": "x", "sha256": "${"0".repeat(64)}", "size": 1 },`)), "platforms"],
      ["unknown top-level field", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => t.replace('{\n  "schema"', '{\n  "channel": "beta",\n  "schema"')), "exactly schema, version, sources, assets, dist and pty"],
      ["duplicate key first", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => { const e = /"linux-x64": \{[^}]*\}/.exec(t)![0]; return t.replace(e, `${e.replace(/[0-9a-f]{64}/, "0".repeat(64))},\n    ${e}`); }), "canonical"],
      ["duplicate key second", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => { const e = /"linux-x64": \{[^}]*\}/.exec(t)![0]; return t.replace(e, `${e},\n    ${e.replace(/[0-9a-f]{64}/, "0".repeat(64))}`); }), "canonical"],
      ["not object", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, () => "[]\n"), "exactly schema, version, sources, assets, dist and pty"],
      ["not json", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, () => "{\n"), "not JSON"],
      ["missing sums", ({ dir }) => rmSync(join(dir, SUMS)), `has no ${SUMS}`],
      ["changed sums", ({ dir }) => writeFileSync(join(dir, SUMS), readFileSync(join(dir, SUMS), "utf8").replace(/^[0-9a-f]/, (c) => (c === "0" ? "1" : "0"))), SUMS],
      ["extra file", ({ dir }) => writeFileSync(join(dir, "ovis-server-signing-key.pem"), "x"), "ovis-server-signing-key.pem"],
      ["missing sig", ({ dir }) => rmSync(join(dir, SIGNATURE)), SIGNATURE],
      ["edited pty hash", ({ dir }) => writeFileSync(join(dir, MANIFEST), readFileSync(join(dir, MANIFEST), "utf8").replace(sha256File(join(dir, ptyFile("linux-x64"))), "0".repeat(64))), "signature"],
      ["replaced pty host", ({ dir }) => writeFileSync(join(dir, ptyFile("darwin-universal")), "a mirror's host\n"), "PTY host darwin-universal: ovis-pty-sidecar-darwin-universal does not match its SHA-256 and size"],
      ["missing pty section", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => { const { pty: _, ...rest } = JSON.parse(t); return `${JSON.stringify(rest, null, 2)}\n`; }), "exactly schema, version, sources, assets, dist and pty"],
      ["extra pty host", ({ dir, privateKeyPem }) => resigned(dir, privateKeyPem, (t) => { const p = JSON.parse(t); p.pty["windows-x64"] = p.pty["linux-x64"]; return `${JSON.stringify(p, null, 2)}\n`; }), "must name exactly the Rust PTY hosts"],
    ];
    for (const [, spoil, expected] of cases) {
      const r = signedRelease();
      spoil(r);
      rejects(r.dir, r.publicKey, expected);
    }
    for (const [from, to] of [[`"file": "${DIST_ARCHIVE}"`, '"file": "../ovis-dist.tar.gz"'], [`"file": "${releaseFile("linux-x64")}"`, `"file": "../${releaseFile("linux-x64")}"`], [/"size": \d+/, '"size": 1.5'], [/"size": \d+/, '"size": -1']] as const) {
      const { dir, privateKeyPem, publicKey } = signedRelease();
      resigned(dir, privateKeyPem, (t) => t.replace(from, to));
      expect(verifyRelease(dir, publicKey).ok).toBe(false);
    }
  });

  it("requires canonical signature/key encoding and checks expected version", () => {
    for (const edit of [(t: string) => `${t.trim()}  \n`, (t: string) => `${t.trim()}AA\n`, (t: string) => t.trim(), (t: string) => `${t.trim()}\n\n`]) {
      const { dir, publicKey } = signedRelease();
      writeFileSync(join(dir, SIGNATURE), edit(readFileSync(join(dir, SIGNATURE), "utf8")));
      rejects(dir, publicKey, SIGNATURE);
    }
    const { dir, privateKeyPem, publicKey } = signedRelease();
    const raw = Buffer.from(publicKey, "base64");
    for (const bad of [`${publicKey} `, ` ${publicKey}`, `${publicKey}AA`, raw.toString("hex"), raw.toString("base64url"), `${"A".repeat(43)}=`]) expect(verifyRelease(dir, bad).ok).toBe(false);
    expect(verifyRelease(dir, publicKey).ok).toBe(true);
    resigned(dir, privateKeyPem, (t) => t.replace('"version": "1.2.3"', '"version": "1.2.2"'));
    expect(verifyRelease(dir, publicKey).ok).toBe(true);
    rejects(dir, publicKey, "not the expected 1.2.3", { version: "1.2.3" });
    expect(verifyRelease(dir, publicKey, { version: "1.2.2" }).ok).toBe(true);
  });
});

describe("bun scripts/build-server.ts and sourceTrees", () => {
  it("keygen writes owner-only private key, prints only public key, and refuses overwrite", () => {
    const dir = tmp.make("ovis-server-key-"), result = cli(["keygen", dir]);
    expect(result.code).toBe(0);
    const key = join(dir, "ovis-server-signing-key.pem");
    if (process.platform !== "win32") expect(statSync(key).mode & 0o777).toBe(0o600);
    const pem = readFileSync(key, "utf8");
    expect(pem).toStartWith("-----BEGIN PRIVATE KEY-----");
    expect(result.out.trim()).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(result.out + result.err).not.toContain(pem.split("\n")[1]!);
    expect(cli(["keygen", dir]).code).not.toBe(0);
    expect(readFileSync(key, "utf8")).toBe(pem);
  });

  it("sign and verify enforce committed key, --public-key, error formatting, and flag validation", () => {
    const dir = releaseDir(), { privateKeyPem, publicKey } = generateKeyPair();
    writeManifest(dir, { version: "1.2.3", sources: SOURCES });
    const missingKey = cli(["sign", dir], { OVIS_SERVER_SIGNING_KEY: "" });
    expect([missingKey.code, missingKey.err.includes("OVIS_SERVER_SIGNING_KEY")]).toEqual([1, true]);
    const other = cli(["sign", dir], { OVIS_SERVER_SIGNING_KEY: privateKeyPem });
    expect([other.code, other.err.includes(RELEASE_PUBLIC_KEY)]).toEqual([1, true]);
    expect(() => statSync(join(dir, SIGNATURE))).toThrow();
    expect(cli(["sign", dir, "--public-key", publicKey], { OVIS_SERVER_SIGNING_KEY: privateKeyPem }).out.trim()).toContain(publicKey);
    expect(cli(["verify", dir]).err).toContain(RELEASE_PUBLIC_KEY);
    expect(cli(["verify", dir], { OVIS_SERVER_PUBLIC_KEY: publicKey }).code).toBe(1);
    expect(cli(["verify", dir, "--public-key", publicKey]).code).toBe(0);
    for (const args of [["--public-key", "not base64 at all"], ["--public-key", publicKey, "--expect-version", "9.9.9"]]) {
      const r = cli(["verify", dir, ...args]);
      expect(r.code).toBe(1);
      expect(r.err.trim().split("\n")).toHaveLength(1);
      expect(r.err).not.toMatch(/\n\s+at /);
    }
    for (const args of [["--public-key"], ["--other", "x"], ["--public-key", publicKey, "--public-key", publicKey]]) expect(cli(["verify", dir, ...args]).code).toBe(2);
    const binary = join(dir, releaseFile("windows-x64"));
    writeFileSync(binary, Buffer.concat([readFileSync(binary), Buffer.from([0])]));
    const changed = cli(["verify", dir, "--public-key", publicKey]);
    expect([changed.code, changed.err.includes("windows-x64")]).toEqual([1, true]);
    resigned(dir, privateKeyPem, () => "[1,");
    const malformed = cli(["verify", dir, "--public-key", publicKey]);
    expect([malformed.code, malformed.err.trim().split("\n").length]).toEqual([1, 1]);
  });

  it("resolves server/ and shared/ git trees for a nested checkout inside another repo", () => {
    const repo = tmp.make("ovis-source-trees-"), plugin = join(repo, "plugin");
    writeTree(repo, { "server/index.ts": "outer\n", "shared/index.ts": "outer\n", "plugin/server/index.ts": "inner\n", "plugin/shared/index.ts": "inner shared\n" });
    initGitCommit(repo);
    const tree = (path: string) => Bun.spawnSync(["git", "-C", repo, "rev-parse", `HEAD:${path}`], { stdout: "pipe" }).stdout.toString().trim();
    expect(sourceTrees(plugin)).toEqual({ server: tree("plugin/server"), shared: tree("plugin/shared") });
    expect(sourceTrees(repo)).toEqual({ server: tree("server"), shared: tree("shared") });
  });
});
