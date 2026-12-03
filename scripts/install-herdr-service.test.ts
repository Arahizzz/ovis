import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installerSlice, lintPlist, recorderStub, REPO_ROOT, runSh, systemBinDir, writeSh, writeShBin } from "./install.test-helpers.ts";

setDefaultTimeout(60_000);
const SLICE = installerSlice(
  ["BIN_DIR", "OVIS_HOME", "HERDR_SERVICE", "HERDR_UNIT_DESCRIPTION", "HERDR_AGENT_LABEL"],
  ["say", "fail", "link", "quoted", "xml_text", "unit_text", "herdr_running", "keep_lingering", "desktop_pc", "service_path", "utf8_locale", "herdr_unit_ours", "forget_herdr_unit", "unit_not_wanted", "start_herdr", "herdr_failed", "running_lines", "unit_gone_line", "mac_agent_line", "herdr_command", "stop_plugin_server"],
);

const dir = mkdtempSync(join(tmpdir(), "ovis-install-herdr-"));
afterAll(() => {
  for (const file of readdirSync(dir).filter((n) => n.startsWith("home-")).map((h) => join(dir, h, "herdr.pid")).filter(existsSync)) {
    try { process.kill(Number(readFileSync(file, "utf8")), "SIGKILL"); } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});
const SYSTEM = systemBinDir(dir, ["herdr", "systemctl", "loginctl", "launchctl", "id"]);

const HERDR = `case "$*" in
  "status server --json") if [ -e "$HOME/up" ]; then echo '{"running":true}'; else echo '{"running":false}'; fi ;;
  server)
    echo "herdr server $$" >> "$HOME/calls"
    [ ! -e "$HOME/broken" ] || { echo "herdr: broken" >&2; exit 1; }
    echo $$ > "$HOME/herdr.pid"; echo "herdr server running"; touch "$HOME/up"; exec sleep 600 ;;
  *) echo "unexpected herdr $*" >&2; exit 1 ;;
esac`;
const SYSTEMCTL = recorderStub("systemctl", `case "$*" in
  "--user restart ovis-herdr.service") [ -e "$HOME/systemd-refuses" ] && exit 1; "$HOME/tools/herdr" server >/dev/null 2>&1 </dev/null & ;;
  "--user is-active ovis-herdr.service") if [ -e "$HOME/unit-ran" ]; then echo active; else echo inactive; exit 3; fi ;;
  "is-enabled --quiet display-manager.service") [ -e "$HOME/display-manager" ] || exit 1 ;;
esac
exit 0`);
const id = 'case "$1" in -u) echo 501 ;; -un) echo alice ;; esac';
const logind = (linger: "yes" | "no" | "", enable = false) => recorderStub("loginctl", `case "$*" in
  "show-user "*" -p Linger --value") ${linger ? `echo ${linger}` : "exit 1"} ;;
  "show-user "*" -p Display --value") [ ! -e "$HOME/graphical" ] || echo c2 ;;
  "list-sessions --no-legend") echo "c1 1000 alice - pts/0 active no -"; [ ! -e "$HOME/x11-session" ] || echo "c3 1001 bob seat0 tty2 active no -" ;;
  "show-session c1 -p Type --value") echo tty ;;
  "show-session c3 -p Type --value") echo x11 ;;
  "--no-ask-password enable-linger "*) ${enable ? "exit 0" : "exit 1"} ;;
  disable-linger*) ;;
  *) exit 1 ;;
esac`);
const LINGERS = logind("yes");
const unitOf = (home: string) => join(home, ".config", "systemd", "user", "ovis-herdr.service");
const NOTE = (home: string) => join(home, ".local", "share", "ovis", "lingering");
const plistOf = (home: string) => join(home, "Library", "LaunchAgents", "sh.ovis.herdr-server.plist");
const SSH = { XDG_SESSION_TYPE: "tty" };

type Pc = { home: string; bin: string; env: Record<string, string>; calls: () => string[]; stop: () => void };
function withPc<T>(tools: Record<string, string>, fn: (p: Pc) => T): T {
  const home = mkdtempSync(join(dir, "home-")), bin = join(home, "tools");
  writeShBin(bin, { herdr: HERDR, ...tools });
  const calls = () => existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8").trim().split("\n") : [];
  const stop = () => { if (existsSync(join(home, "herdr.pid"))) try { process.kill(Number(readFileSync(join(home, "herdr.pid"), "utf8")), "SIGKILL"); } catch {} };
  const p: Pc = { home, bin, calls, stop, env: { HOME: home, PATH: `${bin}:${SYSTEM}`, XDG_CONFIG_HOME: "", TERM: "dumb" } };
  try { return fn(p); } finally { stop(); }
}
const withSystemd = <T,>(loginctl: string, fn: (p: Pc) => T) => withPc({ systemctl: SYSTEMCTL, loginctl, id }, fn);
const sh = (call: string, env: Record<string, string>) => runSh(`${SLICE}\nterminal=0\n${call}`, { env, timeout: 40_000 });

describe.skipIf(process.platform === "win32")("start_herdr on Linux, with a user systemd", () => {
  it("registers, enables, and starts ovis-herdr.service identically on reruns, preserving PATH, locale, and HERDR_SESSION", () => {
    withSystemd(LINGERS, (linux) => {
      const r = sh('os=linux; start_herdr; echo "kept=$herdr_kept lingering=$lingering"', { ...linux.env, ...SSH });
      expect([r.code, r.out.includes("kept=systemd lingering=on"), r.out.includes("herdr server running")]).toEqual([0, true, false]);
      const expected = `[Unit]\nDescription=herdr for Ovis: herdr's server, headless, which starts Ovis\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nKillMode=process\nWorkingDirectory=~\nEnvironment="PATH=${linux.env["PATH"]}:${linux.home}/.local/bin:${linux.home}/.bun/bin"\nEnvironment="LC_CTYPE=C.UTF-8"\nExecStart=/bin/sh -c '"$$0" server </dev/null &' "${linux.bin}/herdr"\n\n[Install]\nWantedBy=default.target\n`;
      expect(readFileSync(unitOf(linux.home), "utf8")).toBe(expected);
      expect(linux.calls().filter((c) => c.startsWith("systemctl"))).toEqual(["systemctl is-enabled --quiet display-manager.service", "systemctl --user show-environment", "systemctl --user daemon-reload", "systemctl --user enable ovis-herdr.service", "systemctl --user restart ovis-herdr.service"]);
      linux.stop();
      rmSync(join(linux.home, "up"));
      expect([sh("os=linux; start_herdr", { ...linux.env, ...SSH }).code, readFileSync(unitOf(linux.home), "utf8"), readdirSync(join(linux.home, ".config", "systemd", "user"))]).toEqual([0, expected, ["ovis-herdr.service"]]);
    });
    withSystemd(LINGERS, (linux) => {
      const own = `${linux.bin}:${linux.home}/.local/bin:${SYSTEM}`;
      expect(sh(`os=linux; original_path='${own}'; start_herdr`, { ...linux.env, LANG: "ko_KR.UTF-8", HERDR_SESSION: "work" }).code).toBe(0);
      const unit = readFileSync(unitOf(linux.home), "utf8");
      expect([unit.includes(`Environment="PATH=${own}:${linux.home}/.bun/bin"\n`), unit.includes('Environment="LC_CTYPE=ko_KR.UTF-8"\nEnvironment="LANG=ko_KR.UTF-8"\nEnvironment="HERDR_SESSION=work"\n')]).toEqual([true, true]);
    });
    withSystemd(LINGERS, (plain) => {
      expect(sh("os=linux; start_herdr", { ...plain.env, LANG: "C", LC_CTYPE: "en_US.utf8" }).code).toBe(0);
      const unit = readFileSync(unitOf(plain.home), "utf8");
      expect([unit.includes('Environment="LC_CTYPE=en_US.utf8"\n'), unit.includes("LANG=")]).toEqual([true, false]);
    });
  });

  it("handles lingering enable, linger-off/unknown, forwarded X over SSH, --no-service, and systemd refusal", () => {
    withSystemd(logind("no", true), (linux) => {
      const r = sh('os=linux; start_herdr; echo "kept=$herdr_kept lingering=$lingering"', linux.env);
      expect([r.out.includes("kept=systemd lingering=turned-on"), linux.calls().includes("loginctl --no-ask-password enable-linger alice"), readFileSync(NOTE(linux.home), "utf8"), existsSync(unitOf(linux.home))]).toEqual([true, true, "alice\n", true]);
    });
    for (const [loginctl, state] of [[logind("no"), "off"], [logind(""), "unknown"]] as const) {
      withSystemd(loginctl, (linux) => {
        const r = sh('os=linux; start_herdr; echo "kept=$herdr_kept lingering=$lingering"', linux.env);
        expect([r.code, r.out.includes(`kept=linger-off lingering=${state}`), existsSync(unitOf(linux.home)), existsSync(NOTE(linux.home)), linux.calls().filter((c) => c.startsWith("systemctl --user")), linux.calls().filter((c) => c.startsWith("herdr server")).length]).toEqual([0, true, false, false, ["systemctl --user show-environment"], 1]);
        if (process.platform === "linux" && Bun.which("setsid")) {
          const pid = Number(readFileSync(join(linux.home, "herdr.pid"), "utf8"));
          expect(Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[3])).toBe(pid);
        }
      });
    }
    withSystemd(LINGERS, (linux) => {
      expect([sh('os=linux; start_herdr; echo "kept=$herdr_kept"', { ...linux.env, XDG_SESSION_TYPE: "tty", DISPLAY: "localhost:10.0" }).out.includes("kept=systemd"), existsSync(unitOf(linux.home))]).toEqual([true, true]);
    });
    withSystemd(logind("no", true), (linux) => {
      const r = sh('os=linux; no_service=1; start_herdr; echo "kept=$herdr_kept"', linux.env);
      expect([r.out.includes("kept=declined"), existsSync(unitOf(linux.home)), linux.calls().filter((c) => c.startsWith("systemctl") || c.startsWith("loginctl")), linux.calls().filter((c) => c.startsWith("herdr server")).length]).toEqual([true, false, [], 1]);
    });
    withSystemd(LINGERS, (linux) => {
      writeFileSync(join(linux.home, "systemd-refuses"), "");
      const r = sh('os=linux; start_herdr; echo "kept=$herdr_kept"', linux.env);
      expect([r.code, r.out.includes("systemd did not take"), r.out.includes("kept=once"), linux.calls().filter((c) => c.startsWith("herdr server")).length]).toEqual([0, true, true, 1]);
    });
  });

  it.each<[string, Record<string, string>, string, string]>([
    ["a Wayland session", { XDG_SESSION_TYPE: "wayland" }, "", "a desktop session"],
    ["an X display with no session type", { WAYLAND_DISPLAY: "wayland-0" }, "", "a desktop session"],
    ["an SSH login into a PC with a display manager", SSH, "display-manager", "a display manager (a desktop's login screen)"],
    ["an SSH login of a user with a graphical session open", SSH, "graphical", "a graphical session of yours"],
    ["an SSH login into a PC where someone has an X session", SSH, "x11-session", "a graphical session"],
  ])("counts %s as a desktop: no unit, lingering untouched, herdr started once", (_what, env, flag, found) => {
    withPc({ systemctl: SYSTEMCTL, loginctl: logind("no", true), id }, (linux) => {
      if (flag) writeFileSync(join(linux.home, flag), "");
      const r = sh('os=linux; start_herdr; echo "kept=$herdr_kept found=$desktop_found"', { ...linux.env, ...env });
      expect([r.code, r.out.includes(`kept=desktop found=${found}`), existsSync(unitOf(linux.home))]).toEqual([0, true, false]);
      expect(linux.calls().filter((c) => /systemctl --user|enable-linger|-p Linger/.test(c))).toEqual([]);
      expect(linux.calls().filter((c) => c.startsWith("herdr server"))).toHaveLength(1);
    });
  });

  it("removes unwanted prior units (stopped or running) without stopping herdr, and preserves user-owned units", () => {
    for (const [why, change, call, note] of [["linger-off", "lingering", "", false], ["declined", "", "no_service=1; ", true], ["desktop", "display-manager", "", true]] as const) {
      withPc({ systemctl: SYSTEMCTL, loginctl: logind("no", true), id }, (linux) => {
        expect(sh("os=linux; start_herdr", linux.env).code).toBe(0);
        expect([existsSync(unitOf(linux.home)), existsSync(NOTE(linux.home))]).toEqual([true, true]);
        linux.stop();
        rmSync(join(linux.home, "up"));
        writeSh(join(linux.bin, "loginctl"), logind(change === "lingering" ? "no" : "yes"));
        if (change === "display-manager") writeFileSync(join(linux.home, "display-manager"), "");
        const before = linux.calls().length;
        const r = sh(`os=linux; ${call}start_herdr; echo "kept=$herdr_kept gone=$herdr_unit_gone"`, { ...linux.env, ...SSH });
        expect([r.code, r.out.includes(`kept=${why} gone=${why}`), existsSync(unitOf(linux.home)), existsSync(NOTE(linux.home))]).toEqual([0, true, false, note]);
        expect(linux.calls().slice(before).filter((l) => l.startsWith("systemctl --user") && l !== "systemctl --user show-environment")).toEqual(["systemctl --user disable ovis-herdr.service", "systemctl --user daemon-reload"]);
      });
    }

    withPc({ systemctl: SYSTEMCTL, loginctl: logind("no"), id }, (theirs) => {
      mkdirSync(join(theirs.home, ".config", "systemd", "user"), { recursive: true });
      writeFileSync(unitOf(theirs.home), "[Unit]\nDescription=my own herdr\n");
      expect(sh('os=linux; start_herdr; echo "gone=[$herdr_unit_gone]"', { ...theirs.env, herdr_unit_gone: "" }).out).toContain("gone=[]");
      expect(readFileSync(unitOf(theirs.home), "utf8")).toBe("[Unit]\nDescription=my own herdr\n");
    });

    for (const [why, change, call, ran, doomed] of [["linger-off", "lingering", "", true, "1"], ["linger-off", "lingering", "", false, "0"], ["declined", "", "no_service=1; ", true, "0"], ["desktop", "graphical", "", true, "0"]] as const) {
      withPc({ systemctl: SYSTEMCTL, loginctl: LINGERS, id }, (linux) => {
        expect(sh("os=linux; start_herdr", { ...linux.env, ...SSH }).code).toBe(0);
        if (ran) writeFileSync(join(linux.home, "unit-ran"), "");
        if (change === "lingering") writeSh(join(linux.bin, "loginctl"), logind("no"));
        if (change === "graphical") writeFileSync(join(linux.home, "graphical"), "");
        const before = linux.calls().length;
        const r = sh(`os=linux; herdr_unit_gone=; herdr_doomed=0; ${call}unit_not_wanted; echo "gone=$herdr_unit_gone doomed=$herdr_doomed"`, { ...linux.env, ...SSH });
        expect([r.out.includes(`gone=${why} doomed=${doomed}`), existsSync(unitOf(linux.home))]).toEqual([true, false]);
        expect(linux.calls().slice(before).some((l) => / (stop|restart|kill)\b/.test(l) || l.includes("enable-linger"))).toBe(false);
        expect(() => process.kill(Number(readFileSync(join(linux.home, "herdr.pid"), "utf8")), 0)).not.toThrow();
      });
    }

    withPc({ systemctl: SYSTEMCTL, loginctl: LINGERS, id }, (lingered) => {
      expect(sh("os=linux; start_herdr", lingered.env).code).toBe(0);
      expect(sh('os=linux; herdr_unit_gone=; herdr_doomed=0; unit_not_wanted; echo "gone=[$herdr_unit_gone]"', { ...lingered.env, ...SSH }).out).toContain("gone=[]");
      expect(existsSync(unitOf(lingered.home))).toBe(true);
    });
  });
});

describe.skipIf(process.platform === "win32")("stop_plugin_server, unmanaged start, macOS launchd, running_lines, and Uninstall", () => {
  const LAUNCHCTL = recorderStub("launchctl", `case "$1" in
  print) [ -e "$HOME/loaded" ] ;;
  bootstrap) [ -e "$HOME/no-gui" ] && exit 5; "$HOME/tools/herdr" server >/dev/null 2>&1 </dev/null & ;;
  kickstart) "$HOME/tools/herdr" server >/dev/null 2>&1 </dev/null & ;;
esac`);

  it("stops plugin server using herdr plugin state dir and starts herdr standalone without service manager", () => {
    withPc({ id }, ({ env }) => {
      expect(sh('PLUGIN=devswha.ovis; ovis_cli() { echo "$* dir=${HERDR_PLUGIN_STATE_DIR:-none}"; }; stop_plugin_server; stop_plugin_server >/dev/null; echo "after=${HERDR_PLUGIN_STATE_DIR:-none}"', env).out).toBe("after=none\n");
      const shown = 'PLUGIN=devswha.ovis; ovis_cli() { echo "$* dir=${HERDR_PLUGIN_STATE_DIR:-none}" >&3; }; stop_plugin_server 3>&1; echo "after=${HERDR_PLUGIN_STATE_DIR:-none}"';
      expect(sh(shown, env).out).toBe(`stop dir=${env["HOME"]}/.local/state/herdr/plugins/devswha.ovis\nafter=none\n`);
      expect(sh(shown, { ...env, XDG_STATE_HOME: "/srv/state" }).out).toBe("stop dir=/srv/state/herdr/plugins/devswha.ovis\nafter=none\n");
    });

    withPc({}, (linux) => {
      const r = sh('os=linux; start_herdr; echo "kept=$herdr_kept"', linux.env);
      expect([r.code, r.out.includes("kept=once"), r.out.includes("herdr server running"), r.ms < 15_000]).toEqual([0, true, false, true]);
      const pid = Number(readFileSync(join(linux.home, "herdr.pid"), "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
      if (process.platform === "linux") expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(linux.home);
      if (Bun.which("setsid") && process.platform === "linux") expect(Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[3])).toBe(pid);
    });

    withPc({}, (linux) => {
      writeFileSync(join(linux.home, "broken"), "");
      const r = sh("os=linux; start_herdr || herdr_failed", linux.env);
      expect([r.code, r.out.includes(`herdr did not start, so neither did the app; to see why: run ${linux.bin}/herdr server`), r.ms < 10_000]).toEqual([0, true, true]);
    });
  });

  it("handles macOS LaunchAgent bootstrap, kickstart, --no-service, and headless login fallback", () => {
    withPc({ launchctl: LAUNCHCTL, id }, (mac) => {
      const r = sh('os=darwin; start_herdr; echo "kept=$herdr_kept"', mac.env);
      expect([r.code, r.out.includes("kept=launchd")]).toEqual([0, true]);
      const plist = readFileSync(plistOf(mac.home), "utf8");
      for (const needle of ["<key>Label</key><string>sh.ovis.herdr-server</string>", `<key>ProgramArguments</key><array><string>${mac.bin}/herdr</string><string>server</string></array>`, "<key>RunAtLoad</key><true/>", "<key>AbandonProcessGroup</key><true/>", "<key>LC_CTYPE</key><string>UTF-8</string>", `<key>WorkingDirectory</key><string>${mac.home}</string>`, `<key>StandardOutPath</key><string>${mac.home}/Library/Logs/Ovis/herdr-server.log</string>`]) expect(plist).toContain(needle);
      expect(mac.calls().filter((c) => c.startsWith("launchctl"))).toEqual(["launchctl enable gui/501/sh.ovis.herdr-server", "launchctl print gui/501/sh.ovis.herdr-server", `launchctl bootstrap gui/501 ${plistOf(mac.home)}`]);
      lintPlist(plistOf(mac.home));
    });

    withPc({ launchctl: LAUNCHCTL, id }, (mac) => {
      writeFileSync(join(mac.home, "loaded"), "");
      expect(sh("os=darwin; start_herdr", mac.env).code).toBe(0);
      const calls = mac.calls().filter((c) => c.startsWith("launchctl"));
      expect(calls).toEqual(["launchctl enable gui/501/sh.ovis.herdr-server", "launchctl print gui/501/sh.ovis.herdr-server", "launchctl kickstart gui/501/sh.ovis.herdr-server"]);
      expect(calls.some((c) => c.includes("bootout"))).toBe(false);
    });

    withPc({ launchctl: LAUNCHCTL, id }, (mac) => {
      expect(sh('os=darwin; no_service=1; start_herdr; echo "kept=$herdr_kept"', mac.env).out).toContain("kept=declined");
      expect([existsSync(plistOf(mac.home)), mac.calls().filter((c) => c.startsWith("launchctl"))]).toEqual([false, []]);
    });

    withPc({ launchctl: LAUNCHCTL, id }, (mac) => {
      writeFileSync(join(mac.home, "no-gui"), "");
      const r = sh('os=darwin; start_herdr; echo "kept=$herdr_kept"', mac.env);
      expect([r.code, r.out.includes("kept=login"), existsSync(plistOf(mac.home)), mac.calls().filter((c) => c.startsWith("herdr server")).length]).toEqual([0, true, true, 1]);
    });
  });

  it("prints exact running_lines for every service state and nothing when stopped", () => {
    const ovis = (up: boolean) => `ovis_cli() { ${up ? 'echo "running http://127.0.0.1:7317 (pid 4242)"' : "echo stopped"}; }; ovis_command() { printf ovis; }; original_path=$PATH; herdr_bin=$(command -v herdr); runtime=herdr`;
    const lines = (state: string, up = true) => withPc({ id }, ({ env }) => sh(`${ovis(up)}; ${state}; running_lines`, env).out);
    const SEE = "Ovis: see them: ovis status, herdr status server. Stop Ovis: ovis stop (it starts again with herdr). Stop herdr and every terminal in it: herdr server stop\n";
    expect(lines("herdr_kept=systemd; lingering=turned-on")).toBe([
      "Ovis: Ovis runs now at http://127.0.0.1:7317, in herdr, which the user service ovis-herdr starts whenever this PC starts, with nobody logged in\n",
      SEE,
      "Ovis: a herdr that stops or crashes is not started again until this PC starts again, or until this installer runs again\n",
      "Ovis: lingering is on for alice now, so herdr runs with nobody logged in; the guide's Uninstall turns it off again\n",
    ].join(""));
    expect(lines("herdr_kept=; lingering=")).toBe("Ovis: Ovis runs now at http://127.0.0.1:7317, and starts whenever herdr does. See it: ovis status. Stop it: ovis stop\n");
    expect(lines("herdr_kept=systemd; lingering=on", false)).toBe("");

    for (const [state, contains, notContains] of [
      ["herdr_kept=linger-off; lingering=off", "which was started in the background and keeps running after you log out. Nothing starts it after a restart: lingering is off for alice, and turning it on needs an administrator (sudo loginctl enable-linger alice); then run this installer again and herdr starts whenever this PC starts\n", "lingering is on"],
      ["herdr_kept=desktop; lingering=; desktop_found='a graphical session of yours'", "which was started for now: this PC has a graphical session of yours, so after a restart herdr starts when you open it there, as before\n", ""],
      ["herdr_kept=declined; lingering=", "which was started for now, with no service (--no-service): after a restart herdr starts when you open it\n", ""],
      ["herdr_kept=once; lingering=", "which was started in the background: this PC has no user service manager, so after a restart run this installer again", ""],
      ["herdr_kept=launchd; lingering=", "which launchd starts at your login (", ""],
      ["herdr_kept=launchd; lingering=", "not started again until your next login", ""],
      ["herdr_kept=linger-off; lingering=off; herdr_unit_gone=linger-off", "Ovis: removed the user service ovis-herdr an earlier run set up: lingering is off for alice now, so it would start herdr at each login inside your service manager, which ends herdr with that login\n", ""],
      ["herdr_kept=declined; lingering=; herdr_unit_gone=declined", "Ovis: removed the user service ovis-herdr an earlier run set up, as --no-service asks: nothing starts herdr at boot now; herdr runs on until you stop it\n", ""],
      ["herdr_kept=; lingering=; herdr_unit_gone=desktop; desktop_found='a graphical session of yours'", "Ovis: removed the user service ovis-herdr an earlier run set up: this PC has a graphical session of yours, and herdr started at boot would give its terminals no display; herdr runs on until you stop it\n", ""],
      ["herdr_kept=; lingering=; herdr_unit_gone=linger-off; herdr_doomed=1", "Ovis: this herdr was started at this login by the user service ovis-herdr, inside your service manager, and lingering is off for alice: it ends when you log out, with every terminal in it. The installer removed that service. To have herdr outlive the logout, stop it (herdr server stop) and run this installer again; to have it start whenever this PC starts, an administrator turns lingering on (sudo loginctl enable-linger alice), then run this installer again\n", "removed the user service"],
      ["herdr_kept=; lingering=; herdr_unit_gone=linger-off; herdr_doomed=0", "Ovis: removed the user service ovis-herdr an earlier run set up: lingering is off for alice now", ""],
    ] as const) {
      const out = lines(state);
      expect(out).toContain(contains);
      if (notContains) expect(out).not.toContain(notContains);
    }

    withPc({ id }, ({ env, home }) => {
      mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(plistOf(home), "<plist/>");
      expect(sh(`${ovis(true)}; os=darwin; no_service=1; herdr_kept=declined; lingering=; running_lines`, env).out).toContain(`Ovis: the LaunchAgent sh.ovis.herdr-server is still there and starts herdr at your login: --no-service leaves it, since the Mac app sets up the same one. To have none: launchctl disable gui/501/sh.ovis.herdr-server; rm ${plistOf(home)}\n`);
      expect(sh(`${ovis(true)}; os=darwin; no_service=0; herdr_kept=launchd; lingering=; running_lines`, env).out).not.toContain("is still there");
    });
  });

  it("the guide's Uninstall removes systemd/launchd entries without stopping herdr and disables lingering only if installer enabled it", () => {
    const guide = readFileSync(join(REPO_ROOT, "docs", "guide.md"), "utf8");
    const uninstall = guide.slice(guide.indexOf("### Uninstall"), guide.indexOf("## How Ovis fits with herdr"));
    const line = (word: string) => uninstall.split("\n").find((t) => t.includes(word) && !t.trimStart().startsWith("#")) ?? "";
    const paste = (text: string, env: Record<string, string>) => Bun.spawnSync(["/bin/sh", "-c", text], { env, stdout: "pipe", stderr: "pipe", timeout: 20_000 });

    withPc({ systemctl: SYSTEMCTL, loginctl: logind("no", true), id }, (linux) => {
      expect(sh("os=linux; start_herdr", linux.env).code).toBe(0);
      const before = linux.calls().length;
      for (const word of ["ovis-herdr", "lingering"]) expect(paste(line(word), linux.env).exitCode, line(word)).toBe(0);
      const calls = linux.calls().slice(before);
      expect([calls.includes("systemctl --user disable ovis-herdr"), calls.some((c) => / (stop|kill)\b/.test(c)), calls.includes("loginctl disable-linger")]).toEqual([true, false, true]);
      expect([existsSync(unitOf(linux.home)), existsSync(NOTE(linux.home))]).toEqual([false, false]);
      expect(() => process.kill(Number(readFileSync(join(linux.home, "herdr.pid"), "utf8")), 0)).not.toThrow();
    });

    withPc({ systemctl: SYSTEMCTL, loginctl: logind("yes"), id }, (lingered) => {
      expect(sh("os=linux; start_herdr", lingered.env).code).toBe(0);
      paste(line("lingering"), lingered.env);
      expect(lingered.calls().filter((c) => c.includes("disable-linger"))).toEqual([]);
    });

    withPc({ launchctl: recorderStub("launchctl"), id }, (mac) => {
      mkdirSync(join(mac.home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(plistOf(mac.home), "<plist/>");
      expect(paste(line("sh.ovis.herdr-server"), mac.env).exitCode).toBe(0);
      expect([mac.calls(), existsSync(plistOf(mac.home))]).toEqual([["launchctl disable gui/501/sh.ovis.herdr-server"], false]);
    });
  });
});
