import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installStatusline, removeStatusline, statuslineInstallState } from "./statusline-install.ts";
import { CONTEXT_STALE_MS, contextFilename, contextProfile } from "./statusline-context.ts";
import { readStatusline, readStatuslineContext as readContext } from "./statusline.ts";
import { tempTracker } from "./server-test-helpers.ts";

const tracker = tempTracker("ovis-statusline-install-");
let home: string;
const settings = (configDir = join(home, ".claude")) => join(configDir, "settings.json");
const readSettings = (configDir?: string) => JSON.parse(readFileSync(settings(configDir), "utf8"));
const setCommand = (command: string, configDir?: string) => writeFileSync(settings(configDir), JSON.stringify({ statusLine: { type: "command", command } }));
const own = (configDir = join(home, ".claude")) => join(configDir, "herdr-statusline");
const tee = (configDir?: string) => join(own(configDir), "statusline-tee.sh");
const capture = () => join(home, ".herdr", "statusline-last.json");
const env = (configDir = "") => ({ ...process.env, HOME: home, CLAUDE_CONFIG_DIR: configDir });
const settingsCommand = (configDir?: string): string => readSettings(configDir).statusLine.command;
const finished = (script: string): string[] => ["sh", "-c", `sh "$0" 3>&1`, script];
const ratePayload = (pct: number, key: "five_hour" | "seven_day" = "five_hour") => JSON.stringify({ rate_limits: { [key]: { used_percentage: pct } } });

const readStatuslineContext = (h: string, session: string, model: string | null, configDir = join(h, ".claude")) => {
  const project = join(configDir, "projects", "project");
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${session}.jsonl`);
  writeFileSync(transcript, "");
  return readContext(h, session, model, transcript);
};

function run(args: string[], configDir?: string) {
  try {
    const said = args.includes("--remove") ? removeStatusline({ home, configDir }) : installStatusline({ home, configDir });
    return { exitCode: 0, stdout: said, stderr: "" };
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}
function install(...args: string[]) {
  const result = run(args);
  expect([result.stderr, result.exitCode]).toEqual(["", 0]);
}
function draw(payload: string, configDir?: string) {
  const result = Bun.spawnSync(finished(tee(configDir)), { env: env(configDir), stdin: Buffer.from(payload), timeout: 10_000 });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

beforeEach(() => {
  home = tracker.make();
  mkdirSync(join(home, ".claude"));
  writeFileSync(settings(), JSON.stringify({ theme: "dark", statusLine: { type: "command", command: "~/.claude/statusline.sh" } }));
  writeFileSync(join(home, ".claude", "statusline.sh"), "#!/bin/sh\ncat\n", { mode: 0o755 });
});
afterEach(() => tracker.cleanup());

describe("status-line switch and capture", () => {
  it("wraps tilde/arg/empty/glob/unreadable/newline commands, forwards payload byte-for-byte, and tracks install state", () => {
    expect(statuslineInstallState({ home })).toEqual({ installed: false, supported: true });
    install();
    expect(statuslineInstallState({ home })).toEqual({ installed: true, supported: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "default-account" } }));
    const payload = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12 } }, cwd: "/private/project" });
    expect(draw(payload)).toBe(payload);
    expect([readStatusline(home)?.fiveHour?.usedPercent, readStatusline(home)?.account?.id]).toEqual([12, "default-account"]);
    const selfRun = Bun.spawnSync(["sh", tee()], { env: { ...env(), HERDR_STATUSLINE_TEE: "1" }, stdin: Buffer.from("{}"), timeout: 10_000 });
    expect([selfRun.exitCode, selfRun.stdout.toString()]).toEqual([0, ""]);
    install("--remove");
    expect(statuslineInstallState({ home })).toEqual({ installed: false, supported: true });

    writeFileSync(join(home, ".claude", "statusline.sh"), "#!/bin/sh\nprintf '%s|' \"$@\"\ncat\n");
    setCommand("sh ~/.claude/statusline.sh --color 'two words'");
    install();
    expect(draw("{}")).toBe("--color|two words|{}");
    install("--remove");

    writeFileSync(settings(), JSON.stringify({ theme: "dark" }));
    install();
    expect(draw(ratePayload(23, "seven_day"))).toBe("");
    expect(readStatusline(home)?.sevenDay?.usedPercent).toBe(23);
    install("--remove");

    for (const [cmd, input, expected] of [
      ["printf '%s|%s' left '' [x] && printf '*' && ls -d ~/.claude/statusline.s? >/dev/null", "{}", "left|[x]|*"],
      [`echo ${join(home, ".claude", "statusline.sh")}/statusline-tee.sh`, "{}", `${join(home, ".claude", "statusline.sh")}/statusline-tee.sh\n`],
      ["IFS= read -r payload && printf OK", "{}\n", "OK"],
    ] as const) {
      setCommand(cmd);
      install();
      expect(draw(input)).toBe(expected);
      install("--remove");
      expect(settingsCommand()).toBe(cmd);
    }
  });

  it.each([
    ["an existing status line", '{\n    "statusLine": {"type": "command", "command": "~/.claude/statusline.sh", "padding": 0},\n    "theme": "dark"\n}'],
    ["no status line", '{\n    "theme": "dark",\n    "model": "opus"\n}\n'],
    ["an empty settings object", "{}"],
  ] as const)("--remove puts back settings.json with %s byte for byte and deletes everything install added", (_name, original) => {
    writeFileSync(settings(), original);
    install();
    expect(readFileSync(settings(), "utf8")).not.toBe(original);
    draw(ratePayload(5));
    expect(existsSync(capture())).toBe(true);
    install("--remove");
    expect([readFileSync(settings(), "utf8"), existsSync(own()), existsSync(capture())]).toEqual([original, false, false]);
  });

  it("preserves concurrent edits, updates on reinstall, creates/deletes absent settings, and handles CLAUDE_CONFIG_DIR", () => {
    const original = { type: "command", command: "~/.claude/statusline.sh", padding: 2, refreshInterval: 30 };
    writeFileSync(settings(), JSON.stringify({ theme: "dark", statusLine: original }));
    install();
    expect(readSettings().statusLine).toEqual({ ...original, command: expect.stringContaining("herdr-statusline") });
    writeFileSync(settings(), JSON.stringify({ ...readSettings(), model: "opus" }, null, 2));
    install("--remove");
    expect(readSettings()).toEqual({ theme: "dark", statusLine: original, model: "opus" });
    expect(existsSync(own())).toBe(false);

    setCommand("echo second"); install();
    setCommand("echo third"); install();
    expect(draw("{}")).toBe("third\n");
    install("--remove");
    expect(settingsCommand()).toBe("echo third");

    const before = readFileSync(settings(), "utf8");
    const configDir = join(home, ".claude-work");
    mkdirSync(configDir);
    const workOrig = JSON.stringify({ statusLine: { type: "command", command: "printf work" } });
    writeFileSync(settings(configDir), workOrig);
    expect(run([], configDir).exitCode).toBe(0);
    expect(settingsCommand(configDir)).toContain(join(".claude-work", "herdr-statusline"));
    expect([draw("{}", configDir), readFileSync(settings(), "utf8"), existsSync(own())]).toEqual(["work", before, false]);
    expect(run(["--remove"], configDir).exitCode).toBe(0);
    expect([readFileSync(settings(configDir), "utf8"), existsSync(own(configDir))]).toEqual([workOrig, false]);

    rmSync(settings());
    install();
    expect(settingsCommand()).toContain("herdr-statusline");
    install("--remove");
    expect([existsSync(settings()), existsSync(own())]).toEqual([false, false]);
  });

  it("never wraps its own wrapper across aliases, spaces, or spellings, and --remove replaces only its exact command", () => {
    const real = join(home, ".claude-real"), link = join(home, ".claude-link");
    mkdirSync(real); symlinkSync(real, link);
    setCommand("printf orig", real);
    expect(run([], real).exitCode).toBe(0);
    expect(statuslineInstallState({ home, configDir: link }).installed).toBe(true);
    const again = run([], link);
    expect([again.exitCode, again.stdout.startsWith("already installed"), draw("{}", link)]).toEqual([0, true, "orig"]);
    setCommand(`sh ${settingsCommand(real)}`, real);
    const wrapped = readFileSync(settings(real), "utf8");
    expect(run([], real).exitCode).toBe(1);
    for (const command of [
      `sh ${join(real, "herdr-statusline")}//statusline-tee.sh`,
      `sh "${join(real, "herdr-statusline")}/./statusline-tee.sh"`,
      `sh '${join(link, ".", "herdr-statusline")}/./statusline-tee.sh'`,
      `sh ${join(real, "herdr-statusline").replaceAll("/", "\\/")}/.\\/statusline-tee.sh`,
      `# Claude's wrapper\nsh ${join(real, "herdr-statusline")}/./statusline-tee.sh`,
    ]) { setCommand(command, real); expect(run([], real).exitCode).toBe(1); }
    writeFileSync(settings(real), wrapped);
    setCommand(settingsCommand(real));
    const other = readFileSync(settings(), "utf8");
    expect(run([]).exitCode).toBe(1);
    expect([readFileSync(settings(), "utf8"), readFileSync(settings(real), "utf8")]).toEqual([other, wrapped]);
    const keptLink = run(["--remove"], link);
    expect([keptLink.exitCode, keptLink.stderr.includes("nothing was removed"), readFileSync(settings(real), "utf8"), draw("{}", real)]).toEqual([1, true, wrapped, "orig"]);

    const spaced = join(home, "Claude Config");
    mkdirSync(spaced);
    setCommand("printf orig", spaced);
    expect([run([], spaced).exitCode, draw("{}", spaced)]).toEqual([0, "orig"]);
    const spacedCmd = `sh "${spaced}/herdr-statusline/./statusline-tee.sh"`;
    setCommand(spacedCmd, spaced);
    expect([run([], spaced).exitCode, run(["--remove"], spaced).exitCode, settingsCommand(spaced), draw("{}", spaced)]).toEqual([1, 1, spacedCmd, "orig"]);

    const custom = join(home, "custom");
    mkdirSync(custom);
    writeFileSync(join(custom, "bash"), "#!/bin/sh\nprintf '%s' \"$@\"\n", { mode: 0o755 });
    const origDefault = JSON.stringify({ theme: "dark", statusLine: { type: "command", command: "~/.claude/statusline.sh" } });
    for (const spelling of [
      (p: string) => `echo ${p}`,
      (p: string) => `printf '%s' '${p}'`,
      (p: string) => `${join(custom, "bash")} ${p}`,
      () => `printf '%s\\n' "${own()}/./statusline-tee.sh"`,
      () => 'sh "$HOME/.claude/herdr-statusline/statusline-tee.sh"',
      () => 'sh "$HOME/.claude/herdr-statusline/./statusline-tee.sh"',
      () => "cd ~/.claude/herdr-statusline && ./statusline-tee.sh",
      () => "cd ~/.claude/herdr-statusline && ./statusline-tee.sh;",
      () => "~/.claude/herdr-statusline/statusline-tee.s[h]",
      () => "~/.claude/herdr-*/statusline-tee.sh",
      () => "cd ~/.claude/herdr-statusline && ./statusline-tee.s[h]",
    ]) {
      writeFileSync(settings(), origDefault);
      install();
      const command = spelling(tee());
      setCommand(command);
      const kept = run(["--remove"]);
      expect([kept.exitCode, kept.stderr.includes("nothing was removed"), settingsCommand(), existsSync(tee())]).toEqual([1, true, command, true]);
      expect([run([]).exitCode, settingsCommand()]).toEqual([1, command]);
      rmSync(own(), { recursive: true });
    }
  });

  it("guards symlinks, user files, dotfiles links, atomic writes, and async non-blocking capture", () => {
    const before = readFileSync(settings(), "utf8");
    mkdirSync(own());
    writeFileSync(join(home, "outside.txt"), "keep");
    symlinkSync(join(home, "outside.txt"), join(own(), "statusline-capture.ts"));
    expect(run([]).exitCode).toBe(1);
    expect([readFileSync(join(home, "outside.txt"), "utf8"), readFileSync(settings(), "utf8")]).toEqual(["keep", before]);
    rmSync(own(), { recursive: true });
    install();
    writeFileSync(join(own(), "user-notes.txt"), "keep");
    install("--remove");
    expect([readFileSync(settings(), "utf8"), readFileSync(join(own(), "user-notes.txt"), "utf8"), existsSync(tee())]).toEqual([before, "keep", false]);
    rmSync(own(), { recursive: true });

    install();
    const outside = join(home, "outside");
    mkdirSync(outside);
    for (const name of ["install.json", "statusline-tee.sh", "statusline-capture.ts"]) writeFileSync(join(outside, name), readFileSync(join(own(), name)));
    rmSync(own(), { recursive: true });
    symlinkSync(outside, own());
    expect(run(["--remove"]).exitCode).toBe(1);
    expect([existsSync(join(outside, "statusline-tee.sh")), existsSync(join(outside, "install.json"))]).toEqual([true, true]);
    rmSync(own()); writeFileSync(settings(), before);

    setCommand("printf drawn"); install();
    const gate = join(home, "gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    writeFileSync(join(own(), "statusline-capture.ts"), `require("node:fs").readFileSync(${JSON.stringify(gate)});\n`);
    const nonBlock = Bun.spawnSync(["sh", tee()], { env: env(), stdin: Buffer.from("{}"), timeout: 10_000 });
    writeFileSync(gate, "go");
    expect([nonBlock.signalCode ?? null, nonBlock.exitCode, nonBlock.stdout.toString()]).toEqual([null, 0, "drawn"]);
    install("--remove");
    rmSync(own(), { recursive: true, force: true });

    writeFileSync(settings(), before);
    mkdirSync(own());
    const leftover = join(own(), ".install.json.4242.0b0e7f5c-8a1d-4c3e-9f2a-7d6b5c4a3e21.tmp");
    writeFileSync(leftover, "{");
    install();
    expect([existsSync(leftover), draw("{}")]).toEqual([false, "{}"]);
    writeFileSync(leftover, "{");
    install("--remove");
    expect(existsSync(own())).toBe(false);

    install();
    const installed = readFileSync(settings(), "utf8");
    const removal = `import { removeStatusline } from ${JSON.stringify(new URL("./statusline-install.ts", import.meta.url).pathname)}; removeStatusline({ home: process.env.HOME! });`;
    expect(Bun.spawnSync(["sh", "-c", 'ulimit -f 0; exec "$0" -e "$1"', process.execPath, removal], { env: env() }).exitCode).not.toBe(0);
    expect(readFileSync(settings(), "utf8")).toBe(installed);
    install("--remove");
    expect(readFileSync(settings(), "utf8")).toBe(before);

    const dotfiles = join(home, "dotfiles-settings.json");
    const linkedOrig = JSON.stringify({ statusLine: { type: "command", command: "printf linked" } });
    writeFileSync(dotfiles, linkedOrig); rmSync(settings()); symlinkSync(dotfiles, settings());
    install();
    expect([lstatSync(settings()).isSymbolicLink(), draw("{}")]).toEqual([true, "linked"]);
    install("--remove");
    expect([lstatSync(settings()).isSymbolicLink(), readFileSync(dotfiles, "utf8")]).toEqual([true, linkedOrig]);

    rmSync(settings()); install();
    writeFileSync(dotfiles, readFileSync(settings())); rmSync(settings()); symlinkSync(dotfiles, settings());
    install("--remove");
    expect([lstatSync(settings()).isSymbolicLink(), readSettings().statusLine, existsSync(own())]).toEqual([true, undefined, false]);

    rmSync(settings()); symlinkSync(join(home, "dotfiles", "settings.json"), settings());
    expect([run([]).exitCode, lstatSync(settings()).isSymbolicLink(), existsSync(own())]).toEqual([1, true, false]);
  });

  it("captures sanitized quota/account with 0700/0600 modes, snapshots account, and keeps last reading on bad/oversized payloads", () => {
    mkdirSync(join(home, ".herdr"), { mode: 0o755 }); chmodSync(join(home, ".herdr"), 0o755);
    install();
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "acct", emailAddress: "me@example.com" } }));
    const full = JSON.stringify({
      session_id: "s", cwd: "/private/project", cost: { total_cost_usd: 3 }, model: { id: "m" },
      context_window: { used_percentage: 32 }, transcript_path: "/private/t.jsonl",
      rate_limits: { five_hour: { used_percentage: 17, resets_at: 1793190600, extra: true }, seven_day: { used_percentage: 64, resets_at: 1793343600 }, other: {} },
    });
    const r = Bun.spawnSync(["sh", "-c", 'umask 022; exec sh "$0" 3>&1', tee()], { env: env(), stdin: Buffer.from(full), timeout: 10_000 });
    expect([r.exitCode, r.stdout.toString()]).toEqual([0, full]);
    expect([statSync(join(home, ".herdr")).mode & 0o777, statSync(capture()).mode & 0o777]).toEqual([0o700, 0o600]);
    expect(JSON.parse(readFileSync(capture(), "utf8"))).toEqual({
      generatedBy: "Generated by the herdr web UI's status-line installer (server/statusline-install.ts); do not edit.",
      rate_limits: { five_hour: { used_percentage: 17, resets_at: 1793190600 }, seven_day: { used_percentage: 64, resets_at: 1793343600 } },
      _herdr: { account: { id: "acct", label: "me@example.com" } },
    });

    const configDir = join(home, ".claude-work"); mkdirSync(configDir);
    writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "work", emailAddress: "work@example.com" } }));
    expect(Bun.spawnSync(finished(tee()), { env: env(configDir), stdin: Buffer.from(ratePayload(12)), timeout: 10_000 }).exitCode).toBe(0);
    writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "other" } }));
    expect(readStatusline(home)?.account).toEqual({ id: "work", label: "work@example.com" });

    draw(ratePayload(40));
    expect(draw("not json")).toBe("not json");
    draw(JSON.stringify({ model: { id: "m" } }));
    const huge = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 90 } }, padding: "x".repeat(1024 * 1024) });
    expect(draw(huge)).toBe(huge);
    expect(readStatusline(home)?.fiveHour?.usedPercent).toBe(40);
  });

  it("recovers partial installs, never overwrites/deletes unowned files, and enforces lock ownership", () => {
    const before = readFileSync(settings(), "utf8");
    install(); rmSync(join(own(), "install.json")); writeFileSync(settings(), before);
    install("--remove");
    expect([readFileSync(settings(), "utf8"), existsSync(own())]).toEqual([before, false]);

    if (process.getuid?.() !== 0) {
      const dotfiles = join(home, "dotfiles"); mkdirSync(dotfiles);
      writeFileSync(join(dotfiles, "settings.json"), before); rmSync(settings()); symlinkSync(join(dotfiles, "settings.json"), settings());
      chmodSync(dotfiles, 0o500);
      try { expect(run([]).exitCode).toBe(1); } finally { chmodSync(dotfiles, 0o700); }
      expect([existsSync(join(own(), "install.json")), readFileSync(settings(), "utf8")]).toEqual([true, before]);
      install("--remove");
      expect([readFileSync(settings(), "utf8"), lstatSync(settings()).isSymbolicLink(), existsSync(own())]).toEqual([before, true, false]);
      rmSync(settings()); writeFileSync(settings(), before);
    }

    mkdirSync(own()); writeFileSync(tee(), "#!/bin/sh\necho mine\n");
    install("--remove");
    expect(readFileSync(tee(), "utf8")).toBe("#!/bin/sh\necho mine\n");
    rmSync(own(), { recursive: true });

    for (const [name, mine] of [["statusline-capture.ts", "console.log('mine');\n"], ["install.json", '{"mine":true}\n']] as const) {
      mkdirSync(own()); writeFileSync(join(own(), name), mine);
      const refused = run([]);
      expect([refused.exitCode, refused.stderr.includes("did not write"), readFileSync(join(own(), name), "utf8"), readFileSync(settings(), "utf8"), statuslineInstallState({ home }).installed]).toEqual([1, true, mine, before, false]);
      install("--remove");
      expect([readFileSync(join(own(), name), "utf8"), readFileSync(settings(), "utf8")]).toEqual([mine, before]);
      rmSync(own(), { recursive: true });
    }

    mkdirSync(own());
    const named = join(own(), ".install.json.4242.0b0e7f5c-8a1d-4c3e-9f2a-7d6b5c4a3e21.tmp");
    writeFileSync(named, "user data\n");
    expect(run([]).exitCode).toBe(1);
    install("--remove");
    expect(readFileSync(named, "utf8")).toBe("user data\n");
    rmSync(own(), { recursive: true });

    expect(Bun.spawnSync([process.execPath, new URL("./statusline-capture.ts", import.meta.url).pathname], { env: env(), stdin: Buffer.from(ratePayload(40)), timeout: 10_000 }).exitCode).toBe(0);
    expect(existsSync(capture())).toBe(false);

    mkdirSync(join(home, ".herdr"), { recursive: true }); writeFileSync(capture(), "user data\n");
    install(); draw(ratePayload(40));
    expect(readFileSync(capture(), "utf8")).toBe("user data\n");
    install("--remove");
    expect([readFileSync(capture(), "utf8"), existsSync(own())]).toEqual(["user data\n", false]);

    rmSync(capture()); symlinkSync(join(home, "elsewhere.json"), capture());
    install(); draw(ratePayload(40));
    expect([lstatSync(capture()).isSymbolicLink(), existsSync(join(home, "elsewhere.json"))]).toEqual([true, false]);
    install("--remove");

    const lock = join(home, ".claude", ".herdr-statusline.lock");
    mkdirSync(lock); install(); expect(existsSync(lock)).toBe(false); install("--remove");
    mkdirSync(lock);
    for (const content of ["not a token", "", "12"]) {
      writeFileSync(join(lock, "owner"), content);
      const r = run([]);
      expect([r.exitCode, r.stderr.includes("in progress"), existsSync(own())]).toEqual([1, true, false]);
    }
    const held = `${process.pid}:${crypto.randomUUID()}`;
    writeFileSync(join(lock, "owner"), held);
    const old = new Date(Date.now() - 60 * 60_000); utimesSync(lock, old, old);
    expect([run([]).stderr.includes("in progress"), readFileSync(join(lock, "owner"), "utf8")]).toEqual([true, held]);
    const gone = Bun.spawnSync(["true"]).pid;
    writeFileSync(join(lock, "owner"), `${gone}:${crypto.randomUUID()}`);
    install(); expect(existsSync(lock)).toBe(false); install("--remove");
    expect(readFileSync(settings(), "utf8")).toBe(before);

    const elsewhere = join(home, "elsewhere"); mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "owner"), `${gone}:${crypto.randomUUID()}`);
    symlinkSync(elsewhere, lock); utimesSync(elsewhere, old, old);
    expect([run([]).stderr.includes("in progress"), readFileSync(join(elsewhere, "owner"), "utf8").startsWith(`${gone}:`), lstatSync(lock).isSymbolicLink()]).toEqual([true, true, true]);
  });
});

describe("session context through the installed wrapper", () => {
  const payload = (session = "session-a", capacity = 1_000_000) => JSON.stringify({
    session_id: session, model: { id: "claude-test" }, context_window: { context_window_size: capacity, used_percentage: 4 },
    cwd: "/private/project", transcript_path: "/private/transcript", cost: { total_cost_usd: 3 },
  });
  const contextPath = (session = "session-a", configDir = join(home, ".claude")) =>
    join(home, ".herdr", "statusline-context", contextFilename(contextProfile(configDir), session));

  it("captures per-profile context with 0600/0700 modes, prunes stale entries, and preserves unowned/unsafe cases", () => {
    install();
    const input = payload();
    expect(draw(input)).toBe(input);
    expect(readStatuslineContext(home, "session-a", "claude-test")).toBe(1_000_000);
    expect(JSON.parse(readFileSync(contextPath(), "utf8"))).toEqual({
      generatedBy: expect.stringContaining("Generated by"), session_id: "session-a", model: "claude-test", window: 1_000_000,
      _herdr: { profile: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect([statSync(contextPath()).mode & 0o777, statSync(join(home, ".herdr", "statusline-context")).mode & 0o777, existsSync(capture())]).toEqual([0o600, 0o700, false]);
    draw(payload("session-b", 200_000));
    expect([readStatuslineContext(home, "session-a", "claude-test"), readStatuslineContext(home, "session-b", "claude-test")]).toEqual([1_000_000, 200_000]);
    draw(payload("session-a", 200_000));
    expect(readStatuslineContext(home, "session-a", "claude-test")).toBe(200_000);

    draw(payload("session-stale"));
    const stale = new Date(Date.now() - CONTEXT_STALE_MS - 60_000);
    utimesSync(contextPath("session-stale"), stale, stale);
    draw(payload("session-new"));
    expect([existsSync(contextPath("session-stale")), readStatuslineContext(home, "session-new", "claude-test")]).toEqual([false, 1_000_000]);

    const configDir = join(home, ".claude-work"); mkdirSync(configDir);
    writeFileSync(settings(configDir), JSON.stringify({}));
    expect(run([], configDir).exitCode).toBe(0);
    draw(payload("session-a", 200_000), configDir);
    expect(readStatuslineContext(home, "session-a", "claude-test", configDir)).toBe(200_000);
    install("--remove");
    expect([existsSync(contextPath()), readStatuslineContext(home, "session-a", "claude-test", configDir)]).toEqual([false, 200_000]);
    expect(run(["--remove"], configDir).exitCode).toBe(0);
    expect(existsSync(join(home, ".herdr", "statusline-context"))).toBe(false);

    install(); draw(payload());
    const unowned = JSON.parse(readFileSync(contextPath(), "utf8")); delete unowned.generatedBy;
    const userFile = JSON.stringify(unowned); writeFileSync(contextPath(), userFile);
    draw(payload("session-a", 200_000));
    expect(readFileSync(contextPath(), "utf8")).toBe(userFile);
    const elsewhere = join(home, "user-context.json"); writeFileSync(elsewhere, "user file");
    symlinkSync(elsewhere, contextPath("session-link")); draw(payload("session-link"));
    install("--remove");
    expect([readFileSync(contextPath(), "utf8"), lstatSync(contextPath("session-link")).isSymbolicLink(), readFileSync(elsewhere, "utf8")]).toEqual([userFile, true, "user file"]);

    rmSync(join(home, ".herdr", "statusline-context"), { recursive: true, force: true });
    install();
    expect([draw(payload("../escape")), existsSync(join(home, ".herdr", "escape.json"))]).toEqual([payload("../escape"), false]);
    rmSync(join(home, ".herdr", "statusline-context"), { recursive: true, force: true });
    writeFileSync(join(home, ".herdr", "statusline-context"), "user file");
    const withLimits = JSON.stringify({ ...JSON.parse(payload()), rate_limits: { five_hour: { used_percentage: 12 } } });
    expect([draw(withLimits), readStatusline(home)?.fiveHour?.usedPercent]).toEqual([withLimits, 12]);
    install("--remove");

    rmSync(join(home, ".herdr", "statusline-context"), { recursive: true, force: true });
    writeFileSync(settings(), JSON.stringify({})); install();
    expect([draw(payload()), readStatuslineContext(home, "session-a", "claude-test")]).toEqual(["", 1_000_000]);
  });
});
