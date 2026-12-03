import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initGitCommit, INSTALLER, installerFn, installerSlice, linkTools, NODE_STUB, REPO_ROOT, runInstallAtTerminal, runInstallUnattended, runSh, sha256Bytes, writeSh, writeShBin } from "./install.test-helpers.ts";
import { activePluginScript } from "./plugin-runtime.ts";

const MARK = "# ovis launcher, written by install.sh";
const ADD_LINE = "to add this PC to your Ovis account: ";
const HINT_LINE = "to add this PC to your Ovis account, run in a terminal on this PC: ";
const WAITS_LINE = "the app is not running yet, so this PC was not added to your Ovis account. Once it runs, run in a terminal on this PC: ";
const OLD_READER_LINE = "this Ovis release would take a line typed ahead as its answer about the device that adds this PC, so the installer does not start that step for it. Update Ovis in Settings → Updates, then run in a terminal on this PC: ";
const UPDATE_LINE = "this Ovis is from before it could add a PC to an account from its terminal: update it in Settings → Updates, then run this installer again";
const TOKEN_LINE = "on a PC other people log in to, set OVIS_TOKEN first: without it any local user counts as this PC";
const USAGE = "usage: curl -fsSL https://ovis.sh/install.sh | sh -s -- [--add | --join-file <path>] [--account <id>] [--no-service] [--help]";
const ACCOUNT = "acct_1a2b3c4d5e6f";
const NOT_ADDED_LINE = "this PC was not added to your Ovis account; what the add said is above. To try again: ";
const NO_ACCOUNT_CHECK_LINE = "this Ovis release does not check the account --account names, so the installer does not add this PC with it. Update Ovis in Settings → Updates, then run on this PC: ";
const STARTED_LINE = ", in herdr, which was started in the background: this PC has no user service manager, so after a restart run this installer again";
const CTRL_C = "\x03";
const RUN_ENDS_WITHIN_MS = 45_000;
setDefaultTimeout(RUN_ENDS_WITHIN_MS + 15_000);

const SLICE = installerSlice(
  ["REPO", "BIN_DIR", "LAUNCHER_MARK", "OVIS_HOME", "HERDR_SERVICE", "HERDR_AGENT_LABEL", "ACCOUNT_SINCE", "JOIN_SINCE", "JOIN_PREFIX", "JOIN_MAX"],
  ["say", "link", "launcher_text", "find_other_ovis", "write_launcher", "ovis_command", "find_add_name", "add_reads_answers", "add_command", "in_foreground", "discard_typed", "add_pc", "token_line", "closing_lines", "release_js", "running_code", "quoted", "add_takes_account", "running_lines", "unit_gone_line", "mac_agent_line", "herdr_command", "ovis_cli", "at_least", "join_takes", "join_answerable", "join_command", "join_pc", "join_lines"],
);
const dir = mkdtempSync(join(tmpdir(), "ovis-install-command-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function pluginScript(knows: "add" | "link" | "neither" = "add", tui = false): string {
  const readTyped = `const typed = existsSync(process.env.SCRATCH + "/add-reads") ? { typed: await Promise.race([new Promise((resolve) => process.stdin.once("data", (line) => resolve(String(line)))), Bun.sleep(1500).then(() => null)]) } : {};`;
  const record = `{
  const { appendFileSync, existsSync } = await import("node:fs");
  if (!existsSync(process.env.SCRATCH + "/running")) { console.error("Ovis is not running at http://127.0.0.1:7317; start it first"); process.exit(1); }
  console.log("the add step");
  ${readTyped}
  appendFileSync(process.env.SCRATCH + "/add.calls", JSON.stringify({ command, rest, terminal: process.stdin.isTTY === true, ...typed, ...(process.env.RELEASE ? { release: process.env.RELEASE } : {}) }) + "\\n");
  if (existsSync(process.env.SCRATCH + "/add-waits")) { console.log("waiting for an approval"); await Bun.sleep(60_000); }
  process.exit(existsSync(process.env.SCRATCH + "/add-fails") ? 1 : 0);
}`;
  return `${tui ? '// "tui": this release knows ovis tui\n' : ""}${knows === "add" ? "// COMMAND_ALIASES: this release knows add and login\n" : ""}const [command = "status", ...rest] = process.argv.slice(2);
if (process.env.OVIS_JOIN || (command !== "join" && process.env.OVIS_INVITE)) (await import("node:fs")).appendFileSync(process.env.SCRATCH + "/leaked", command + "\\n");
if (command === "phone") console.log("the phone step");
else if (command === "status" && (await import("node:fs")).existsSync(process.env.SCRATCH + "/running")) console.log("running http://127.0.0.1:7317 (pid 1234)");
else if (['add', 'login', 'link'].includes(command) && ${knows === "neither" ? "true" : knows === "link" ? 'command !== "link"' : "false"}) { console.error("usage: bun scripts/plugin.ts <start|stop|status|pair|phone|phone-setup>"); process.exit(2); }
else if (${knows === "neither" ? "false" : knows === "add" ? '["add", "login", "link"].includes(command)' : 'command === "link"'}) ${record}
else if (command === "join") {
  const { appendFileSync, existsSync, readFileSync } = await import("node:fs");
  if (!existsSync(process.env.SCRATCH + "/running")) { console.error("Ovis is not running on this PC."); process.exit(13); }
  console.log("the join step");
  ${readTyped}
  appendFileSync(process.env.SCRATCH + "/join.calls", JSON.stringify({ rest, terminal: process.stdin.isTTY === true, invite: process.env.OVIS_INVITE ?? null, ...typed, ...(process.env.RELEASE ? { release: process.env.RELEASE } : {}) }) + "\\n");
  process.exit(existsSync(process.env.SCRATCH + "/join-exit") ? Number(readFileSync(process.env.SCRATCH + "/join-exit", "utf8")) : 0);
}
else console.log(JSON.stringify({ root: import.meta.dir, command, rest, config: process.env.HERDR_PLUGIN_CONFIG_DIR ?? null, state: process.env.HERDR_PLUGIN_STATE_DIR ?? null }));
`;
}

function readerScript(reader: "new" | "old" | "before-account"): string {
  const answerOf = `export function answerOf(line: string, digits: string, whole = false): "approve" | "decline" | null { return null; }\n`;
  if (reader === "new") return `${answerOf}export const flags = ["--account"];\n`;
  if (reader === "before-account") return answerOf;
  return `export function approves(answer: string, digits: string): boolean { return false; }\n// Type the last three digits to approve [y/N]; nothing here is called answerOf (the word alone, in a comment, is not the function)\n`;
}

const STAND_INS: Record<string, string> = {
  herdr: `case "$*" in
  --version) echo "herdr 0.9.3" ;;
  "plugin list") echo "$(cat "$SCRATCH/plugin-id") 0.0.0" ;;
  "plugin list --json") printf '{"result":{"plugins":[{"plugin_id":"someone.else","plugin_root":"/nowhere"},{"plugin_id":"%s","plugin_root":"%s"}]}}\\n' "$(cat "$SCRATCH/plugin-id")" "$(cat "$SCRATCH/plugin-root")" ;;
  "plugin config-dir "*) echo "$SCRATCH/herdr-config/$3" ;;
  "status server --json") if [ -e "$SCRATCH/running" ]; then echo '{"running":true}'; else echo '{"running":false}'; fi ;;
  "plugin action invoke "*) ;;
  server) [ -e "$SCRATCH/herdr-starts" ] || { echo "herdr: cannot start here" >&2; exit 1; }; [ -z "\${OVIS_JOIN:-}\${OVIS_INVITE:-}" ] || : >"$SCRATCH/herdr-has-invite"; : >"$SCRATCH/running" ;;
  *) echo "unexpected herdr $*" >&2; exit 1 ;;
esac`,
  node: NODE_STUB,
  curl: `echo "unexpected curl $*" >&2; exit 1`,
};
const TOOLS = ["sh", "cat", "uname", "ldd", "grep", "git", "tar", "awk", "sed", "mktemp", "rm", "sleep", "mv", "mkdir", "cp", "chmod", "ps", "tail", "readlink", "stty", "dd"] as const;

class Pc {
  readonly scratch: string;
  readonly bin: string;
  readonly launcher: string;
  readonly app: string;

  constructor(options: { herdr?: boolean; home?: string } = {}) {
    this.scratch = mkdtempSync(join(dir, options.home ?? "pc-"));
    this.bin = join(this.scratch, "bin");
    this.launcher = join(this.scratch, ".local", "bin", "ovis");
    this.app = join(this.scratch, ".local", "share", "ovis", "app");
    linkTools(this.bin, TOOLS);
    symlinkSync(process.execPath, join(this.bin, "bun"));
    const names = options.herdr === false ? ["node", "curl"] : ["herdr", "node", "curl"];
    writeShBin(this.bin, Object.fromEntries(names.map((n) => [n, STAND_INS[n]!])));
    this.plugin("plugin");
  }

  plugin(name: string, knows: "add" | "link" | "neither" = "add", id = "devswha.ovis", reader: "new" | "old" | "before-account" = "new", joins = knows !== "neither"): string {
    const root = join(this.scratch, name);
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "plugin.ts"), pluginScript(knows));
    if (knows !== "neither") writeFileSync(join(root, "scripts", "plugin-link.ts"), readerScript(reader));
    rmSync(join(root, "scripts", "plugin-join.ts"), { force: true });
    if (joins) writeFileSync(join(root, "scripts", "plugin-join.ts"), "export async function join() {}\n");
    writeFileSync(join(this.scratch, "plugin-id"), id);
    writeFileSync(join(this.scratch, "plugin-root"), root);
    return root;
  }
  noPlugin(): this { writeFileSync(join(this.scratch, "plugin-id"), "someone.other"); return this; }
  core(): string {
    mkdirSync(join(this.app, "scripts"), { recursive: true });
    writeFileSync(join(this.app, "scripts", "plugin.ts"), pluginScript());
    writeFileSync(join(this.app, "scripts", "plugin-link.ts"), readerScript("new"));
    return this.app;
  }
  checkout(name: string, knows: "add" | "link" | "neither" = "neither"): string {
    const root = this.plugin(name, knows);
    initGitCommit(root, { env: this.environment(), message: "the version first installed" });
    return root;
  }
  release(root: string, knows: "add" | "link" | "neither", opts: { port?: number | string; state?: string; label?: string; checkout?: string; reader?: "new" | "old" | "before-account"; tui?: boolean; joins?: boolean } = {}): string {
    const state = opts.state ?? join(this.scratch, ".config", "ovis");
    const updates = join(state, "updates", sha256Bytes(`${opts.checkout ?? root}:${opts.port ?? 7317}`).slice(0, 16));
    const rel = join(updates, "release-1");
    mkdirSync(join(rel, "scripts"), { recursive: true });
    writeFileSync(join(rel, "scripts", "plugin.ts"), `process.env.RELEASE = ${JSON.stringify(opts.label ?? "updated")};\n${pluginScript(knows, opts.tui)}`);
    if (knows !== "neither") writeFileSync(join(rel, "scripts", "plugin-link.ts"), readerScript(opts.reader ?? "new"));
    if (opts.joins ?? knows !== "neither") writeFileSync(join(rel, "scripts", "plugin-join.ts"), "export async function join() {}\n");
    const rev = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], { env: this.environment(), stdout: "pipe" }).stdout.toString().trim();
    writeFileSync(join(updates, "current.json"), JSON.stringify({ source_revision: rev, directory: rel }));
    return rel;
  }
  updated(name: string, knows: "add" | "link" | "neither"): string { return this.release(this.checkout(name), knows); }
  settings(name: "env" | ".env", text: string, id = "devswha.ovis"): this {
    mkdirSync(join(this.scratch, "herdr-config", id), { recursive: true });
    writeFileSync(join(this.scratch, "herdr-config", id, name), text);
    return this;
  }
  flag(name: "add-fails" | "add-waits" | "add-reads" | "running" | "herdr-starts"): this { writeFileSync(join(this.scratch, name), ""); return this; }
  joinExits(code: number): this { writeFileSync(join(this.scratch, "join-exit"), String(code)); return this; }
  private readLog<T>(name: string): T[] { const f = join(this.scratch, name); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as T) : []; }
  joinCalls() { return this.readLog<{ rest: string[]; terminal: boolean; invite: string | null; typed?: string | null; release?: string }>("join.calls"); }
  addCalls() { return this.readLog<{ command: string; rest: string[]; terminal: boolean; typed?: string | null; release?: string }>("add.calls"); }
  leaked(): string[] {
    const log = join(this.scratch, "leaked");
    return [...existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [], ...existsSync(join(this.scratch, "herdr-has-invite")) ? ["herdr server"] : []];
  }
  environment(extra: Record<string, string> = {}): Record<string, string> {
    return { PATH: this.bin, HOME: this.scratch, SCRATCH: this.scratch, SHELL: "/bin/sh", TERM: "xterm", OVIS_FROM_SOURCE: "1", ...extra };
  }
  sh(call: string, extra?: Record<string, string>) { return runSh(`${SLICE}\n${call}`, { cwd: this.scratch, env: this.environment(extra) }); }
  written(): this { const r = this.sh("write_launcher"); if (r.code !== 0 || !existsSync(this.launcher)) throw new Error(`write_launcher wrote no launcher: ${r.out}`); return this; }
  ovis(args: string[], extra?: Record<string, string>, cwd = this.scratch) {
    const r = Bun.spawnSync([this.launcher, ...args], { cwd, env: this.environment(extra), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() };
  }
  ovisJson(args: string[], extra?: Record<string, string>, cwd = this.scratch) { return JSON.parse(this.ovis(args, extra, cwd).out); }
  unattended(args: string[] = [], extra?: Record<string, string>) {
    return runInstallUnattended({ cwd: this.scratch, env: this.environment(extra), args, timeoutMs: RUN_ENDS_WITHIN_MS });
  }
  atTerminal(args: string, extra?: Record<string, string>, typed?: { after: string; text: string; once?: boolean }, background = false) {
    return runInstallAtTerminal({
      cwd: this.scratch, env: this.environment(extra), args, background, timeoutMs: RUN_ENDS_WITHIN_MS,
      typed: typed ? { after: typed.after, text: typed.text, repeat: !typed.once } : undefined,
    });
  }
}

describe.skipIf(platform() === "win32")("the ovis launcher install.sh writes", () => {
  it("writes a portable, valid executable launcher, finds plugins/legacy-id/herdr-core, and resolves PATH/Bun/herdr", () => {
    const pc = new Pc().written();
    const text = readFileSync(pc.launcher, "utf8");
    expect([text.split("\n").slice(0, 2), statSync(pc.launcher).mode & 0o777, readdirSync(join(pc.scratch, ".local", "bin")), Bun.spawnSync(["/bin/sh", "-n", pc.launcher]).exitCode]).toEqual([["#!/bin/sh", MARK], 0o755, ["ovis"], 0]);
    expect([text.includes(pc.scratch), readFileSync(new Pc().written().launcher, "utf8")]).toEqual([false, text]);

    const first = pc.ovis(["pair", "--approve"]);
    expect(first.code, first.out).toBe(0);
    expect(JSON.parse(first.out)).toMatchObject({ root: join(pc.scratch, "plugin", "scripts"), command: "pair", rest: ["--approve"] });
    const moved = pc.plugin("plugin-moved");
    expect(pc.ovisJson([])).toMatchObject({ root: join(moved, "scripts"), command: "status", rest: [] });
    const legacyRoot = pc.plugin("legacy-plugin", "add", "devswha.herdr-web-ui");
    expect(pc.ovisJson(["status"])).toMatchObject({ root: join(legacyRoot, "scripts") });

    // herdr-core checkout + legacy config dirs + env overrides + precedence of herdr plugin over herdr-core
    const without = new Pc({ herdr: false }).written(), alone = without.core();
    expect(without.ovisJson(["status"])).toMatchObject({ root: join(alone, "scripts") });
    const corePc = new Pc().noPlugin().written(), app = corePc.core();
    expect(corePc.ovisJson(["status"])).toMatchObject({ root: join(app, "scripts"), config: join(corePc.scratch, ".config", "ovis"), state: join(corePc.scratch, ".local", "state", "ovis") });
    mkdirSync(join(corePc.scratch, ".config", "herdr-web-ui"), { recursive: true });
    mkdirSync(join(corePc.scratch, ".local", "state", "herdr-web-ui"), { recursive: true });
    expect(corePc.ovisJson(["status"])).toMatchObject({ config: join(corePc.scratch, ".config", "herdr-web-ui"), state: join(corePc.scratch, ".local", "state", "herdr-web-ui") });
    expect(corePc.ovisJson(["status"], { HERDR_PLUGIN_CONFIG_DIR: "/given/config", HERDR_PLUGIN_STATE_DIR: "/given/state" })).toMatchObject({ config: "/given/config", state: "/given/state" });

    const both = new Pc().written();
    both.core();
    expect(both.ovisJson(["status"])).toMatchObject({ root: join(both.scratch, "plugin", "scripts"), config: null, state: null });
    both.flag("running");
    expect(both.ovis(["add"]).code).toBe(0);
    expect(both.addCalls()).toEqual([{ command: "add", rest: [], terminal: false }]);
    both.noPlugin();
    expect(both.ovisJson(["pair"])).toMatchObject({ root: join(both.app, "scripts") });

    // finds herdr and bun in ~/.local/bin and ~/.bun/bin on minimal PATH
    const minPc = new Pc().written(), tools = join(minPc.scratch, "tools");
    linkTools(tools, ["sh", "cat", "grep"]);
    symlinkSync(join(minPc.bin, "herdr"), join(minPc.scratch, ".local", "bin", "herdr"));
    mkdirSync(join(minPc.scratch, ".bun", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(minPc.scratch, ".bun", "bin", "bun"));
    expect(minPc.ovisJson(["status"], { PATH: tools })).toMatchObject({ command: "status" });

    // uninstalled error
    for (const empty of [new Pc({ herdr: false }).written(), new Pc().written()]) {
      empty.noPlugin();
      const ran = empty.ovis(["add"]);
      expect([ran.code, ran.out.trim().split("\n"), empty.addCalls()]).toEqual([1, ["ovis: Ovis is not installed on this PC. Install it with: curl -fsSL https://ovis.sh/install.sh | sh"], []]);
    }
  });

  it("handles launcher ownership, conflicts on PATH, atomic ovis.new writes, unwritable dirs, and Uninstall", () => {
    const real = readFileSync(join(REPO_ROOT, "scripts", "plugin.ts"), "utf8");
    for (const w of ["COMMAND_ALIASES", '"link"', '"phone"', '"tui"']) expect(real).toContain(w);
    for (const [name, pat] of [["find_add_name", "grep -qs 'COMMAND_ALIASES' "], ["find_add_name", `grep -qs '"link"' `], ["launcher_text", "grep -qs COMMAND_ALIASES "], ["launcher_text", `grep -qs '"link"' `], ["launcher_text", `grep -qs '"tui"' `]] as const) expect(installerFn(name)).toContain(pat);

    // unwritable dir or file blocking .local
    const readOnly = new Pc();
    mkdirSync(join(readOnly.scratch, ".local", "bin"), { recursive: true });
    chmodSync(join(readOnly.scratch, ".local", "bin"), 0o555);
    const noFolder = new Pc();
    writeFileSync(join(noFolder.scratch, ".local"), "");
    for (const p of [readOnly, noFolder]) {
      const r = p.sh('root=/plugin/root; original_path=$PATH; write_launcher; echo "ours=$launcher_ours"; echo "command=$(ovis_command)"');
      expect([r.code, r.out.includes(`Ovis: could not write ${p.launcher}, so no ovis command was installed`), r.out.includes("ours=0"), r.out.includes("command=bun /plugin/root/scripts/plugin.ts"), existsSync(p.launcher)]).toEqual([0, true, true, true, false]);
    }
    chmodSync(join(readOnly.scratch, ".local", "bin"), 0o755);

    // overwrites own launcher
    const ownOver = new Pc().written();
    writeFileSync(ownOver.launcher, `#!/bin/sh\n${MARK}\necho "an older launcher"\n`, { mode: 0o700 });
    expect(ownOver.sh('write_launcher; echo "ours=$launcher_ours"').out).toContain("ours=1");
    expect([readFileSync(ownOver.launcher, "utf8").includes("an older launcher"), statSync(ownOver.launcher).mode & 0o777]).toEqual([false, 0o755]);

    // refuses foreign file, symlink (even marked), and directory
    const ownText = '#!/bin/sh\necho "someone\'s own ovis"\n';
    const file = new Pc();
    mkdirSync(join(file.scratch, ".local", "bin"), { recursive: true });
    writeFileSync(file.launcher, ownText, { mode: 0o755 });
    const linked = new Pc();
    mkdirSync(join(linked.scratch, ".local", "bin"), { recursive: true });
    writeFileSync(join(linked.scratch, "elsewhere"), `#!/bin/sh\n${MARK}\n`, { mode: 0o755 });
    symlinkSync(join(linked.scratch, "elsewhere"), linked.launcher);
    const folder = new Pc();
    mkdirSync(folder.launcher, { recursive: true });
    for (const p of [file, linked, folder]) {
      const r = p.sh('root=/plugin/root; original_path=$PATH; write_launcher; echo "ours=$launcher_ours"; echo "command=$(ovis_command)"');
      expect([r.code, r.out.includes(`Ovis: ${p.launcher} is there already and is not this installer's, so it is left as it is and no ovis command was installed`), r.out.includes("ours=0"), r.out.includes("command=bun /plugin/root/scripts/plugin.ts")]).toEqual([0, true, true, true]);
    }
    expect([readFileSync(file.launcher, "utf8"), lstatSync(linked.launcher).isSymbolicLink(), readFileSync(join(linked.scratch, "elsewhere"), "utf8"), lstatSync(folder.launcher).isDirectory()]).toEqual([ownText, true, `#!/bin/sh\n${MARK}\n`, true]);

    // ovis_command naming & PATH shadowing
    const namedPc = new Pc().written();
    const named = (path: string) => namedPc.sh(`launcher_ours=1; root=/plugin/root; original_path='${path}'; ovis_command`).out;
    expect(named(`${namedPc.bin}:${join(namedPc.scratch, ".local", "bin")}`)).toBe("ovis");
    expect(named(namedPc.bin)).toBe(namedPc.launcher);
    writeSh(join(namedPc.bin, "ovis"), "");
    expect(named(`${namedPc.bin}:${join(namedPc.scratch, ".local", "bin")}`)).toBe(namedPc.launcher);

    const other = (p: Pc) => { const d = join(p.scratch, "elsewhere"); writeSh(join(d, "ovis"), 'echo "another program"'); return join(d, "ovis"); };
    const write = (p: Pc, path: string) => p.sh(`root=/plugin/root; original_path='${path}'; write_launcher; echo "ours=$launcher_ours"; echo "command=$(ovis_command)"`).out;
    const local = (p: Pc) => join(p.scratch, ".local", "bin");
    const hidden = new Pc(), theirs = other(hidden);
    const refused = write(hidden, `${hidden.bin}:${local(hidden)}:${join(hidden.scratch, "elsewhere")}`);
    expect([refused.includes(`Ovis: ${theirs} is another ovis on your PATH, and ${local(hidden)} comes before it there: an ovis command of this installer's would take its name, so none was installed`), refused.includes("ours=0"), refused.includes("command=bun /plugin/root/scripts/plugin.ts"), existsSync(hidden.launcher)]).toEqual([true, true, true, false]);
    for (const path of [(p: Pc) => `${p.bin}:${join(p.scratch, "elsewhere")}:${local(p)}`, (p: Pc) => `${p.bin}:${join(p.scratch, "elsewhere")}`]) {
      const p = new Pc(), first = other(p), out = write(p, path(p));
      expect([out.includes(`Ovis: ovis on your PATH runs ${first}, another program: this installer's is ${p.launcher}, which takes the name once ${local(p)} comes before it on your PATH`), out.includes("ours=1"), out.includes(`command=${p.launcher}`)]).toEqual([true, true, true]);
    }
    const kept = new Pc().written(), later = other(kept), again = write(kept, `${kept.bin}:${local(kept)}:${join(kept.scratch, "elsewhere")}`);
    expect([again.includes(`Ovis: ${later} is another ovis on your PATH: ${kept.launcher}, this installer's, comes before it there`), again.includes("ours=1"), again.includes("command=ovis")]).toEqual([true, true, true]);
    const alone = new Pc();
    expect(write(alone, `${alone.bin}:${local(alone)}`).trim().split("\n")).toEqual(["ours=1", "command=ovis"]);

    // does not clobber ovis.new (symlink or plain file) and cleans up on launcher_text failure
    const lnkNew = new Pc();
    mkdirSync(join(lnkNew.scratch, ".local", "bin"), { recursive: true });
    writeFileSync(join(lnkNew.scratch, "notes.txt"), "the user's notes\n", { mode: 0o600 });
    symlinkSync(join(lnkNew.scratch, "notes.txt"), `${lnkNew.launcher}.new`);
    const plainNew = new Pc();
    mkdirSync(join(plainNew.scratch, ".local", "bin"), { recursive: true });
    writeFileSync(`${plainNew.launcher}.new`, "the user's own file\n", { mode: 0o400 });
    for (const p of [lnkNew, plainNew]) {
      const r = p.sh('write_launcher; echo "ours=$launcher_ours"');
      expect([r.code, r.out.includes("ours=1"), readdirSync(join(p.scratch, ".local", "bin")).sort()]).toEqual([0, true, ["ovis", "ovis.new"]]);
    }
    expect([readFileSync(join(lnkNew.scratch, "notes.txt"), "utf8"), statSync(join(lnkNew.scratch, "notes.txt")).mode & 0o777, lstatSync(`${lnkNew.launcher}.new`).isSymbolicLink(), readFileSync(`${plainNew.launcher}.new`, "utf8")]).toEqual(["the user's notes\n", 0o600, true, "the user's own file\n"]);
    const failing = new Pc();
    mkdirSync(join(failing.scratch, ".local", "bin"), { recursive: true });
    expect([failing.sh('launcher_text() { return 1; }; write_launcher; echo "ours=$launcher_ours"').out.includes("ours=0"), readdirSync(join(failing.scratch, ".local", "bin"))]).toEqual([true, []]);

    // guide Uninstall removes only installer's launcher
    const guide = readFileSync(join(REPO_ROOT, "docs", "guide.md"), "utf8");
    const line = guide.slice(guide.indexOf("### Uninstall"), guide.indexOf("## Supported agents")).split("\n").find((t) => t.includes("~/.local/bin/ovis")) ?? "";
    expect(line).toContain("rm -f ~/.local/bin/ovis");
    const pasted = (p: Pc) => Bun.spawnSync(["/bin/sh", "-c", line], { cwd: p.scratch, env: p.environment(), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    const ours = new Pc().written();
    expect([pasted(ours).stderr.toString(), existsSync(ours.launcher)]).toEqual(["", false]);
    pasted(file);
    expect(readFileSync(file.launcher, "utf8")).toBe(ownText);
    pasted(linked);
    expect(lstatSync(linked.launcher).isSymbolicLink()).toBe(true);
    expect(pasted(new Pc()).stderr.toString()).toBe("");
  });

  it("routes add/link/tui/commands across checkouts and updated releases, honors settings files, and gates old readers", async () => {
    // add vs link on checkout & updated releases
    const pc = new Pc().written().flag("running");
    expect([pc.ovis(["add", "--google"]).code, pc.ovis(["login"]).code]).toEqual([0, 0]);
    pc.plugin("old-plugin", "link");
    expect([pc.ovis(["add", "--google"]).code, pc.ovis(["login"]).code]).toEqual([0, 0]);
    expect(pc.addCalls().map((c) => [c.command, ...c.rest])).toEqual([["add", "--google"], ["login"], ["link", "--google"], ["link"]]);

    const upd = new Pc().written().flag("running");
    upd.updated("first-install", "add");
    for (const name of ["add", "login", "link"]) expect(upd.ovis([name, "--google"]).code).toBe(0);
    expect(upd.addCalls().map((c) => [c.release, c.command, ...c.rest])).toEqual([["updated", "add", "--google"], ["updated", "login", "--google"], ["updated", "link", "--google"]]);
    upd.updated("first-install-2", "link");
    expect(upd.ovis(["add"]).code).toBe(0);
    expect(upd.addCalls().at(-1)).toMatchObject({ release: "updated", command: "link" });

    // every command except start/stop runs from updated release; project .env is ignored
    const cmdPc = new Pc().written(), root = cmdPc.checkout("first-install", "add"), release = cmdPc.release(root, "add");
    for (const args of [[], ["status"], ["--help"], ["pair", "--approve"]]) expect(cmdPc.ovisJson(args)).toMatchObject({ root: join(release, "scripts"), command: args[0] ?? "status", rest: args.slice(1) });
    for (const name of ["start", "stop"]) expect(cmdPc.ovisJson([name])).toMatchObject({ root: join(root, "scripts"), command: name });
    const project = join(cmdPc.scratch, "project");
    mkdirSync(project);
    writeFileSync(join(project, ".env"), "PORT=3000\n");
    expect(cmdPc.ovisJson(["status"], {}, project)).toMatchObject({ root: join(release, "scripts") });
    expect(cmdPc.sh(`cd '${project}' && running_code '${root}'`).out.trim()).toBe(realpathSync(release));
    const plain = new Pc().written(), alone = plain.checkout("first-install", "add");
    expect(plain.ovisJson(["status"])).toMatchObject({ root: join(alone, "scripts"), command: "status" });

    // tui routing & fallback message
    const tuiPc = new Pc().written(), tuiRel = tuiPc.release(tuiPc.checkout("first-install"), "add", { tui: true });
    expect(tuiPc.ovisJson(["tui", "--session", "s"])).toMatchObject({ root: join(tuiRel, "scripts"), command: "tui", rest: ["--session", "s"] });
    const tuiCur = new Pc().written(), curRoot = tuiCur.checkout("current");
    writeFileSync(join(curRoot, "scripts", "plugin.ts"), pluginScript("add", true));
    expect(tuiCur.ovisJson(["tui"])).toMatchObject({ root: join(curRoot, "scripts"), command: "tui" });
    const noTui = new Pc().written();
    noTui.updated("first-install", "add");
    expect([noTui.ovis(["tui"]).code, noTui.ovis(["tui"]).out.trim().split("\n")]).toEqual([1, ["ovis: this Ovis is from before ovis tui. Update it in Settings → Updates, then run this again"]]);

    // neither add nor link
    const never = new Pc().written().flag("running");
    never.plugin("plugin", "neither");
    const stale = new Pc().written().flag("running");
    stale.updated("first-install", "neither");
    for (const p of [never, stale]) {
      for (const name of ["add", "login", "link"]) expect([p.ovis([name]).code, p.ovis([name]).out.trim().split("\n")]).toEqual([1, ["ovis: this Ovis is from before it could add a PC to an account. Update it in Settings → Updates, then run this again"]]);
      expect(p.addCalls()).toEqual([]);
    }

    // installer's closing add command works for both launcher_ours=1 and 0, and checkout vs release
    const lines = (p: Pc, ours: 0 | 1, r: string, c: string) => p.sh(`add=0; terminal=0; launcher_ours=${ours}; original_path=$PATH; root='${r}'; code='${c}'; add_pc; closing_lines`).out;
    const printed = (out: string) => new RegExp(`${ADD_LINE}(.*)$`, "m").exec(out)?.[1] ?? "";
    const runCmd = (p: Pc, cmd: string) => Bun.spawnSync(["/bin/sh", "-c", cmd], { cwd: p.scratch, env: p.environment(), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 }).exitCode;
    const updCmd = new Pc().written().flag("running"), updRel = updCmd.updated("first-install", "link"), firstDir = join(updCmd.scratch, "first-install");
    expect([printed(lines(updCmd, 1, firstDir, updRel)), runCmd(updCmd, printed(lines(updCmd, 1, firstDir, updRel)))]).toEqual([`${updCmd.launcher} add`, 0]);
    expect([printed(lines(updCmd, 0, firstDir, updRel)), runCmd(updCmd, printed(lines(updCmd, 0, firstDir, updRel)))]).toEqual([`bun ${updRel}/scripts/plugin.ts link`, 0]);
    expect(updCmd.addCalls().map((c) => c.command)).toEqual(["link", "link"]);
    const oldOnly = new Pc().written().flag("running"), oldDir = oldOnly.plugin("plugin", "neither");
    for (const ours of [0, 1] as const) {
      const out = lines(oldOnly, ours, oldDir, oldDir);
      expect([out.includes(`Ovis: ${UPDATE_LINE}\n`), out.includes(ADD_LINE)]).toEqual([true, false]);
    }
    for (const [knows, wantSub] of [["add", "add"], ["link", "link"], ["neither", "release"]] as const) {
      const p = new Pc().flag("running"), r = p.checkout("plugin", knows), rel = p.release(r, "add");
      expect(printed(lines(p, 0, r, rel))).toBe(wantSub === "release" ? `bun ${rel}/scripts/plugin.ts add` : `bun ${r}/scripts/plugin.ts ${wantSub}`);
    }

    // reader and --account gating on running release vs checkout
    const reads = (p: Pc, r: string, c: string) => p.sh(`root='${r}'; code='${c}'; if add_reads_answers; then echo new; else echo old; fi`).out.trim();
    const rUpd = new Pc().flag("running"), rFirst = rUpd.checkout("plugin", "link");
    writeFileSync(join(rFirst, "scripts", "plugin-link.ts"), readerScript("old"));
    expect(reads(rUpd, rFirst, rUpd.release(rFirst, "add"))).toBe("new");
    const rStale = new Pc().flag("running"), rRoot = rStale.checkout("plugin", "link"), rRel = rStale.release(rRoot, "link", { reader: "old" });
    expect(reads(rStale, rRoot, rRel)).toBe("old");
    const rSaid = rStale.sh(`add=1; terminal=0; launcher_ours=0; original_path=$PATH; root='${rRoot}'; code='${rRel}'; add_pc; echo "result=$add_result old=$add_old"; closing_lines`).out;
    expect([rSaid.includes("result=none old=1"), rSaid.includes(`${OLD_READER_LINE}bun ${rRoot}/scripts/plugin.ts link`), rStale.addCalls()]).toEqual([true, true, []]);
    expect([readerScript("old").includes("answerOf"), readFileSync(join(REPO_ROOT, "scripts", "plugin-link.ts"), "utf8").includes("\nexport function answerOf(")]).toEqual([true, true]);

    const takes = (p: Pc, r: string, c: string) => p.sh(`binary=0; root='${r}'; code='${c}'; find_add_name; if add_takes_account; then echo takes; else echo not; fi`).out.trim();
    const aUpd = new Pc().flag("running"), aFirst = aUpd.checkout("plugin", "link");
    writeFileSync(join(aFirst, "scripts", "plugin-link.ts"), readerScript("before-account"));
    expect(takes(aUpd, aFirst, aUpd.release(aFirst, "add"))).toBe("takes");
    const aStale = new Pc().flag("running"), aRoot = aStale.checkout("plugin", "link"), aRel = aStale.release(aRoot, "link", { reader: "before-account" });
    expect(takes(aStale, aRoot, aRel)).toBe("not");
    const aSaid = aStale.sh(`add=1; account=${ACCOUNT}; terminal=0; launcher_ours=0; original_path=$PATH; root='${aRoot}'; code='${aRel}'; add_pc; echo "result=$add_result old=$add_old"; closing_lines`).out;
    expect([aSaid.includes("result=none old=1"), aSaid.includes(NO_ACCOUNT_CHECK_LINE), aStale.addCalls()]).toEqual([true, true, []]);

    // home directory with space and apostrophe
    const spaced = new Pc({ home: "john o'smith " }).written().flag("running"), sRoot = join(spaced.scratch, "plugin");
    const esc = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;
    const sPrinted = (ours: 0 | 1) => printed(spaced.sh(`add=0; terminal=0; launcher_ours=${ours}; original_path=$PATH; root=${esc(sRoot)}; code=$root; add_pc; closing_lines`).out);
    expect([spaced.scratch.includes(" "), sPrinted(1), sPrinted(0)]).toEqual([true, `${esc(spaced.launcher)} add`, `bun ${esc(`${sRoot}/scripts/plugin.ts`)} add`]);
    for (const ours of [1, 0] as const) expect(runCmd(spaced, sPrinted(ours))).toBe(0);
    expect([spaced.addCalls().length, spaced.sh("quoted /home/someone/.local/bin/ovis").out]).toEqual([2, "/home/someone/.local/bin/ovis"]);
    const whole = new Pc({ home: "john smith " }).flag("running"), wRes = await whole.unattended();
    expect([wRes.exitCode, wRes.out.includes(`Ovis: ${ADD_LINE}'${whole.launcher}' add\n`), runCmd(whole, `'${whole.launcher}' add`), whole.addCalls().length]).toEqual([0, true, 0, 1]);
  });

  it("picks the release matching checkout, port, plugin-port, and settings files (env/.env/legacy/XDG/inert)", () => {
    const other = new Pc().written().flag("running"), first = other.checkout("first-install");
    other.release(first, "add", { port: 17317, label: "stale" });
    const refused = other.ovis(["add"]);
    expect([refused.code, refused.out.trim(), other.addCalls(), other.sh(`running_code '${first}'`).out.trim()]).toEqual([1, "ovis: this Ovis is from before it could add a PC to an account. Update it in Settings → Updates, then run this again", [], first]);

    const multi = new Pc().written().flag("running"), mRoot = multi.checkout("first-install"), state = join(multi.scratch, ".config", "ovis");
    for (const port of [17317, 27317, 37317, 47317, 8080, 8081, 8082]) multi.release(mRoot, "add", { port, label: `port-${port}` });
    for (const clone of ["a-clone", "b-clone"]) multi.release(mRoot, "add", { checkout: join(multi.scratch, clone), label: "another-checkout" });
    const right = multi.release(mRoot, "add", { label: "running" });
    expect(readdirSync(join(state, "updates"))).toHaveLength(10);
    const ranPort = (extra?: Record<string, string>) => { expect(multi.ovis(["add", "--google"], extra).code).toBe(0); return multi.addCalls().at(-1)?.release; };
    const picked = (extra?: Record<string, string>) => multi.sh(`running_code '${mRoot}'`, extra).out.trim();
    expect([ranPort(), picked()]).toEqual(["running", realpathSync(right)]);
    for (const port of [7317, 27317, 8081, 9999]) {
      const active = activePluginScript(mRoot, port, state);
      expect(picked({ PORT: String(port) })).toBe(active === join(mRoot, "scripts", "plugin.ts") ? mRoot : dirname(dirname(active)));
    }
    expect(picked({ PORT: "9999" })).toBe(mRoot);
    writeFileSync(join(state, "plugin-port"), "17317\n");
    expect([ranPort(), picked().includes(sha256Bytes(`${mRoot}:17317`).slice(0, 16)), ranPort({ PORT: "27317" }), picked({ PORT: "27317" }).includes(sha256Bytes(`${mRoot}:27317`).slice(0, 16))]).toEqual(["port-17317", true, "port-27317", true]);
    writeFileSync(join(state, "plugin-port"), "not a port\n");
    expect(ranPort()).toBe("running");

    // settings file precedence & inert parsing
    const mk = () => { const p = new Pc().written().flag("running"); return { pc: p, root: p.checkout("first-install") }; };
    const check = (p: Pc, r: string, extra?: Record<string, string>) => {
      const run = p.ovis(["add"], extra), rel = run.code === 0 ? p.addCalls().at(-1)?.release : `exit ${run.code}: ${run.out.trim()}`;
      const code = p.sh(`running_code '${r}'`, extra).out.trim();
      expect(code === r ? "the checkout" : readFileSync(join(code, "scripts", "plugin.ts"), "utf8").split("\n")[0]).toBe(run.code === 0 ? `process.env.RELEASE = ${JSON.stringify(rel)};` : "the checkout");
      return rel;
    };
    const settingsCase = (setup: (p: Pc, r: string) => Record<string, string> | undefined, want: string) => {
      const { pc: p, root: r } = mk();
      expect(check(p, r, setup(p, r))).toBe(want);
      return { pc: p, root: r };
    };
    settingsCase((p, r) => { p.release(r, "add", { state: join(p.scratch, "state elsewhere"), label: "in OVIS_STATE_DIR" }); p.settings("env", `# comments\n\nnot a setting\n=nothing\n  OVIS_STATE_DIR = "${join(p.scratch, "state elsewhere")}"  \nOVIS_TOKEN=secret\n`); return undefined; }, "in OVIS_STATE_DIR");
    settingsCase((p, r) => { p.release(r, "add", { state: join(p.scratch, "old-name"), label: "in HERDR_WEB_STATE_DIR" }); p.release(r, "add", { state: join(p.scratch, "shell"), label: "in the shell's" }); p.settings("env", `HERDR_WEB_STATE_DIR='${join(p.scratch, "old-name")}'\n`); return { OVIS_STATE_DIR: join(p.scratch, "shell") }; }, "in HERDR_WEB_STATE_DIR");
    const port = settingsCase((p, r) => { p.release(r, "add", { label: "port 7317" }); p.release(r, "add", { port: 8123, label: "port 8123" }); p.settings(".env", "PORT=8123\n"); return undefined; }, "port 8123");
    expect(check(port.pc, port.root, { PORT: "7317" })).toBe("port 8123");
    settingsCase((p, r) => { p.release(r, "add", { label: "under ~/.config" }); p.release(r, "add", { state: join(p.scratch, "xdg", "ovis"), label: "under XDG_CONFIG_HOME" }); p.settings(".env", `XDG_CONFIG_HOME=${join(p.scratch, "xdg")}\n`); return undefined; }, "under XDG_CONFIG_HOME");
    settingsCase((p, r) => { p.release(r, "add", { state: join(p.scratch, "old-id"), label: "old id" }); p.settings("env", `OVIS_STATE_DIR=${join(p.scratch, "old-id")}\n`, "devswha.herdr-web-ui"); return undefined; }, "old id");
    const order = mk(), shellEnv = { OVIS_STATE_DIR: join(order.pc.scratch, "shell") };
    for (const n of ["shell", "env", "dotenv"]) order.pc.release(order.root, "add", { state: join(order.pc.scratch, n), label: n });
    expect(check(order.pc, order.root, shellEnv)).toBe("shell");
    for (const [file, label] of [["env", "env"], [".env", "dotenv"]] as const) { order.pc.settings(file, `OVIS_STATE_DIR=${join(order.pc.scratch, label)}\n`); expect(check(order.pc, order.root, shellEnv)).toBe(label); }
    const named = settingsCase((p, r) => { p.release(r, "add", { state: join(p.scratch, ".config", "herdr-web-ui"), label: "old name" }); return undefined; }, "old name");
    named.pc.release(named.root, "add", { label: "new name" });
    expect(check(named.pc, named.root)).toBe("old name");
    rmSync(join(named.pc.scratch, ".config", "herdr-web-ui", "updates"), { recursive: true });
    mkdirSync(join(named.pc.scratch, ".config", "herdr-web-ui", "bridges"));
    expect(check(named.pc, named.root)).toBe("new name");
    const inert = settingsCase((p, r) => { p.release(r, "add", { label: "default" }); p.settings("env", `OVIS_TOKEN=$(touch "${join(p.scratch, "ran")}")\ntouch "${join(p.scratch, "ran")}"\nX=\`touch "${join(p.scratch, "ran")}"\`\n`); return undefined; }, "default");
    expect(existsSync(join(inert.pc.scratch, "ran"))).toBe(false);
  });
});

describe.skipIf(platform() === "win32")("install.sh --add", () => {
  it.concurrent("rejects unknown options and missing --account values before installing anything", async () => {
    for (const [args, extra, msg] of [
      [["--ad"], {}, `Ovis: does not know the option '--ad'. ${USAGE}`],
      [["--add", "extra"], {}, `Ovis: does not know the option 'extra'. ${USAGE}`],
      [["add"], {}, `Ovis: does not know the option 'add'. ${USAGE}`],
      [["--account"], {}, `Ovis: --account takes your Ovis account's id (ovis status on a PC already in it shows it). ${USAGE}`],
      [["--account="], {}, `Ovis: --account takes your Ovis account's id (ovis status on a PC already in it shows it). ${USAGE}`],
      [["--add", "--account", "--add"], {}, `Ovis: --account takes your Ovis account's id (ovis status on a PC already in it shows it). ${USAGE}`],
      [[], { OVIS_ADD_ACCOUNT: "--add" }, `Ovis: OVIS_ADD_ACCOUNT takes your Ovis account's id (ovis status on a PC already in it shows it). ${USAGE}`],
    ] as const) {
      const pc = new Pc(), { out, exitCode } = await pc.unattended([...args], extra);
      expect([exitCode, out.trim(), existsSync(pc.launcher)]).toEqual([1, msg, false]);
    }
  });

  it.concurrent("handles unattended default, --add/OVIS_ADD, --no-service, and --account flows", async () => {
    const pc = new Pc(), { out, exitCode } = await pc.unattended();
    expect([exitCode, out.includes("the phone step"), out.includes(`Ovis: ${ADD_LINE}${pc.launcher} add\n`), out.includes(HINT_LINE), out.includes(`Ovis: ${TOKEN_LINE} (https://github.com/devswha/ovis/blob/main/docs/relay.md#a-pc-with-no-screen)`), pc.addCalls()]).toEqual([0, true, true, false, true, []]);
    expect(pc.ovisJson(["status"])).toMatchObject({ root: join(pc.scratch, "plugin", "scripts"), command: "status" });
    expect((await pc.unattended([], { PATH: `${pc.bin}:${join(pc.scratch, ".local", "bin")}` })).out).toContain(`Ovis: ${ADD_LINE}ovis add\n`);

    for (const [args, extra] of [[["--add"], {}], [[], { OVIS_ADD: "1" }]] as const) {
      const p = new Pc().flag("running"), r = await p.unattended([...args], extra);
      expect([r.exitCode, r.out.includes(`Ovis: ${HINT_LINE}${p.launcher} add\n`), r.out.includes(ADD_LINE), r.out.includes(TOKEN_LINE), p.addCalls()]).toEqual([0, true, false, true, []]);
    }

    for (const [args, extra] of [[["--no-service"], {}], [[], { OVIS_NO_SERVICE: "1" }]] as const) {
      const p = new Pc().flag("herdr-starts"), r = await p.unattended([...args], extra);
      expect([r.exitCode, r.out.includes(", in herdr, which was started for now, with no service (--no-service): after a restart herdr starts when you open it\n")]).toEqual([0, true]);
    }

    for (const [args, extra] of [[["--add", "--account", ACCOUNT], {}], [[`--account=${ACCOUNT}`], {}], [[], { OVIS_ADD_ACCOUNT: ACCOUNT }]] as const) {
      const p = new Pc().flag("running"), r = await p.unattended([...args], extra);
      expect([r.exitCode, p.addCalls(), r.out.includes(HINT_LINE), r.out.split(TOKEN_LINE).length, r.out.indexOf(TOKEN_LINE) < r.out.indexOf("the add step")]).toEqual([0, [{ command: "add", rest: ["--account", ACCOUNT], terminal: false }], false, 2, true]);
    }

    const failing = new Pc().flag("running").flag("add-fails"), rFail = await failing.unattended(["--add", "--account", ACCOUNT]);
    expect([rFail.exitCode, rFail.out.includes(`Ovis: ${NOT_ADDED_LINE}${failing.launcher} add --account ${ACCOUNT}\n`)]).toEqual([1, true]);

    const fresh = new Pc().flag("herdr-starts"), rFresh = await fresh.unattended(["--add", "--account", ACCOUNT]);
    expect([rFresh.exitCode, fresh.addCalls(), rFresh.out.includes(STARTED_LINE)]).toEqual([0, [{ command: "add", rest: ["--account", ACCOUNT], terminal: false }], true]);

    const oldAcct = new Pc().flag("running");
    oldAcct.plugin("plugin", "add", "devswha.ovis", "before-account");
    const rOld = await oldAcct.unattended(["--add", "--account", ACCOUNT]);
    expect([rOld.exitCode, oldAcct.addCalls(), rOld.out.includes(`Ovis: ${NO_ACCOUNT_CHECK_LINE}${oldAcct.launcher} add --account ${ACCOUNT}\n`)]).toEqual([1, [], true]);

    const down = new Pc(), rDown = await down.unattended(["--add", "--account", ACCOUNT]);
    expect([rDown.exitCode, down.addCalls(), rDown.out.includes(`Ovis: ${WAITS_LINE}${down.launcher} add --account ${ACCOUNT}\n`)]).toEqual([1, [], true]);
  });

  it("does not run at a screen with no controlling /dev/tty", () => {
    const pc = new Pc().flag("running");
    symlinkSync(Bun.which("perl")!, join(pc.bin, "perl"));
    const call = `add=1; terminal=1; launcher_ours=1; original_path=$PATH; root='${join(pc.scratch, "plugin")}'; code=$root; add_pc; echo "result=$add_result"; closing_lines`;
    const run = Bun.spawnSync(["perl", "-MPOSIX", "-e", "if (fork) { wait; exit($? >> 8) } POSIX::setsid(); exec @ARGV or exit 127", "/bin/sh", "-c", `set -eu\n${SLICE}\n${call}`],
      { cwd: pc.scratch, env: pc.environment(), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    const out = run.stdout.toString() + run.stderr.toString();
    expect([run.exitCode, out.includes("result=none"), out.includes(HINT_LINE), pc.addCalls()]).toEqual([0, true, true, []]);
  });

  describe.skipIf(platform() !== "linux" || Bun.which("script") === null)("at a terminal", () => {
    it.concurrent("runs --add / OVIS_ADD=1 / link / herdr-starts on the terminal, and skips without --add or under OVIS_NO_OPEN=1", async () => {
      const pc = new Pc().flag("running"), r = await pc.atTerminal("--add");
      expect([r.exitCode, pc.addCalls(), r.out.indexOf("the phone step") < r.out.indexOf("the add step"), r.out.includes("to add this PC to your Ovis account"), r.out.split(TOKEN_LINE).length, r.out.indexOf(TOKEN_LINE) > r.out.indexOf("the phone step"), r.out.indexOf(TOKEN_LINE) < r.out.indexOf("the add step")])
        .toEqual([0, [{ command: "add", rest: [], terminal: true }], true, false, 2, true, true]);

      const envAdd = new Pc().flag("running"), rEnv = await envAdd.atTerminal("", { OVIS_ADD: "1" });
      expect([rEnv.exitCode, envAdd.addCalls()]).toEqual([0, [{ command: "add", rest: [], terminal: true }]]);

      const noAdd = new Pc().flag("running"), rNo = await noAdd.atTerminal("");
      expect([rNo.exitCode, noAdd.addCalls(), rNo.out.includes(ADD_LINE)]).toEqual([0, [], true]);

      const noOpen = new Pc().flag("running"), rNoOpen = await noOpen.atTerminal("--add", { OVIS_NO_OPEN: "1" });
      expect([rNoOpen.exitCode, noOpen.addCalls(), rNoOpen.out.includes(HINT_LINE)]).toEqual([0, [], true]);

      const lnk = new Pc().flag("running");
      lnk.plugin("plugin", "link");
      const rLnk = await lnk.atTerminal("--add");
      expect([rLnk.exitCode, lnk.addCalls()]).toEqual([0, [{ command: "link", rest: [], terminal: true }]]);

      const fresh = new Pc().flag("herdr-starts"), rFresh = await fresh.atTerminal("--add");
      expect([rFresh.exitCode, fresh.addCalls(), rFresh.out.includes(STARTED_LINE), rFresh.out.includes(`see them: ${fresh.launcher} status, herdr status server. Stop Ovis: ${fresh.launcher} stop (it starts again with herdr). Stop herdr and every terminal in it: herdr server stop`), rFresh.out.includes(WAITS_LINE)])
        .toEqual([0, [{ command: "add", rest: [], terminal: true }], true, true, false]);
    });

    it.concurrent.each(["perl", "stty and dd"] as const)("discards what was typed before the add step starts (%s)", async (how) => {
      const pc = new Pc().flag("running").flag("add-reads");
      if (how === "perl") { symlinkSync(Bun.which("perl")!, join(pc.bin, "perl")); rmSync(join(pc.bin, "stty")); }
      const { out, exitCode } = await pc.atTerminal("--add", {}, { after: "Ovis", text: "y\n", once: true });
      expect([exitCode, out.indexOf("y\r\n") < out.indexOf(TOKEN_LINE), pc.addCalls()]).toEqual([0, true, [{ command: "add", rest: [], terminal: true, typed: null }]]);
    });

    it.concurrent("delivers post-start input, handles missing discarder, old reader, pre-link release, failed herdr, background, failed add, and Ctrl-C", async () => {
      const post = new Pc().flag("running").flag("add-reads"), rPost = await post.atTerminal("--add", {}, { after: "the add step", text: "y\n" });
      expect([rPost.exitCode, post.addCalls()]).toEqual([0, [{ command: "add", rest: [], terminal: true, typed: "y\n" }]]);

      const noDiscard = new Pc().flag("running").flag("add-reads");
      rmSync(join(noDiscard.bin, "stty"));
      const rNoD = await noDiscard.atTerminal("--add", {}, { after: "Ovis", text: "y\n", once: true });
      expect([rNoD.exitCode, noDiscard.addCalls(), rNoD.out.includes(`Ovis: ${HINT_LINE}${noDiscard.launcher} add`)]).toEqual([0, [], true]);

      const oldReader = new Pc().flag("running").flag("add-reads");
      oldReader.plugin("plugin", "link", "devswha.ovis", "old");
      const rOld = await oldReader.atTerminal("--add", {}, { after: "Ovis", text: "y\n" });
      expect([rOld.exitCode, oldReader.addCalls(), rOld.out.includes("the add step"), rOld.out.includes(`Ovis: ${OLD_READER_LINE}${oldReader.launcher} add`), rOld.out.includes(HINT_LINE)]).toEqual([0, [], false, true, false]);
      const newReader = new Pc().flag("running");
      newReader.plugin("plugin", "link", "devswha.ovis", "new");
      const rNew = await newReader.atTerminal("--add");
      expect([rNew.exitCode, newReader.addCalls(), rNew.out.includes(OLD_READER_LINE)]).toEqual([0, [{ command: "link", rest: [], terminal: true }], false]);

      const preLink = new Pc().flag("running");
      preLink.plugin("plugin", "neither");
      const rPre = await preLink.atTerminal("--add");
      expect([rPre.exitCode, preLink.addCalls(), rPre.out.includes(`Ovis: ${UPDATE_LINE}`), rPre.out.includes("to add this PC to your Ovis account"), rPre.out.includes(" add\r\n"), preLink.ovis(["add"]).code]).toEqual([0, [], true, false, false, 1]);

      const down = new Pc(), rDown = await down.atTerminal("--add");
      expect([rDown.exitCode, rDown.out.includes(`herdr did not start, so neither did the app; to see why: run ${join(down.bin, "herdr")} server`), rDown.out.includes("Ovis runs now"), rDown.out.includes("start it first"), rDown.out.includes("the add step"), down.addCalls(), rDown.out.includes(`Ovis: ${WAITS_LINE}${down.launcher} add`), rDown.out.split(TOKEN_LINE).length]).toEqual([0, true, false, false, false, [], true, 2]);
      down.flag("running");
      expect([down.ovis(["add"]).code, down.addCalls().length]).toEqual([0, 1]);

      if (Bun.which("bash") !== null) {
        const bg = new Pc().flag("running"), rBg = await bg.atTerminal("--add", {}, undefined, true);
        expect([rBg.exitCode, bg.addCalls(), rBg.out.includes(`Ovis: ${HINT_LINE}${bg.launcher} add`)]).toEqual([0, [], true]);
      }

      const fails = new Pc().flag("running").flag("add-fails"), rFails = await fails.atTerminal("--add");
      expect([rFails.exitCode, fails.addCalls().length, rFails.out.includes(ADD_LINE), rFails.out.split(TOKEN_LINE).length]).toEqual([0, 1, true, 2]);

      const ctrl = new Pc().flag("running").flag("add-waits"), rCtrl = await ctrl.atTerminal("--add", {}, { after: "waiting for an approval", text: CTRL_C });
      expect([rCtrl.exitCode, ctrl.addCalls().length, rCtrl.out.includes(ADD_LINE), rCtrl.out.includes(TOKEN_LINE)]).toEqual([0, 1, true, true]);
    });
  });
});

const JOIN_PAYLOAD = Buffer.from(JSON.stringify({ v: 1, service: "https://accounts.ovis.test", account: "TEST-ONLY-account", list: "", secret: "TEST-ONLY-secret" })).toString("base64url");
const JOIN_LINE = `ovis-join:1:${JOIN_PAYLOAD}`;
const JOINED_LINE = "this PC is in the Ovis account the invite is for. Check: ";
const NOT_AN_INVITE = "Ovis: that is not an Ovis invite: an invite is one line that starts with ovis-join:1:. Nothing was installed. ";
const UNCONFIRMED_LINE = "nobody here can confirm the account the invite is for, so this PC did not join it, and the invite was not used. Name that account: run this again with --account <id> (Settings → Manage account in Ovis shows it, or ovis status --json on a PC already in it), or run in a terminal on this PC: ";
const JOIN_WAITS_LINE = "the app is not running, so this PC did not join your Ovis account. Once it runs, run on this PC: ";
const NOBODY_TO_ANSWER = "Ovis: a join where nobody can answer needs the account the invite is for: add --account <id> (Settings → Manage account in Ovis shows it, or ovis status --json on a PC already in it; OVIS_ADD_ACCOUNT=<id> where arguments cannot be given). Nothing was installed. ";
const NO_JOIN_LINE = "this Ovis release has no ovis join (it came in 0.5.10), so this PC did not join your Ovis account. Update Ovis in Settings → Updates, then run on this PC: ";
const JOIN_FAILED: Record<number, string> = {
  3: "the invite did not work: it is mistyped, used or expired (an invite works once, for 15 minutes), or for another account service. Add this PC with --add --account <id> instead (the Ovis apps no longer make invites)",
  5: "the invite is for another Ovis account than --account names, so this PC did not join it, and the invite was not used",
  10: "the account service did not answer, so this PC did not join your Ovis account. Try again in a moment (the invite works for 15 minutes): ",
  14: "nobody pressed Add for this PC while its card showed, so it did not join your Ovis account. Add this PC with --add --account <id> instead (the Ovis apps no longer make invites)",
};

describe.skipIf(platform() === "win32")("install.sh --join", () => {
  const inviteFile = (pc: Pc, text = `${JOIN_LINE}\n`, name = "ovis-invite.txt"): string => {
    const path = join(pc.scratch, name);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };

  it.concurrent("refuses invalid invites, bad flags, conflicting options, and unattended joins without --account before installing", async () => {
    const cases: { args: (pc: Pc) => string[]; extra?: Record<string, string>; said: string }[] = [
      ...["not-an-invite", "ovis-join:1:", `ovis-join:1:${JOIN_PAYLOAD}==`, `ovis-join:2:${JOIN_PAYLOAD}`, `ovis-join:1:${"a".repeat(1100)}`, `ovis-join:1:${JOIN_PAYLOAD} ${JOIN_PAYLOAD}`].map((l) => ({ args: () => ["--join", l], said: `${NOT_AN_INVITE}${USAGE}` })),
      { args: () => [], extra: { OVIS_JOIN: `x${JOIN_LINE}` }, said: `${NOT_AN_INVITE}${USAGE}` },
      { args: (p) => ["--join-file", inviteFile(p, `${JOIN_LINE}\n${JOIN_LINE}\n`)], said: `${NOT_AN_INVITE}${USAGE}` },
      ...[["--join"], ["--join="], ["--join", "--add"]].map((args) => ({ args: () => args, said: `Ovis: --join takes the invite's line, which starts with ovis-join:1:. ${USAGE}` })),
      ...[["--join-file"], ["--join-file", "--account"]].map((args) => ({ args: () => args, said: `Ovis: --join-file takes the path of a file holding the invite's line. ${USAGE}` })),
      ...[(p: Pc) => join(p.scratch, "no-such-file"), (p: Pc) => p.scratch].map((path) => ({ args: (p: Pc) => ["--join-file", path(p)], said: `Ovis: --join-file names no file you can read (a file holding the invite's line). Nothing was installed. ${USAGE}` })),
      { args: (p) => ["--join", JOIN_LINE, "--join-file", inviteFile(p)], said: `Ovis: give the invite one way only: --join-file <path>, OVIS_JOIN, or --join <line>. ${USAGE}` },
      ...[{ args: () => ["--add", "--join", JOIN_LINE] }, { args: () => ["--join", JOIN_LINE, "--add"] }, { args: () => [], extra: { OVIS_ADD: "1", OVIS_JOIN: JOIN_LINE } }].map((c) => ({ ...c, said: `Ovis: a join adds this PC with an invite, and --add (OVIS_ADD=1) with a sign-in: give one of them. ${USAGE}` })),
      ...[{ args: () => [], extra: { OVIS_JOIN: JOIN_LINE } }, { args: () => [], extra: { OVIS_JOIN: JOIN_LINE, OVIS_NO_OPEN: "1" } }, { args: (p: Pc) => ["--join-file", inviteFile(p)] }, { args: () => ["--join", JOIN_LINE, "--no-service"] }].map((c) => ({ ...c, said: `${NOBODY_TO_ANSWER}${USAGE}` })),
    ];
    for (const { args, extra, said } of cases) {
      const pc = new Pc().flag("running").flag("herdr-starts");
      const { out, exitCode } = await pc.unattended(args(pc), extra);
      expect([exitCode, out.trim(), out.includes(JOIN_PAYLOAD.slice(0, 24)), existsSync(pc.launcher), pc.joinCalls()]).toEqual([1, said, false, false, []]);
    }
  });

  it.concurrent("joins unattended with --account via all invite forms, starts herdr cleanly, prints --help, and handles missing join/stopped app", async () => {
    const forms: { args: (pc: Pc) => string[]; extra?: Record<string, string> }[] = [
      { args: (p) => ["--join-file", inviteFile(p), "--account", ACCOUNT] },
      { args: (p) => { inviteFile(p, `\r\n  ${JOIN_LINE}\r\n\r\n`, "pasted.txt"); return ["--join-file=pasted.txt", `--account=${ACCOUNT}`]; } },
      { args: () => ["--join", JOIN_LINE, "--account", ACCOUNT] },
      { args: () => [`--join=${JOIN_LINE}`], extra: { OVIS_ADD_ACCOUNT: ACCOUNT } },
      { args: () => [], extra: { OVIS_JOIN: ` ${JOIN_LINE}\n`, OVIS_ADD_ACCOUNT: ACCOUNT } },
    ];
    for (const { args, extra } of forms) {
      const pc = new Pc().flag("running"), { out, exitCode } = await pc.unattended(args(pc), extra);
      expect([exitCode, pc.joinCalls(), pc.addCalls(), pc.leaked(), out.includes(`Ovis: ${JOINED_LINE}${pc.launcher} status --json\n`), out.includes(JOIN_PAYLOAD.slice(0, 24)), out.includes(ADD_LINE), out.split(TOKEN_LINE).length, out.indexOf(TOKEN_LINE) < out.indexOf("the join step")])
        .toEqual([0, [{ rest: ["--account", ACCOUNT], terminal: false, invite: JOIN_LINE }], [], [], true, false, false, 2, true]);
    }

    const fresh = new Pc().flag("herdr-starts"), rFresh = await fresh.unattended([], { OVIS_JOIN: JOIN_LINE, OVIS_ADD_ACCOUNT: ACCOUNT });
    expect([rFresh.exitCode, rFresh.out.includes(STARTED_LINE), fresh.joinCalls(), fresh.leaked()]).toEqual([0, true, [{ rest: ["--account", ACCOUNT], terminal: false, invite: JOIN_LINE }], []]);

    const old = new Pc().flag("running");
    old.plugin("plugin", "add", "devswha.ovis", "new", false);
    const file = inviteFile(old), rOld = await old.unattended(["--join-file", file, "--account", ACCOUNT]);
    expect([rOld.exitCode, old.joinCalls(), rOld.out.includes(`Ovis: ${NO_JOIN_LINE}${old.launcher} join --invite-file ${file} --account ${ACCOUNT}\n`)]).toEqual([1, [], true]);

    const down = new Pc(), rDown = await down.unattended(["--join", JOIN_LINE, "--account", ACCOUNT]);
    expect([rDown.exitCode, down.joinCalls(), rDown.out.includes(`Ovis: ${JOIN_WAITS_LINE}${down.launcher} join --invite-file <a file holding the invite> --account ${ACCOUNT}\n`)]).toEqual([1, [], true]);

    const help = new Pc(), rHelp = await help.unattended(["--help"]);
    expect([rHelp.exitCode, rHelp.out.split("\n")[0], existsSync(help.launcher), rHelp.out.includes("the phone step")]).toEqual([0, USAGE, false, false]);
    for (const opt of ["--add", "--account <id>", "--join-file <path>", "--join <line>", "--no-service", "OVIS_JOIN=<line>"]) expect(rHelp.out).toContain(opt);
    expect(rHelp.out.replace(/\s+/g, " ")).toContain("shows in the process list to every user of this PC: use --join-file or OVIS_JOIN instead");
  });

  it.concurrent("maps every ovis join exit code 1..15 to a distinct actionable failure line", async () => {
    const said = new Map<number, string>();
    for (let code = 1; code <= 15; code++) {
      const pc = new Pc().flag("running").joinExits(code), file = inviteFile(pc);
      const { out, exitCode } = await pc.unattended(["--join-file", file, "--account", ACCOUNT]);
      expect([exitCode, pc.joinCalls().length, out.includes(JOINED_LINE)]).toEqual([1, 1, false]);
      const last = out.trim().split("\n").filter((l) => l.startsWith("Ovis: ") && !l.includes(TOKEN_LINE)).at(-1) ?? "";
      expect(last, out).toMatch(/did not join|did not work/);
      said.set(code, last);
      if (code in JOIN_FAILED) expect(out).toContain(`Ovis: ${JOIN_FAILED[code]}`);
      if (code === 10) expect(out).toContain(`${JOIN_FAILED[10]}${pc.launcher} join --invite-file ${file} --account ${ACCOUNT}\n`);
    }
    expect(said.get(6)).toContain("this PC is in another Ovis account, so it did not join the invite's, and the invite was not used. To move it: ");
    expect(said.get(6)).toContain(" logout, then run on this PC: ");
    expect(new Set([3, 4, 5, 6, 8, 9, 10, 12, 13, 14].map((c) => said.get(c))).size).toBe(10);
  });

  it("gates join across checkouts, releases, binary versions, launcher routing, and matches plugin-join.ts/pc-invite.ts constants", () => {
    const takes = (p: Pc, r: string, c: string, binary = "binary=0") => p.sh(`${binary}; root='${r}'; code='${c}'; if join_takes; then echo "takes \${join_code:-}"; else echo not; fi`).out.trim();
    const updated = new Pc(), first = updated.checkout("plugin", "link");
    rmSync(join(first, "scripts", "plugin-join.ts"));
    const rel = updated.release(first, "add");
    expect([takes(updated, first, rel), takes(updated, rel, rel)]).toEqual([`takes ${rel}`, `takes ${rel}`]);
    const current = new Pc(), cRoot = current.checkout("plugin", "add");
    expect(takes(current, cRoot, current.release(cRoot, "add"))).toBe(`takes ${cRoot}`);
    const stale = new Pc(), sRoot = stale.checkout("plugin", "add");
    expect([takes(stale, sRoot, stale.release(sRoot, "add", { joins: false })), takes(stale, "/nowhere", "/nowhere", "binary=1; version=0.5.9"), /^takes/.test(takes(stale, "/nowhere", "/nowhere", "binary=1; version=0.5.10")), installerFn("join_takes").includes("/scripts/plugin-join.ts")]).toEqual(["not", "not", true, true]);

    // binary join >= 0.5.10
    const binPc = new Pc();
    writeSh(join(binPc.scratch, ".local", "share", "ovis", "bin", "ovis-server"), `case "$1 $2" in\n  "plugin status") echo "running http://127.0.0.1:7317 (pid 1234)" ;;\n  "plugin join") shift; printf '%s\\n' "args=$*" "invite=\${OVIS_INVITE:-}" >>"$SCRATCH/binary-join"; exit 10 ;;\n  *) echo "unexpected ovis-server $*" >&2; exit 2 ;;\nesac`);
    const ran = (v: string) => binPc.sh(`binary=1; version=${v}; root=/nowhere; terminal=0; launcher_ours=1; original_path=$PATH; account=${ACCOUNT}; join_given=env; join_line='${JOIN_LINE}'; join_pc; echo "result=$join_result"; join_lines`).out;
    const said = ran("0.5.10");
    expect([said.includes("result=10"), said.includes(`Ovis: ${JOIN_FAILED[10]}${binPc.launcher} join --invite-file <a file holding the invite> --account ${ACCOUNT}\n`), said.includes(JOIN_PAYLOAD.slice(0, 24)), readFileSync(join(binPc.scratch, "binary-join"), "utf8")]).toEqual([true, true, false, `args=join --account ${ACCOUNT}\ninvite=${JOIN_LINE}\n`]);
    rmSync(join(binPc.scratch, "binary-join"));
    expect([ran("0.5.9").includes(`result=old\nOvis: ${NO_JOIN_LINE}`), existsSync(join(binPc.scratch, "binary-join"))]).toEqual([true, false]);

    // launcher join routing
    const lnch = new Pc().written().flag("running"), lFirst = lnch.checkout("first-install");
    lnch.release(lFirst, "add");
    expect([lnch.ovis(["join", "--invite-file", "x", "--account", ACCOUNT]).code, lnch.joinCalls()]).toEqual([0, [{ rest: ["--invite-file", "x", "--account", ACCOUNT], terminal: false, invite: null, release: "updated" }]]);
    const oldLnch = new Pc().written().flag("running");
    oldLnch.updated("first-install", "neither");
    const ref = oldLnch.ovis(["join", "-"]);
    expect([ref.code, ref.out.trim().split("\n"), oldLnch.joinCalls()]).toEqual([1, ["ovis: this Ovis is from before ovis join. Update it in Settings → Updates, then run this again"], []]);

    // source constants cross-check
    if (existsSync(join(REPO_ROOT, "scripts", "plugin-join.ts"))) {
      const exits = readFileSync(join(REPO_ROOT, "scripts", "plugin-join.ts"), "utf8");
      for (const [name, code] of [["ok", 0], ["invite_invalid", 3], ["not_confirmed", 4], ["account_mismatch", 5], ["other_account", 6], ["rate_limited", 7], ["pc_add_cap", 8], ["directory_full", 9], ["service_unreachable", 10], ["relay_unavailable", 12], ["not_running", 13], ["no_add", 14]] as const) expect(exits).toMatch(new RegExp(`\\n  ${name}: ${code},\\n`));
      const line = readFileSync(join(REPO_ROOT, "shared", "pc-invite.ts"), "utf8");
      expect(line).toContain('export const JOIN_LINE_PREFIX = "ovis-join:1:";');
      expect(line).toContain("export const JOIN_LINE_MAX_CHARS = 1024;");
      expect(INSTALLER).toContain('JOIN_PREFIX="ovis-join:1:"');
      expect(INSTALLER).toContain("JOIN_MAX=1024");
      expect(readFileSync(join(REPO_ROOT, "scripts", "plugin.ts"), "utf8")).toContain('process.env["OVIS_INVITE"]');
    }
  });

  describe.skipIf(platform() !== "linux" || Bun.which("script") === null)("at a terminal", () => {
    it.concurrent("discards typed-ahead input on interactive join, refuses background join, and refuses when discarder is missing", async () => {
      const pc = new Pc().flag("running").flag("add-reads"), file = inviteFile(pc);
      const ok = await pc.atTerminal(`--join-file '${file}'`, {}, { after: "Ovis", text: "yes\n", once: true });
      expect([ok.exitCode, pc.joinCalls(), ok.out.includes(`Ovis: ${JOINED_LINE}`), ok.out.includes(JOIN_PAYLOAD.slice(0, 24)), pc.leaked()]).toEqual([0, [{ rest: [], terminal: true, invite: JOIN_LINE, typed: null }], true, false, []]);

      if (Bun.which("bash") !== null) {
        const bg = new Pc().flag("running"), rBg = await bg.atTerminal("", { OVIS_JOIN: JOIN_LINE }, undefined, true);
        expect([rBg.exitCode, rBg.out.includes(NOBODY_TO_ANSWER), existsSync(bg.launcher), bg.joinCalls()]).toEqual([1, true, false, []]);
      }

      const noDiscard = new Pc().flag("running");
      rmSync(join(noDiscard.bin, "stty"));
      const rNoD = await noDiscard.atTerminal("", { OVIS_JOIN: JOIN_LINE });
      expect([rNoD.exitCode, noDiscard.joinCalls(), rNoD.out.includes(`Ovis: ${UNCONFIRMED_LINE}`)]).toEqual([1, [], true]);
    });
  });
});
