import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { adminSkillsRoot, source } from "./codex.ts";
import { MAX_WALK_FOLDERS } from "./walk.ts";
import type { CommandForm } from "../../shared/protocol.ts";

// codex-rs/tui/src/slash_command.rs at rust-v0.163.0 (excluding macOS/Win `app` and debug commands).
const PINNED_SLASH_TABLE = [
  "model", "daybreak", "ide", "permissions", "keymap", "vim", "setup-default-sandbox", "experimental", "approve", "memories",
  "skills", "import", "hooks", "review", "rename", "new", "archive", "delete", "resume", "fork", "worktree", "init", "compact",
  "config", "recap", "plan", "voice", "goal", "agents", "side", "btw", "copy", "export", "raw", "tui", "diff", "mention",
  "status", "daemon", "warnings", "cd", "pwd", "usage", "title", "statusline", "theme", "pets", "mcp", "apps", "plugins",
  "logout", "quit", "exit", "feedback", "ps", "stop", "clear", "subagents", "debug-config", "debug-m-drop", "debug-m-update",
];
const POPUP_HIDDEN = ["apps", "debug-config", "debug-m-drop", "debug-m-update"];

const temps = tempTracker("codex-skills-");
afterEach(() => temps.cleanup());

function fixture() {
  const root = temps.make();
  return { root, home: join(root, "home"), repo: join(root, "repo"), store: join(root, "profile") };
}
const put = (path: string, text = "") => writeFiles(dirname(path), { [path.split("/").pop()!]: text });
const discover = (home: string, options: { cwd?: string | null; environ?: string[]; version?: string | null } = {}) =>
  source.discover({ home, cwd: options.cwd ?? null, repoRoot: null, env: options.environ ?? null, roots: {}, version: options.version ?? null });
function skill(root: string, name: string): string {
  const path = join(root, name, "SKILL.md");
  put(path, `---\nname: ${name}\ndescription: First sentence. Second sentence.\n---\nBody\n`);
  return path;
}
const pluginNames = (home: string) => paneCommands("codex", null, home).filter((c) => c.origin === "plugin").map((c) => c.name);

describe("Codex skill discovery", () => {
  it("loads ancestor, shared, legacy, system, nested, nameless and linked skills with their origins", () => {
    const { root, home, repo } = fixture();
    const cwd = join(repo, "packages", "app");
    mkdirSync(cwd, { recursive: true });
    put(join(repo, ".git"));
    skill(join(root, ".agents/skills"), "outside");
    for (const dir of [repo, join(repo, "packages"), cwd]) skill(join(dir, ".agents/skills"), "same");
    skill(join(home, ".agents/skills"), "shared");
    skill(join(home, ".codex/skills"), "legacy");
    skill(join(home, ".codex/skills/.system"), "creator");
    skill(join(cwd, ".codex/skills"), "unsupported");
    const linked = skill(join(root, "links"), "target");
    symlinkSync(join(linked, ".."), join(home, ".agents/skills/link"), "dir");
    skill(join(home, ".agents/skills/group"), "nested");
    put(join(home, ".agents/skills/missing-description/SKILL.md"), "---\nname: missing-description\n---\nBody");
    put(join(home, ".agents/skills/missing-name/SKILL.md"), "---\ndescription: Named by its directory\n---\n");
    put(join(home, ".agents/skills/.ignore"), "shared/\n");
    const commands = paneCommands("codex", cwd, home).filter((c) => c.source === "skill");
    expect(commands.map(({ name, origin, trigger }) => [name, origin, trigger])).toEqual([
      ["creator", "bundled", "$"], ["legacy", "user", "$"], ["missing-name", "user", "$"], ["nested", "user", "$"],
      ["same", "project", "$"], ["same", "project", "$"], ["same", "project", "$"],
      ["shared", "user", "$"], ["target", "user", "$"], ["unsupported", "project", "$"],
    ]);
    expect(commands.filter((c) => c.name !== "missing-name").every((c) => c.description === "First sentence. Second sentence.")).toBe(true);
  });

  it("uses CODEX_HOME, excludes disabled canonical/aliased skills, and tolerates malformed TOML", () => {
    const { home, store } = fixture();
    skill(join(home, ".codex/skills"), "wrong-store");
    skill(join(store, "skills"), "profile");
    const disabled = skill(join(store, "skills"), "disabled");
    mkdirSync(join(home, ".agents/skills"), { recursive: true });
    symlinkSync(join(disabled, ".."), join(home, ".agents/skills/alias"), "dir");
    put(join(store, "prompts/review.md"), "---\ndescription: Review staged files\n---\nReview");
    put(join(store, "prompts/nested/hidden.md"), "Hidden");
    put(join(store, "prompts/ignored.txt"), "Ignored");
    put(join(store, "config.toml"), `[[skills.config]]\npath = ${JSON.stringify(disabled)}\nenabled = false\n`);
    expect(discover(home, { environ: [`CODEX_HOME=${store}`], version: "0.117.0" }).map(({ name, source: s, trigger }) => [name, s, trigger])).toEqual([
      ["prompts:review", "user", undefined], ["profile", "skill", "$"],
    ]);
    expect(paneCommands("codex", null, home, { environ: [`CODEX_HOME=${store}`] }).filter((c) => c.source === "skill").map((c) => c.name)).toEqual(["profile"]);

    const broken = fixture();
    skill(join(broken.home, ".codex/skills"), "available");
    put(join(broken.home, ".codex/config.toml"), "[[skills.config]\nenabled = false");
    expect(paneCommands("codex", null, broken.home).some((c) => c.name === "available")).toBe(true);
  });

  it("loads enabled marketplace plugins, handles cycles, stale links, and latest aliases", () => {
    const { home } = fixture();
    const store = join(home, ".codex");
    skill(join(store, "plugins/cache/market/enabled/1.0/skills"), "plugin-skill");
    skill(join(store, "plugins/cache/market/disabled/1.0/skills"), "disabled-skill");
    skill(join(store, "plugins/cache/other-market/enabled/1.0/skills"), "other-market-skill");
    skill(join(store, "plugins/cache/unconfigured/1.0/skills"), "unconfigured-skill");
    put(join(store, "config.toml"), '[plugins."enabled@market"]\nenabled = true\n[plugins."disabled@market"]\nenabled = false\n');
    expect(paneCommands("codex", null, home).filter((c) => c.origin === "plugin")).toMatchObject([
      {
        name: "enabled:plugin-skill", description: "First sentence. Second sentence.", source: "skill", trigger: "$", origin: "plugin",
        id: realpathSync(join(store, "plugins/cache/market/enabled/1.0/skills/plugin-skill/SKILL.md")),
      },
    ]);

    const f2 = fixture();
    const cache = join(f2.home, ".codex/plugins/cache");
    skill(join(cache, "simple-plugin/v1/skills"), "simple");
    skill(join(cache, "market/plugin/v1/skills"), "marketplace");
    symlinkSync(cache, join(cache, "cycle"), "dir");
    expect(pluginNames(f2.home)).toEqual(["plugin:marketplace", "simple-plugin:simple"]);

    const f3 = fixture();
    const market = join(f3.home, ".codex/plugins/cache/market");
    for (const i of [1, 2, 3]) {
      skill(join(market, `plugin-${i}/1.0/skills`), `kept-${i}`);
      if (i < 3) symlinkSync(join(market, "gone"), join(market, `stale-${i}`), "dir");
    }
    symlinkSync(join(market, "plugin-1/1.0"), join(market, "plugin-1/latest"), "dir");
    expect(pluginNames(f3.home)).toEqual(["plugin-1:kept-1", "plugin-2:kept-2", "plugin-3:kept-3"]);
  });

  it("pins builtins, terminal-bound screens, popup-hidden entries, and interaction forms", () => {
    expect(source.pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect([...source.builtins].sort()).toEqual([...PINNED_SLASH_TABLE].sort());
    expect(new Set(source.builtins).size).toBe(source.builtins.length);
    for (const absent of ["fast", "help"]) expect(source.builtins).not.toContain(absent);
    for (const name of Object.keys(source.forms ?? {})) expect(source.builtins).toContain(name);
    for (const name of Object.keys(source.descriptions ?? {})) expect(source.builtins).toContain(name);
    for (const name of source.builtins) expect(source.descriptions?.[name]).toBeTruthy();

    const former = ["resume", "permissions", "agents", "hooks", "mcp", "plugins", "skills", "voice", "theme"];
    const screens = ["config", "setup-default-sandbox"];
    const held = ["keymap", "experimental", "approve", "memories", "import", "new", "archive", "delete", "fork", "worktree", "side", "btw",
      "copy", "tui", "mention", "daemon", "warnings", "cd", "usage", "title", "statusline", "pets", "feedback", "subagents", "vim", "logout"];
    expect([...(source.terminalBound ?? [])].sort()).toEqual([...former, ...screens, ...held].sort());
    for (const name of source.terminalBound ?? []) expect(source.builtins).toContain(name);

    const review: CommandForm[] = [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }];
    expect(source.forms).toMatchObject({
      model: [{ match: "bare", interaction: "dialog", dialog: "codex-model" }],
      status: [{ match: "bare", interaction: "terminal" }], diff: [{ match: "bare", interaction: "terminal" }],
      pwd: [{ match: "bare", interaction: "terminal" }], ps: [{ match: "bare", interaction: "terminal" }],
      mcp: [{ match: "bare", interaction: "terminal" }],
      init: [{ match: "bare", interaction: "none" }], compact: [{ match: "bare", interaction: "none" }],
      rename: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }],
      export: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }],
      goal: [{ match: "bare", interaction: "unknown" }, { match: { sub: "edit" }, interaction: "terminal" }, { match: "other", interaction: "unknown" }],
      review,
    });
    expect([...(source.agentHidden ?? [])].sort()).toEqual([...POPUP_HIDDEN].sort());
    for (const name of POPUP_HIDDEN) {
      expect(source.builtins).toContain(name);
      expect(source.terminalBound ?? []).not.toContain(name);
    }

    const rows = paneCommands("codex", null, fixture().home).filter((c) => c.source === "builtin");
    for (const row of rows) {
      expect(row.visibility).toBe(POPUP_HIDDEN.includes(row.name) ? "agent-hidden" : source.terminalBound?.includes(row.name) ? "terminal" : "offered");
    }
    expect(rows.find((c) => c.name === "apps")?.visibility).toBe("agent-hidden");
    expect(rows.find((c) => c.name === "model")?.visibility).toBe("offered");
    expect(rows.find((c) => c.name === "review")?.forms).toEqual(review);
    for (const name of former) expect(rows.find((c) => c.name === name)?.visibility).toBe("terminal");
  });
});

describe("Codex catalog from the pinned loader", () => {
  it.each([
    ["0.162.1", []],
    ["0.118.0", []],
    [null, []],
    ["0.117.0", ["prompts:foo"]],
    ["0.9.4", ["prompts:foo"]],
  ] as const)("lists prompts:<name> only before 0.118.0 (version=%s)", (version, expected) => {
    const { home } = fixture();
    put(join(home, ".codex/prompts/foo.md"), "---\ndescription: Custom prompt\n---\nBody");
    expect(discover(home, { version }).filter((c) => c.name.startsWith("prompts:")).map((c) => c.name)).toEqual([...expected]);
    expect(paneCommands("codex", null, home, {}, version).some((c) => c.name === "prompts:foo")).toBe(expected.length > 0);
  });

  it("walks skill roots to depth 6 through directory links, falls back to dir names, and dedupes symlinks", () => {
    const { root, home } = fixture();
    const base = join(home, ".agents/skills");
    skill(join(base, "a"), "depth-two");
    skill(join(base, "a/b/c/d/e"), "depth-six");
    skill(join(base, "a/b/c/d/e/x"), "depth-seven");
    skill(join(base, ".hidden"), "hidden");
    const outside = skill(join(root, "outside"), "linked-dir");
    symlinkSync(join(outside, ".."), join(base, "a/link"), "dir");
    const real = skill(join(root, "elsewhere"), "file-link");
    put(join(base, "file-link/placeholder"), "");
    symlinkSync(real, join(base, "file-link/SKILL.md"));
    put(join(base, "from-dir/SKILL.md"), "---\ndescription: No name\n---\n");
    put(join(base, "blank/SKILL.md"), '---\nname: "  "\ndescription: Blank name\n---\n');
    const names = discover(home).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["depth-two", "depth-six", "linked-dir", "from-dir", "blank"]));
    for (const omitted of ["depth-seven", "hidden", "file-link"]) expect(names).not.toContain(omitted);

    const f2 = fixture();
    const first = skill(join(f2.home, ".agents/skills"), "same");
    const second = skill(join(f2.home, ".codex/skills"), "same");
    symlinkSync(join(first, ".."), join(f2.home, ".codex/skills/alias"), "dir");
    const expectedIds = [realpathSync(first), realpathSync(second)].sort();
    expect(discover(f2.home).filter((c) => c.name === "same").map((c) => c.id).sort()).toEqual(expectedIds);
    expect(paneCommands("codex", null, f2.home).filter((c) => c.name === "same").map((c) => c.id).sort()).toEqual(expectedIds);

    const f3 = fixture();
    put(join(f3.home, ".codex/skills/aliased/SKILL.md"), "---\nname: aliased\ndescription: Aliased skill\n---\n");
    mkdirSync(join(f3.home, ".agents"), { recursive: true });
    symlinkSync(join(f3.home, ".codex/skills"), join(f3.home, ".agents/skills"), "dir");
    const aliased = paneCommands("codex", null, f3.home).filter((c) => c.name === "aliased");
    expect(aliased).toHaveLength(1);
    expect(aliased[0]).toMatchObject({ source: "skill", trigger: "$", id: realpathSync(join(f3.home, ".codex/skills/aliased/SKILL.md")) });
  });

  it("qualifies plugin skills by manifest name and loads project .codex/skills across repo directories", () => {
    const { repo, home } = fixture();
    const cwd = join(repo, "app");
    mkdirSync(cwd, { recursive: true });
    put(join(repo, ".git"));
    const cache = join(home, ".codex/plugins/cache");
    skill(join(cache, "market/dir-named/1.0/skills"), "alpha");
    skill(join(cache, "market/manifest-dir/1.0/skills"), "beta");
    put(join(cache, "market/manifest-dir/1.0/.codex-plugin/plugin.json"), JSON.stringify({ name: "declared" }));
    expect(discover(home).filter((c) => c.origin === "plugin").map((c) => c.name).sort()).toEqual(["declared:beta", "dir-named:alpha"]);

    const base = join(cwd, ".agents/skills");
    skill(join(base, "nested-plugin/skills"), "search");
    put(join(base, "nested-plugin/.codex-plugin/plugin.json"), JSON.stringify({ name: "nested" }));
    skill(base, "plain");
    skill(join(repo, ".codex/skills"), "repo-level");
    skill(join(cwd, ".codex/skills"), "app-level");
    expect(discover(home, { cwd }).filter((c) => c.origin === "project").map((c) => c.name).sort()).toEqual([
      "app-level", "nested:search", "plain", "repo-level",
    ]);
  });

  it("reads the Windows admin root from ProgramData and /etc/codex/skills elsewhere", () => {
    expect(adminSkillsRoot("win32", ["ProgramData=C:\\ProgramData"], undefined)).toBe(win32.join("C:\\ProgramData", "OpenAI", "Codex", "skills"));
    expect(adminSkillsRoot("win32", null, "D:\\PD")).toBe(win32.join("D:\\PD", "OpenAI", "Codex", "skills"));
    expect(adminSkillsRoot("win32", null, undefined)).toBeNull();
    expect(adminSkillsRoot("linux", null, undefined)).toBe("/etc/codex/skills");
  });

  it("resolves at most a walk's folder budget in a folder whose skill links fan out", () => {
    const root = temps.make("codex-skill-fanout-");
    const folder = join(root, "proj");
    mkdirSync(join(folder, ".git"), { recursive: true });
    const levels = Array.from({ length: 12 }, (_, depth) => join(folder, ".agents/skills", `level${depth}`));
    for (const level of levels) mkdirSync(level, { recursive: true });
    for (let depth = 0; depth + 1 < levels.length; depth++) for (let link = 0; link < 5; link++) symlinkSync(levels[depth + 1]!, join(levels[depth]!, `link${link}`));
    const resolved = spyOn(nodeFs, "realpathSync");
    try {
      paneCommands("codex", folder, join(root, "home"));
      expect(resolved.mock.calls.length).toBeLessThanOrEqual(MAX_WALK_FOLDERS + 16);
    } finally { resolved.mockRestore(); }
  });
});
