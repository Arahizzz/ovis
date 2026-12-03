import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installerCopy, sha256Bytes, SOURCES, writeTarGz } from "./install.test-helpers.ts";
import { previousInstallers } from "./keeper-compat.test-helpers.ts";
import { LAUNCHER_ASSETS, launcherFile } from "./release-assets.ts";
import { installServer } from "./server-install.ts";
import { DIST_ARCHIVE, generateKeyPair, PTY_ASSETS, releaseFile, SERVER_PLATFORMS, signManifest, writeManifest } from "./server-manifest.ts";

setDefaultTimeout(30_000);

const scratch = mkdtempSync(join(tmpdir(), "ovis-launcher-install-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const key = generateKeyPair();
const host = '#!/bin/sh\n[ "$#" != 0 ] && exit 0\necho "pty-sidecar: usage: fixture" >&2\nexit 2\n';
const keeper = '#!/bin/sh\necho "Usage: ovis-acp-keeper ROOT" >&2\nexit 2\n';
const version = "1.2.3";
const installer = installerCopy(key.publicKey);
const pinned = await previousInstallers(scratch);

const STATES = ["good", "repair", "old release", "missing", "wrong hash", "wrong program", "edited manifest", "bad signature", "missing signature", "wrong version", "wrong server", "noncanonical", "wrong platform file"] as const;
type State = typeof STATES[number];

function release(root: string, launcher: string, state: State): string {
  const dir = join(root, `v${version}`);
  mkdirSync(dir);
  for (const p of SERVER_PLATFORMS) writeFileSync(join(dir, releaseFile(p)), "#!/bin/sh\necho running\n");
  for (const b of PTY_ASSETS) {
    writeFileSync(join(dir, `ovis-pty-sidecar-${b}`), host);
    writeFileSync(join(dir, `ovis-acp-keeper-${b}`), keeper);
  }
  if (state !== "old release") for (const b of LAUNCHER_ASSETS) writeFileSync(join(dir, launcherFile(b)), state === "wrong program" ? keeper : launcher);
  writeFileSync(join(root, "index.html"), "<title>Ovis</title>");
  writeTarGz(join(dir, DIST_ARCHIVE), root, ["index.html"]);
  writeManifest(dir, { version, sources: SOURCES });
  signManifest(dir, key.privateKeyPem);
  const side = join(dir, "ovis-launcher-server.json");
  const resign = (fn: (raw: string) => string) => { writeFileSync(side, fn(readFileSync(side, "utf8"))); signManifest(dir, key.privateKeyPem); };
  if (state === "edited manifest") writeFileSync(side, `${readFileSync(side, "utf8")} `);
  if (state === "bad signature") writeFileSync(`${side}.sig`, readFileSync(join(dir, "ovis-server.json.sig")));
  if (state === "missing signature") rmSync(`${side}.sig`);
  if (state === "wrong version") resign((r) => r.replace(version, "1.2.2"));
  if (state === "wrong server") resign((r) => r.replace(/"serverSha256": "[a-f0-9]{64}"/, `"serverSha256": "${"0".repeat(64)}"`));
  if (state === "wrong platform file") resign((r) => r.replace('ovis-launcher-linux-arm64"', 'ovis-launcher-linux-x64"'));
  if (state === "noncanonical") resign((r) => `${r}\n`);
  if (state === "missing") rmSync(join(dir, "ovis-launcher-linux-x64"));
  if (state === "wrong hash") writeFileSync(join(dir, "ovis-launcher-linux-x64"), launcher.replace("PLAN", "FAKE"));
  return dir;
}

const runShell = (shell: string, root: string) => {
  if (!Bun.which("node") && !existsSync(join(root, "node"))) symlinkSync(process.execPath, join(root, "node"));
  return Bun.spawnSync(["sh", "-c", `${shell}\nos=linux; arch=x64; platform=linux-x64; install_binary ${version}`],
    { env: { HOME: root, PATH: `${root}:${process.env["PATH"]}`, TMPDIR: tmpdir(), OVIS_RELEASES_URL: pathToFileURL(root).href } });
};

describe.skipIf(process.platform === "win32")("optional Ovis launcher in a signed server installation", () => {
  for (const [via, shell, install, old] of [
    ["shell", installer, installServer, null], ["plugin", null, installServer, null],
    ...pinned.flatMap((prev) => [
      [`${prev.tag} shell reading a new release`, installerCopy(key.publicKey, prev.dir), prev.install, prev],
      [`${prev.tag} plugin reading a new release`, null, prev.install, prev],
    ] as const),
  ] as const) {
    it.each<State>(old ? ["good"] : [...STATES])(`${via}: %s launcher never takes down the server, PTY host or keeper`, async (state) => {
      const root = mkdtempSync(join(scratch, "pc-"));
      const launcher = `#!/bin/sh\n: > "${join(root, "ran")}"\necho "Usage: ovis-launcher PLAN-COMMAND" >&2\nexit 2\n`;
      const dir = release(root, launcher, state), home = join(root, ".local/share/ovis");
      const perform = async (fresh: boolean) => {
        if (shell) { const r = runShell(shell, root); expect(r.exitCode, r.stderr.toString()).toBe(0); }
        else expect((await install({ home, releases: pathToFileURL(root).href, version, publicKey: key.publicKey, platform: "linux-x64" })).installed).toBe(fresh);
      };
      await perform(true);
      const bin = join(home, "bin"), installed = join(bin, "bin/ovis-launcher"), wanted = !old && (state === "good" || state === "repair");
      expect(Bun.spawnSync([join(bin, "ovis-server")]).stdout.toString()).toBe("running\n");
      expect(readFileSync(join(bin, "bin/ovis-pty-sidecar"), "utf8")).toBe(host);
      if (!old) expect(readFileSync(join(bin, "bin/ovis-acp-keeper"), "utf8")).toBe(keeper);
      expect(existsSync(join(root, "ran"))).toBe(wanted);
      if (wanted) expect(JSON.parse(readFileSync(`${installed}.json`, "utf8"))).toEqual({ sha256: sha256Bytes(launcher), version });
      else expect([existsSync(installed), existsSync(`${installed}.json`)]).toEqual([false, false]);
      expect(readdirSync(join(home, "releases")).filter((n) => n.startsWith("."))).toEqual([]);
      if (state === "repair") {
        const serverInode = statSync(join(bin, "ovis-server")).ino;
        rmSync(join(dir, releaseFile("linux-x64")));
        for (const apply of [() => rmSync(installed), () => writeFileSync(installed, "wrong"), () => writeFileSync(`${installed}.json`, "{}")]) {
          apply();
          await perform(false);
          expect(readFileSync(installed, "utf8")).toBe(launcher);
          expect(JSON.parse(readFileSync(`${installed}.json`, "utf8")).sha256).toBe(sha256Bytes(launcher));
          expect(statSync(join(bin, "ovis-server")).ino).toBe(serverInode);
        }
      }
    });
  }

  it.each([["shell", installer], ["plugin", null]] as const)("%s reading a release from before the launcher (no companion) installs the server, PTY host and keeper as before", async (_via, shell) => {
    const root = mkdtempSync(join(scratch, "old-")), home = join(root, ".local/share/ovis");
    release(root, '#!/bin/sh\necho "Usage: ovis-launcher X" >&2\nexit 2\n', "old release");
    if (shell) {
      const r = runShell(shell, root);
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toContain("no verified ovis-launcher-server.json for this release");
    } else {
      const r = await installServer({ home, releases: pathToFileURL(root).href, version, publicKey: key.publicKey, platform: "linux-x64" });
      expect(r.message).toContain("no ovis-launcher-server.json in this release");
    }
    expect(Bun.spawnSync([join(home, "bin/ovis-server")]).stdout.toString()).toBe("running\n");
    expect(readFileSync(join(home, "bin/bin/ovis-acp-keeper"), "utf8")).toBe(keeper);
    expect(existsSync(join(home, "bin/bin/ovis-launcher"))).toBe(false);
  });

  it("a Windows install takes ovis-launcher-windows-x64.exe as bin/ovis-launcher.exe with its record", async () => {
    const root = mkdtempSync(join(scratch, "windows-")), home = join(root, "ovis");
    const launcher = '#!/bin/sh\necho "Usage: ovis-launcher PLAN-COMMAND" >&2\nexit 2\n';
    release(root, launcher, "good");
    const r = await installServer({ home, releases: pathToFileURL(root).href, version, publicKey: key.publicKey, platform: "windows-x64" });
    expect(r.message).toContain("the Ovis launcher checked against ovis-launcher-server.json");
    expect(r.message).toContain("no Rust PTY host or ACP keeper on this platform");
    expect(readFileSync(join(home, "bin/bin/ovis-launcher.exe"), "utf8")).toBe(launcher);
    expect(JSON.parse(readFileSync(join(home, "bin/bin/ovis-launcher.exe.json"), "utf8"))).toEqual({ sha256: sha256Bytes(launcher), version });
    expect(existsSync(join(home, "bin/bin/ovis-pty-sidecar"))).toBe(false);
  });
});
