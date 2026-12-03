import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { initGitCommit, linkTools, NODE_STUB, REPO_ROOT, runInstallAtTerminal, runInstallUnattended, writeSh, writeShBin } from "./install.test-helpers.ts";

const MENTION = "a GitHub star helps other herdr users find it";
const QUESTION = "star it now with the GitHub account gh is signed in to? [y/N]";
const CTRL_C = "\x03";
const SHORT_GH_WAIT = { OVIS_STAR_GH_TIMEOUT_SECONDS: "1", OVIS_STAR_GH_KILL_GRACE_SECONDS: "1" };
const RUN_ENDS_WITHIN_MS = 45_000;
setDefaultTimeout(RUN_ENDS_WITHIN_MS + 15_000);

type Gh = "starred" | "not" | "refuses" | "denied" | "upstream" | "signed-out" | "hangs" | "stubborn" | "lingering";
const OPEN_STUB = `echo "$*" > "$SCRATCH/open.tmp" && mv "$SCRATCH/open.tmp" "$SCRATCH/open.calls"`;
const STAND_INS: Record<string, string> = {
  herdr: `case "$*" in
  --version) echo "herdr 0.9.3" ;;
  "plugin list") [ ! -e "$SCRATCH/installed" ] || echo "devswha.ovis 0.0.0"; [ ! -e "$SCRATCH/legacy" ] || echo "devswha.herdr-web-ui 0.0.0" ;;
  "plugin list --json")
    [ ! -e "$SCRATCH/no-json" ] || exit 1
    printf '{"result":{"plugins":['
    [ ! -e "$SCRATCH/installed" ] || printf '{"plugin_id":"devswha.ovis","plugin_root":"%s"},' "$SCRATCH/plugin"
    [ ! -e "$SCRATCH/legacy" ] || printf '{"plugin_id":"devswha.herdr-web-ui","plugin_root":"%s"},' "$SCRATCH/legacy-plugin"
    printf '{"plugin_id":"someone.else","plugin_root":"/nowhere"}]}}\\n' ;;
  "plugin install "*)
    printf '%s\n' "\${OVIS_FROM_SOURCE:-}" > "$SCRATCH/plugin-source"
    if [ "$(cat "$SCRATCH/ref-id" 2>/dev/null)" = devswha.herdr-web-ui ]; then
      : > "$SCRATCH/legacy"; mkdir -p "$SCRATCH/legacy-plugin/scripts"
      cp "$SCRATCH/plugin/scripts/plugin.ts" "$SCRATCH/legacy-plugin/scripts/plugin.ts"; echo "Installed devswha.herdr-web-ui"
    else : > "$SCRATCH/installed"; echo "Installed devswha.ovis"; fi ;;
  "plugin config-dir "*) echo "$SCRATCH/herdr-config/$3" ;;
  "plugin uninstall devswha.herdr-web-ui") echo "$*" >> "$SCRATCH/herdr.calls"; rm "$SCRATCH/legacy" ;;
  "status server --json") if [ -e "$SCRATCH/running" ]; then echo '{"running":true}'; else echo '{"running":false}'; fi ;;
  "plugin action invoke "*) ;;
  *) echo "unexpected herdr $*" >&2; exit 1 ;;
esac`,
  node: NODE_STUB,
  curl: `echo "$*" >> "$SCRATCH/curl.calls"
case "$*" in
  *" https://raw.githubusercontent.com/devswha/ovis/$OVIS_REF/herdr-plugin.toml")
    [ ! -e "$SCRATCH/manifest-blocked" ] || { echo "curl: (7) Failed to connect to raw.githubusercontent.com port 443" >&2; exit 7; }
    printf 'id = "%s"\\nname = "Ovis"\\n' "$(cat "$SCRATCH/ref-id" 2>/dev/null || echo devswha.ovis)" ;;
  *" https://github.com/devswha/ovis/releases/download/$OVIS_REF/ovis-server.json") echo "curl: (22) The requested URL returned error: 404" >&2; exit 22 ;;
  *) echo "unexpected curl $*" >&2; exit 1 ;;
esac`,
  "xdg-open": OPEN_STUB,
  open: OPEN_STUB,
  gh: `echo "$*" >> "$SCRATCH/gh.calls"
mode=$(cat "$SCRATCH/gh.mode")
[ "$mode" != hangs ] || { echo $$ > "$SCRATCH/gh.pid"; exec sleep 60; }
[ "$mode" != stubborn ] || { trap '' TERM; echo $$ > "$SCRATCH/gh.pid"; exec sleep 60; }
[ "$mode" != lingering ] || { sleep 60 & echo $! > "$SCRATCH/gh-child.pid"; }
case "$*" in *"--method PUT"*) [ "$mode" != refuses ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; exit 0 ;; esac
case "$mode" in
  starred) printf 'HTTP/2.0 204 No Content\\n\\n' ;;
  not | refuses | lingering) printf 'HTTP/2.0 404 Not Found\\n\\n{"message":"Not Found"}\\n'; echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  denied) printf 'HTTP/2.0 403 Forbidden\\n\\n'; echo "gh: Resource not accessible by personal access token (HTTP 403)" >&2; exit 1 ;;
  upstream) printf 'HTTP/2.0 500 Internal Server Error\\n\\n'; echo "gh: upstream answered HTTP 404 (HTTP 500)" >&2; exit 1 ;;
  signed-out) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4 ;;
esac`,
};

const TOOLS = ["sh", "cat", "uname", "ldd", "grep", "git", "tar", "awk", "sed", "mktemp", "rm", "sleep", "perl", "mv", "mkdir", "cp", "chmod"] as const;
const pcs: string[] = [];
afterAll(() => { for (const scratch of pcs) rmSync(scratch, { recursive: true, force: true }); });

class Pc {
  readonly scratch = mkdtempSync(join(tmpdir(), "herdr-install-star-"));

  constructor(gh?: Gh, options: { perl?: boolean } = {}) {
    pcs.push(this.scratch);
    const bin = join(this.scratch, "bin");
    mkdirSync(join(this.scratch, "plugin", "scripts"), { recursive: true });
    writeFileSync(join(this.scratch, "plugin", "scripts", "plugin.ts"), `import { existsSync } from "node:fs";\nif (process.argv[2] === "phone") console.log("the phone step");\nif (process.argv[2] === "status" && existsSync(process.env.SCRATCH + "/running")) console.log("running http://127.0.0.1:7317 (pid 1234)");\n`);
    linkTools(bin, TOOLS, options.perl === false ? new Set(["perl"]) : undefined);
    const realBash = Bun.which("bash");
    if (realBash) writeSh(join(bin, "bash"), `case "$3" in\n  ovis-star) '${realBash}' "$@"; status=$?; echo "$status" > "$SCRATCH/read.status"; exit "$status" ;;\nesac\nexec '${realBash}' "$@"`);
    symlinkSync(process.execPath, join(bin, "bun"));
    const names = gh ? ["herdr", "node", "curl", "xdg-open", "open", "gh"] : ["herdr", "node", "curl", "xdg-open", "open"];
    writeShBin(bin, Object.fromEntries(names.map((n) => [n, STAND_INS[n]!])));
    if (gh) writeFileSync(join(this.scratch, "gh.mode"), gh);
  }

  flag(name: "running" | "installed" | "manifest-blocked" | "no-json"): this { writeFileSync(join(this.scratch, name), ""); return this; }
  refNames(id: string): this { writeFileSync(join(this.scratch, "ref-id"), id); return this; }
  legacy(options: { stopFails?: boolean } = {}): this {
    writeFileSync(join(this.scratch, "legacy"), "");
    mkdirSync(join(this.scratch, "legacy-plugin", "scripts"), { recursive: true });
    writeFileSync(join(this.scratch, "legacy-plugin", "scripts", "plugin.ts"), options.stopFails
      ? 'if (process.argv[2] === "stop") process.exit(1);\n'
      : 'if (process.argv[2] === "stop") await Bun.write(process.env.SCRATCH + "/legacy-stopped", "");\n');
    const config = join(this.scratch, "herdr-config", "devswha.herdr-web-ui");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "env"), "OVIS_TOKEN=kept-secret\n", { mode: 0o600 });
    return this;
  }
  async opened(wait: boolean): Promise<string | null> {
    const calls = join(this.scratch, "open.calls");
    const read = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim() || null : null);
    const existing = read();
    if (existing !== null || !wait) return existing;
    for (const deadline = Date.now() + RUN_ENDS_WITHIN_MS; ;) {
      const value = read();
      if (value !== null || Date.now() > deadline) return value;
      await Bun.sleep(25);
    }
  }
  ghCalls(): string[] { const log = join(this.scratch, "gh.calls"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []; }
  stars(): number { return this.ghCalls().filter((c) => c.includes("--method PUT")).length; }
  alive(file: "gh.pid" | "gh-child.pid"): boolean {
    try { process.kill(Number(readFileSync(join(this.scratch, file), "utf8")), 0); return true; } catch { return false; }
  }
  answerRead(): number | null { const f = join(this.scratch, "read.status"); return existsSync(f) ? Number(readFileSync(f, "utf8").trim()) : null; }
  replaceBin(name: string, body: string): void { rmSync(join(this.scratch, "bin", name)); writeSh(join(this.scratch, "bin", name), body); }
  private env(extra: Record<string, string> = {}) {
    return { PATH: join(this.scratch, "bin"), HOME: this.scratch, TMPDIR: this.scratch, SCRATCH: this.scratch, SHELL: "/bin/sh", TERM: "xterm", OVIS_REF: "v0.0.0", OVIS_FROM_SOURCE: "1", ...extra };
  }
  unattended(extra?: Record<string, string>) {
    return runInstallUnattended({ cwd: this.scratch, env: this.env(extra), timeoutMs: RUN_ENDS_WITHIN_MS, errorOnHang: true });
  }
  async atTerminal(typed: string | null, extra?: Record<string, string>, typedAhead?: string, background = false, observeAfterExit = false) {
    const res = await runInstallAtTerminal({
      cwd: this.scratch, env: this.env(extra), background, observeAfterExit, typedAhead, timeoutMs: RUN_ENDS_WITHIN_MS, errorOnHang: true,
      typed: typed === null ? undefined : { after: QUESTION, text: typed, repeat: typed === CTRL_C },
    });
    return { ...res, asked: res.out.includes(QUESTION) };
  }
}

it("extracts only the URL from a PID-bearing Windows status line", () => {
  const assignment = readFileSync(join(REPO_ROOT, "install.ps1"), "utf8").split("\n").find((l) => l.trimStart().startsWith("$origin = "));
  const pattern = /, '([^']+)'\)\.Groups\[1\]\.Value$/.exec(assignment ?? "")?.[1];
  if (pattern === undefined) throw new Error("Windows installer origin pattern not found");
  expect(new RegExp(pattern).exec("running http://127.0.0.1:7317 (pid 1234)")?.[1]).toBe("http://127.0.0.1:7317");
});

describe.skipIf(platform() === "win32")("install.sh plugin migration and release selection", () => {
  const LEGACY = "devswha.herdr-web-ui", OLD_RELEASE = { OVIS_REF: "v0.4.13" };
  const manifest = "https://raw.githubusercontent.com/devswha/ovis/v0.4.13/herdr-plugin.toml";

  it.concurrent("migrates old plugin id when server stops, and aborts migration when stop fails", async () => {
    const ok = new Pc().legacy(), rOk = await ok.unattended();
    expect([rOk.exitCode, rOk.out.includes("Installed devswha.ovis"), existsSync(join(ok.scratch, "legacy-stopped"))]).toEqual([0, true, true]);
    const moved = join(ok.scratch, "herdr-config", "devswha.ovis", "env");
    expect([readFileSync(moved, "utf8"), statSync(moved).mode & 0o777, readFileSync(join(ok.scratch, "herdr.calls"), "utf8")]).toEqual(["OVIS_TOKEN=kept-secret\n", 0o600, "plugin uninstall devswha.herdr-web-ui\n"]);

    const stuck = new Pc().legacy({ stopFails: true }), rStuck = await stuck.unattended();
    expect([rStuck.exitCode !== 0, rStuck.out.includes("could not stop the server of the old id"), rStuck.out.includes("Installed devswha.ovis"), existsSync(join(stuck.scratch, "herdr.calls")), existsSync(join(stuck.scratch, "herdr-config", "devswha.ovis", "env"))]).toEqual([true, true, false, false, false]);
  });

  it.concurrent.each([false, true])("handles pre-rename release on fresh and existing legacy PCs (manifestBlocked=%p)", async (blocked) => {
    const fresh = new Pc().refNames(LEGACY);
    if (blocked) fresh.flag("manifest-blocked");
    const rFresh = await fresh.unattended(OLD_RELEASE);
    expect([rFresh.exitCode, rFresh.out.includes("Installed devswha.herdr-web-ui"), readFileSync(join(fresh.scratch, "curl.calls"), "utf8").includes(manifest), existsSync(join(fresh.scratch, "installed"))]).toEqual([0, true, true, false]);

    const existing = new Pc().legacy().refNames(LEGACY);
    if (blocked) existing.flag("manifest-blocked");
    const rEx = await existing.unattended(OLD_RELEASE);
    expect([rEx.exitCode, rEx.out.includes("already installed as a herdr plugin"), existsSync(join(existing.scratch, "legacy-stopped")), existsSync(join(existing.scratch, "herdr-config", "devswha.ovis", "env")), existsSync(join(existing.scratch, "herdr.calls")), existsSync(join(existing.scratch, "legacy"))]).toEqual([0, true, false, false, false, true]);
  });

  it.concurrent("handles post-rename version fallback, blocked branches, and source-build rules", async () => {
    const moved = new Pc().legacy().flag("manifest-blocked"), rMoved = await moved.unattended({ OVIS_REF: "v0.4.14" });
    expect([rMoved.exitCode, rMoved.out.includes("Installed devswha.ovis"), existsSync(join(moved.scratch, "legacy-stopped")), readFileSync(join(moved.scratch, "herdr.calls"), "utf8")]).toEqual([0, true, true, "plugin uninstall devswha.herdr-web-ui\n"]);

    const mainBlocked = new Pc().legacy().flag("manifest-blocked"), rMain = await mainBlocked.unattended({ OVIS_REF: "main" });
    expect([rMain.exitCode, rMain.out.includes("could not read the plugin id at main"), existsSync(join(mainBlocked.scratch, "legacy-stopped")), existsSync(join(mainBlocked.scratch, "herdr.calls"))]).toEqual([0, true, false, false]);

    const branch = new Pc(), rBranch = await branch.unattended({ OVIS_REF: "feat/x", OVIS_FROM_SOURCE: "" });
    expect([rBranch.exitCode, readFileSync(join(branch.scratch, "plugin-source"), "utf8")]).toEqual([0, "1\n"]);
    const rel = new Pc(), rRel = await rel.unattended({ OVIS_REF: "v0.4.14", OVIS_FROM_SOURCE: "" });
    expect([rRel.exitCode, rRel.out.includes("ships no compiled server, so it is installed from source"), readFileSync(join(rel.scratch, "plugin-source"), "utf8")]).toEqual([0, true, "\n"]);

    const oldBranch = new Pc().refNames(LEGACY).flag("manifest-blocked"), rOld = await oldBranch.unattended({ OVIS_REF: "old-branch" });
    expect([rOld.exitCode, rOld.out.includes("Installed devswha.herdr-web-ui")]).toEqual([0, true]);
  });
});

describe.skipIf(platform() === "win32")("install.sh without a terminal", () => {
  it.concurrent("handles star mentions across no-gh, starred, not-starred, rerun, hangs, stubborn, and lingering gh", async () => {
    const noGh = await new Pc().unattended();
    expect([noGh.exitCode, noGh.out.includes("Installed devswha.ovis"), noGh.out.includes(MENTION), noGh.out.includes(QUESTION), noGh.out.trimEnd().split("\n").at(-1)?.includes(MENTION)]).toEqual([0, true, true, false, true]);

    const starred = new Pc("starred"), rStar = await starred.unattended();
    expect([rStar.exitCode, rStar.out.includes(MENTION), starred.ghCalls()]).toEqual([0, false, ["api --hostname github.com --include user/starred/devswha/ovis"]]);

    const notStar = new Pc("not"), rNot = await notStar.unattended();
    expect([rNot.exitCode, rNot.out.includes(MENTION), rNot.out.includes(QUESTION), notStar.stars()]).toEqual([0, true, false, 0]);

    const rerun = new Pc("not").flag("installed"), rRerun = await rerun.unattended();
    expect([rRerun.exitCode, rRerun.out.includes("already installed as a herdr plugin"), rRerun.out.includes(MENTION), rerun.ghCalls()]).toEqual([0, true, false, []]);

    for (const mode of ["hangs", "stubborn"] as const) {
      const pc = new Pc(mode), r = await pc.unattended(SHORT_GH_WAIT);
      expect([r.exitCode, r.out.includes(MENTION), pc.alive("gh.pid")]).toEqual([0, true, false]);
    }
    const ling = new Pc("lingering"), rLing = await ling.unattended();
    expect([rLing.exitCode, rLing.out.includes(MENTION), ling.alive("gh-child.pid")]).toEqual([0, true, true]);
    process.kill(Number(readFileSync(join(ling.scratch, "gh-child.pid"), "utf8")));
  });

  it.concurrent("reports or omits the installed commit on OVIS_REF reruns across git/mktemp edge cases", async () => {
    const runCommitCase = async (setup: (pc: Pc, plugin: string) => { head: string; env?: Record<string, string> }) => {
      const pc = new Pc().flag("installed"), plugin = join(pc.scratch, "plugin");
      const { head, env } = setup(pc, plugin);
      return { pc, head: head.slice(0, 12), ...(await pc.unattended({ OVIS_REF: "feat/x", ...env })) };
    };

    const ok = await runCommitCase((_pc, plugin) => ({ head: initGitCommit(plugin, { allowEmpty: true }) }));
    expect([ok.exitCode, ok.out.includes(ok.head), existsSync(join(ok.pc.scratch, "plugin-source"))]).toEqual([0, true, false]);

    const noMktemp = await runCommitCase((pc, plugin) => {
      const head = initGitCommit(plugin, { allowEmpty: true });
      pc.replaceBin("mktemp", "echo 'mktemp: failed to create file' >&2\nexit 1");
      return { head };
    });
    expect([noMktemp.exitCode, noMktemp.out.includes(`the installed checkout is at commit ${noMktemp.head}; OVIS_REF does not move`)]).toEqual([0, true]);

    const noJson = await runCommitCase((pc) => { pc.flag("no-json"); return { head: initGitCommit(pc.scratch, { allowEmpty: true }) }; });
    expect([noJson.out.includes("already installed as a herdr plugin"), noJson.out.includes(noJson.head)]).toEqual([true, false]);

    const outerRepo = await runCommitCase((pc) => ({ head: initGitCommit(pc.scratch, { allowEmpty: true }) }));
    expect([outerRepo.exitCode, outerRepo.out.includes("OVIS_REF does not move an installed Ovis"), outerRepo.out.includes(outerRepo.head)]).toEqual([0, true, false]);

    const dubious = await runCommitCase((pc, plugin) => ({
      head: initGitCommit(plugin, { allowEmpty: true }),
      env: { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: join(pc.scratch, "no-config"), GIT_CONFIG_NOSYSTEM: "1" },
    }));
    expect([dubious.exitCode, dubious.out.includes("git could not read the installed checkout's commit (fatal: detected dubious ownership"), dubious.out.includes(dubious.head)]).toEqual([0, true, false]);

    const noisyGit = await runCommitCase((pc, plugin) => {
      const head = initGitCommit(plugin, { allowEmpty: true });
      pc.replaceBin("git", `echo "warning: unable to access '/nowhere/.config/git/config': Permission denied" >&2\nexec '${Bun.which("git")}' "$@"`);
      return { head };
    });
    expect([noisyGit.exitCode, noisyGit.out.includes(`the installed checkout is at commit ${noisyGit.head}; OVIS_REF does not move`), noisyGit.out.includes("unable to access")]).toEqual([0, true, false]);

    const noRepo = new Pc().flag("installed"), rNoRepo = await noRepo.unattended({ OVIS_REF: "feat/x", GIT_CEILING_DIRECTORIES: noRepo.scratch });
    expect([rNoRepo.exitCode, rNoRepo.out.includes("OVIS_REF does not move an installed Ovis"), rNoRepo.out.includes("git could not read")]).toEqual([0, true, false]);
  });
});

describe.skipIf(platform() === "win32")("install.sh and the browser", () => {
  it.concurrent.each<[string, { running?: boolean; installed?: boolean }, Record<string, string>, string, string | null]>([
    ["opens on desktop after new install", { running: true }, { DISPLAY: ":0" }, "opened http://127.0.0.1:7317 in your browser", "http://127.0.0.1:7317"],
    ["does not reopen on rerun", { running: true, installed: true }, { DISPLAY: ":0" }, "!in your browser", null],
    ["prints tunnel over SSH", { running: true }, { DISPLAY: ":0", SSH_CONNECTION: "10.0.0.2 50000 10.0.0.3 22" }, "ssh -L 7317:127.0.0.1:7317", null],
    ["respects OVIS_NO_OPEN", { running: true }, { DISPLAY: ":0", OVIS_NO_OPEN: "1" }, "open http://127.0.0.1:7317 in your browser", null],
    ["respects CI", { running: true }, { DISPLAY: ":0", CI: "1" }, "open http://127.0.0.1:7317 in your browser", null],
    ["does not open with no DISPLAY", { running: true }, {}, "open http://127.0.0.1:7317 in your browser", null],
    ["says nothing when app not running", {}, { DISPLAY: ":0" }, "!in your browser", null],
  ])("%s", async (_name, flags, env, expected, opened) => {
    const pc = new Pc();
    if (flags.running) pc.flag("running");
    if (flags.installed) pc.flag("installed");
    const { out, exitCode } = await pc.unattended(env);
    expect(exitCode).toBe(0);
    if (expected.startsWith("!")) expect(out).not.toContain(expected.slice(1));
    else expect(out).toContain(expected);
    expect(await pc.opened(opened !== null)).toBe(opened);
  });
});

describe.skipIf(platform() !== "linux" || !Bun.which("script"))("install.sh at a terminal", () => {
  it.concurrent("stars once on y and reports when gh refuses the star", async () => {
    const ok = new Pc("not"), rOk = await ok.atTerminal("y\n");
    expect([rOk.exitCode, rOk.out.includes(MENTION), rOk.out.includes("starred. Thank you!"), ok.stars()]).toEqual([0, true, true, 1]);
    const ref = new Pc("refuses"), rRef = await ref.atTerminal("yes\n");
    expect([rRef.exitCode, rRef.out.includes("gh could not star it")]).toEqual([0, true]);
  });

  it.concurrent.each<[string, string, number, string | undefined]>([
    ["Enter alone", "\n", 0, undefined],
    ["n", "n\n", 0, undefined],
    ["anything but y or yes", "yy\n", 0, undefined],
    ["the end of input", "\x04", 1, undefined],
    ["typed-ahead y followed by Enter", "\n", 0, "y\n"],
  ])("does not star on %s", async (_name, typed, read, ahead) => {
    const pc = new Pc("not"), { asked, exitCode } = await pc.atTerminal(typed, {}, ahead);
    expect([asked, exitCode, pc.answerRead(), pc.stars()]).toEqual([true, 0, read, 0]);
  });

  it.concurrent.each<[string, Gh, { perl?: boolean }, Record<string, string>, string | undefined, boolean]>([
    ["no perl with typed-ahead y", "not", { perl: false }, {}, "y\n", false],
    ["background job", "not", {}, {}, undefined, true],
    ["gh denied", "denied", {}, {}, undefined, false],
    ["gh upstream", "upstream", {}, {}, undefined, false],
    ["gh signed-out", "signed-out", {}, {}, undefined, false],
    ["CI=true", "not", {}, { CI: "true" }, undefined, false],
  ])("asks nothing when %s", async (_name, mode, opts, env, ahead, bg) => {
    const pc = new Pc(mode, opts), { out, asked, exitCode } = await pc.atTerminal(null, env, ahead, bg);
    expect([exitCode, out.includes(MENTION), asked, pc.stars()]).toEqual([0, true, false, 0]);
    if (bg) expect(pc.answerRead()).toBeNull();
  });

  it.concurrent("ends cleanly on Ctrl-C and on read timeout (observed live or after exit)", async () => {
    const ctrl = new Pc("not"), rCtrl = await ctrl.atTerminal(CTRL_C);
    expect([rCtrl.asked, rCtrl.exitCode, [null, 130].includes(ctrl.answerRead()), ctrl.stars()]).toEqual([true, 0, true, 0]);

    for (const observeAfterExit of [false, true]) {
      const pc = new Pc("not"), { asked, exitCode } = await pc.atTerminal(null, { OVIS_STAR_READ_TIMEOUT_SECONDS: "0.1" }, undefined, false, observeAfterExit);
      expect([asked, exitCode, pc.answerRead(), pc.stars()]).toEqual([true, 0, 142, 0]);
    }
  });
});
