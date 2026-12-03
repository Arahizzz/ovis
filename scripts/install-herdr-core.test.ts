import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installerFn, installerSlice, lintPlist, recorderStub, REPO_ROOT, runSh, systemBinDir, writeSh, writeShBin } from "./install.test-helpers.ts";

const SLICE = installerSlice(
  ["PLUGIN", "LEGACY_PLUGIN", "APP_DIR", "OVIS_HOME", "SERVICE", "AGENT_LABEL"],
  ["say", "fail", "kill_tree", "bounded", "is_core", "core_dirs", "saved_setting", "find_core", "pick_runtime", "core_settings", "xml_text", "unit_text", "core_service"],
);
const dir = mkdtempSync(join(tmpdir(), "ovis-install-core-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SYSTEM = systemBinDir(dir, ["herdr", "herdr-core", "hc"]);
const CORE = `[ "$1" = --version ] && echo "hc 0.1.17" || { echo "ran $*" >> "$(dirname "$0")/ran"; exit 1; }`;

function pc(tools: Record<string, string> = {}) {
  const home = mkdtempSync(join(dir, "home-")), bin = join(home, "tools");
  writeShBin(bin, tools);
  return { home, bin, env: { HOME: home, PATH: `${bin}:${SYSTEM}`, OVIS_RUNTIME: "", XDG_CONFIG_HOME: "", OVIS_HC_BIN: "", HC_SESSION: "", HC_SOCKET: "" } };
}
const sh = (call: string, env: Record<string, string>) => runSh(`${SLICE}\n${call}`, { env });

describe("find_core", () => {
  it("finds herdr-core/hc on PATH, saved env, OVIS_HC_BIN, and cargo bin while skipping non-hc, failing, or hung binaries", () => {
    const hc1 = pc({ "herdr-core": CORE });
    expect(sh('find_core && echo "CORE $core"', hc1.env).out).toContain(`CORE ${hc1.bin}/herdr-core`);
    expect(existsSync(join(hc1.bin, "ran"))).toBe(false);

    const hc2 = pc({ hc: CORE });
    expect(sh('find_core && echo "CORE $core"', hc2.env).out).toContain(`CORE ${hc2.bin}/hc`);

    for (const [tools, checkMs] of [
      [{ hc: 'echo "hc 3.2 window manager client" >&2; echo "herbstclient 0.9"' }, false],
      [{ hc: 'echo "hc 0.1.17"; exit 1' }, false],
      [{ hc: "exec sleep 60" }, true],
    ] as const) {
      const r = sh("find_core || echo NONE", pc(tools).env);
      expect(r.out).toContain("NONE");
      if (checkMs) expect(r.ms).toBeLessThan(15_000);
    }

    const saved = pc(), own = join(saved.home, "own-hc");
    writeSh(own, CORE);
    mkdirSync(join(saved.home, ".config", "ovis"), { recursive: true });
    writeFileSync(join(saved.home, ".config", "ovis", "env"), `OVIS_RUNTIME=herdr-core\nOVIS_HC_BIN="${own}"\n`);
    expect(sh('find_core && echo "CORE $core"', saved.env).out).toContain(`CORE ${own}`);
    writeFileSync(join(saved.home, ".config", "ovis", "env"), `OVIS_HC_BIN=${join(saved.home, "gone")}\n`);
    expect(sh("find_core || echo NONE", saved.env).out).toContain("NONE");

    const withOverride = pc({ hc: CORE }), overrideBin = join(withOverride.home, "own-hc");
    writeSh(overrideBin, CORE);
    expect(sh('find_core && echo "CORE $core"', { ...withOverride.env, OVIS_HC_BIN: overrideBin }).out).toContain(`CORE ${overrideBin}`);

    const cargo = pc();
    writeSh(join(cargo.home, ".cargo", "bin", "herdr-core"), CORE);
    expect(sh('find_core && echo "CORE $core"', cargo.env).out).toContain(`CORE ${cargo.home}/.cargo/bin/herdr-core`);
  }, 20_000);
});

describe("pick_runtime", () => {
  const pick = (env: Record<string, string>) => sh('pick_runtime; echo "RUNTIME $runtime"', env);

  it("chooses between herdr and herdr-core across fresh installs, upgrades, conflicts, and OVIS_RUNTIME overrides", () => {
    const herdr = "echo herdr 0.9.5";
    const plugin = '[ "$1 $2" = "plugin list" ] && echo "- devswha.ovis (Ovis) enabled [github:devswha/ovis@v0.4.22]"; exit 0';
    for (const [tools, extra, want, notWant, code] of [
      [{ "herdr-core": CORE }, {}, "RUNTIME herdr-core", "", 0],
      [{ "herdr-core": CORE, herdr }, {}, "RUNTIME herdr", "herdr-core", 0],
      [{}, {}, "RUNTIME herdr\n", "", 0],
      [{ "herdr-core": CORE }, { OVIS_RUNTIME: "herdr" }, "RUNTIME herdr\n", "", 0],
      [{ "herdr-core": CORE, herdr }, { OVIS_RUNTIME: "herdr-core" }, "RUNTIME herdr-core", "", 0],
      [{}, { OVIS_RUNTIME: "herdr-core" }, "no herdr-core (hc) answers", "", 1],
      [{}, { OVIS_RUNTIME: "tmux" }, "OVIS_RUNTIME=tmux is not a runtime", "", 1],
      [{ "herdr-core": CORE, herdr: plugin }, { OVIS_RUNTIME: "herdr-core" }, "already runs here as a herdr plugin", "", 1],
    ] as const) {
      const r = pick({ ...pc(tools).env, ...extra });
      expect(r.code, r.out).toBe(code);
      expect(r.out).toContain(want);
      if (notWant) expect(r.out).not.toContain(notWant);
      if (want.includes("already runs")) expect(r.out).toContain("herdr plugin config-dir devswha.ovis");
    }

    const kept = pc({ "herdr-core": CORE, herdr });
    mkdirSync(join(kept.home, ".local", "share", "ovis", "app", ".git"), { recursive: true });
    expect(pick(kept.env).out).toContain("RUNTIME herdr-core");

    const missing = pc({ herdr });
    mkdirSync(join(missing.home, ".local", "share", "ovis", "app", ".git"), { recursive: true });
    const r = pick(missing.env);
    expect([r.code, r.out.includes("no herdr-core (hc) answers"), r.out.includes("RUNTIME herdr")]).toEqual([1, true, false]);
  });
});

describe("core_settings", () => {
  it("writes owner-only env settings idempotently, preserves lines/modes, updates hc/session, and honors legacy config dir", () => {
    const a = pc(), envA = join(a.home, ".config", "ovis", "env");
    sh("core_settings; core_settings", a.env);
    expect([readFileSync(envA, "utf8"), statSync(envA).mode & 0o777]).toEqual(["OVIS_RUNTIME=herdr-core\n", 0o600]);

    const b = pc(), cfgB = join(b.home, ".config", "ovis");
    mkdirSync(cfgB, { recursive: true });
    writeFileSync(join(cfgB, "env"), "OVIS_TOKEN=secret", { mode: 0o600 });
    sh("core_settings", b.env);
    expect(readFileSync(join(cfgB, "env"), "utf8")).toBe("OVIS_TOKEN=secret\nOVIS_RUNTIME=herdr-core\n");

    const c = pc(), cfgC = join(c.home, ".config", "ovis");
    mkdirSync(cfgC, { recursive: true });
    writeFileSync(join(cfgC, "env"), "PORT=7400\nOVIS_RUNTIME=herdr-core\n", { mode: 0o600 });
    writeFileSync(join(cfgC, ".env"), "OVIS_TOKEN=secret\nOVIS_RUNTIME=herdr\nHERDR_WEB_RUNTIME=herdr\n", { mode: 0o600 });
    expect(sh("core_settings", c.env).out).toContain(".env named another runtime");
    expect([readFileSync(join(cfgC, "env"), "utf8"), readFileSync(join(cfgC, ".env"), "utf8"), statSync(join(cfgC, ".env")).mode & 0o777]).toEqual(["PORT=7400\nOVIS_RUNTIME=herdr-core\n", "OVIS_TOKEN=secret\n", 0o600]);
    expect(sh("core_settings", c.env).out).not.toContain("another runtime");

    const d = pc(), cfgD = join(d.home, ".config", "ovis");
    mkdirSync(cfgD, { recursive: true });
    writeFileSync(join(cfgD, ".env"), "OVIS_HC_BIN=/gone/hc\nPORT=7400\n", { mode: 0o600 });
    sh("core=/opt/hc/herdr-core; core_settings", d.env);
    expect([readFileSync(join(cfgD, "env"), "utf8"), readFileSync(join(cfgD, ".env"), "utf8")]).toEqual(["OVIS_RUNTIME=herdr-core\nOVIS_HC_BIN=/opt/hc/herdr-core\n", "PORT=7400\n"]);
    sh("core=/elsewhere/hc; core_settings", d.env);
    expect([readFileSync(join(cfgD, "env"), "utf8"), existsSync(join(cfgD, "env.new"))]).toEqual(["OVIS_RUNTIME=herdr-core\nOVIS_HC_BIN=/elsewhere/hc\n", false]);

    const e = pc(), envE = join(e.home, ".config", "ovis", "env");
    sh("core_settings", { ...e.env, HC_SESSION: "work", HC_SOCKET: "/run/hc/work.sock" });
    expect(readFileSync(envE, "utf8")).toBe("OVIS_RUNTIME=herdr-core\nHC_SESSION=work\nHC_SOCKET=/run/hc/work.sock\n");
    sh("core_settings", { ...e.env, HC_SESSION: "other" });
    expect([readFileSync(envE, "utf8").includes("HC_SESSION=work\n"), readFileSync(envE, "utf8").includes("other")]).toEqual([true, false]);

    const legacy = pc();
    mkdirSync(join(legacy.home, ".config", "herdr-web-ui"), { recursive: true });
    sh("core_settings", legacy.env);
    expect([readFileSync(join(legacy.home, ".config", "herdr-web-ui", "env"), "utf8"), existsSync(join(legacy.home, ".config", "ovis"))]).toEqual(["OVIS_RUNTIME=herdr-core\n", false]);
  });
});

describe("core_service and install_core", () => {
  const bun = "exit 0";

  it("registers systemd and launchd services, escapes syntax, rejects newline PATH, and handles missing/refusing systemd", () => {
    const linux = pc({ bun, systemctl: recorderStub("systemctl"), loginctl: recorderStub("loginctl", "echo Linger=no") });
    const lRes = sh("os=linux; core_settings; core_service", linux.env);
    const unit = readFileSync(join(linux.home, ".config", "systemd", "user", "ovis.service"), "utf8");
    const app = join(linux.home, ".local", "share", "ovis", "app");
    for (const needle of ["Type=oneshot\nRemainAfterExit=yes\n", `ExecStart="${linux.bin}/bun" "${app}/scripts/plugin.ts" start\n`, `ExecStop="${linux.bin}/bun" "${app}/scripts/plugin.ts" stop\n`, `Environment="PATH=${linux.env["PATH"]}"\n`, `Environment="HERDR_PLUGIN_CONFIG_DIR=${linux.home}/.config/ovis"\nEnvironment="HERDR_PLUGIN_STATE_DIR=${linux.home}/.local/state/ovis"\n`, "WantedBy=default.target"]) expect(unit).toContain(needle);
    expect(readFileSync(join(linux.home, "calls"), "utf8")).toContain("systemctl --user enable --now ovis.service");
    expect([lRes.out.includes("starts at login (systemd"), lRes.out.includes("loginctl enable-linger")]).toEqual([true, true]);

    const escLinux = pc({ bun, systemctl: "exit 0" });
    sh("os=linux; core_settings; core_service", { ...escLinux.env, PATH: `${escLinux.env["PATH"]}:/opt/50% "tools" \\x & $HOME` });
    expect(readFileSync(join(escLinux.home, ".config", "systemd", "user", "ovis.service"), "utf8")).toContain(':/opt/50%% \\"tools\\" \\\\x & $HOME"\n');
    const escMac = pc({ bun, launchctl: "exit 0", id: "echo 501" });
    sh("os=darwin; core_settings; core_service", { ...escMac.env, PATH: `${escMac.env["PATH"]}:/Users/me/tools & <utilities>` });
    expect(readFileSync(join(escMac.home, "Library", "LaunchAgents", "sh.ovis.server.plist"), "utf8")).toContain(":/Users/me/tools &amp; &lt;utilities&gt;</string>");

    const nl = pc({ bun, systemctl: "exit 0" });
    const nlRes = sh("os=linux; core_settings; core_service", { ...nl.env, PATH: `${nl.env["PATH"]}:/bin\nExecStartPost=/bin/true` });
    expect([nlRes.code, nlRes.out.includes("a newline in PATH or HOME"), existsSync(join(nl.home, ".config", "systemd"))]).toEqual([1, true, false]);

    const none = pc({ bun }), without = sh("os=linux; core_settings; core_service", none.env);
    expect([without.code, without.out.includes("no user service manager"), existsSync(join(none.home, ".config", "systemd"))]).toEqual([0, true, false]);
    const refusing = pc({ bun, systemctl: '[ "$2" = show-environment ] && exit 0; exit 1' }), refused = sh("os=linux; core_settings; core_service", refusing.env);
    expect([refused.code, refused.out.includes("systemd did not take")]).toEqual([0, true]);

    const mac = pc({ bun, launchctl: recorderStub("launchctl"), id: '[ "$1" = -u ] && echo 501' });
    const mRes = sh("os=darwin; core_settings; core_service", mac.env);
    const agent = join(mac.home, "Library", "LaunchAgents", "sh.ovis.server.plist"), plist = readFileSync(agent, "utf8");
    for (const needle of [`<array><string>${mac.bin}/bun</string><string>${mac.home}/.local/share/ovis/app/scripts/plugin.ts</string><string>start</string></array>`, "<key>RunAtLoad</key><true/>", `<key>HERDR_PLUGIN_CONFIG_DIR</key><string>${mac.home}/.config/ovis</string>`, `<key>HERDR_PLUGIN_STATE_DIR</key><string>${mac.home}/.local/state/ovis</string>`, "<key>AbandonProcessGroup</key><true/>"]) expect(plist).toContain(needle);
    expect(readFileSync(join(mac.home, "calls"), "utf8")).toBe(`launchctl bootout gui/501/sh.ovis.server\nlaunchctl bootstrap gui/501 ${agent}\n`);
    expect(mRes.out).toContain("starts at login (launchd");
    lintPlist(agent);
  });

  it("install_core builds from source after herdr-plugin.toml's preflight step", () => {
    const manifest = readFileSync(join(REPO_ROOT, "herdr-plugin.toml"), "utf8");
    const preflight = [...manifest.matchAll(/\[\[build\]\]\ncommand = (\[.*\])\nplatforms = \["linux", "macos"\]/g)]
      .map((m) => (JSON.parse(m[1]!) as string[]).join(" ")).filter((s) => s.includes("preflight"));
    expect(preflight).toEqual(["sh scripts/preflight.sh"]);
    expect(installerFn("install_core")).toContain(`(cd "$APP_DIR.new" && ${preflight[0]} && sh scripts/with-bun.sh install && sh scripts/with-bun.sh run build)`);
  });
});
