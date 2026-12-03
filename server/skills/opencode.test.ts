import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { MAX_COMMAND_FILES, source } from "./opencode.ts";
import type { AgentCommandContext } from "./index.ts";

const temps = tempTracker("opencode-menu-");
afterEach(() => temps.cleanup());

const put = (path: string, text: string) => writeFiles(dirname(path), { [path.split("/").pop()!]: text });
const skill = (path: string, name: unknown, description: unknown = "First sentence. Second sentence.", extra = "") =>
  put(join(path, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n${extra}---\nBody\n`);
const byName = <T extends { name: string }>(rows: T[]): T[] => [...rows].sort((a, b) => a.name.localeCompare(b.name));

function fixture() {
  const root = temps.make();
  const home = join(root, "home"), repo = join(root, "repo"), cwd = join(repo, "packages", "app");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(repo, ".git"));
  return { root, home, repo, cwd, config: join(home, ".config", "opencode") };
}
const ctx = (root: ReturnType<typeof fixture>, version: string | null, environ: string[] = []): AgentCommandContext => ({
  home: root.home, cwd: root.cwd, repoRoot: root.repo, env: environ, roots: { environ }, version,
});
function makeLattice(lattice: string, levels: number): void {
  for (let i = 0; i < levels; i++) mkdirSync(join(lattice, `d${i}`), { recursive: true });
  for (let i = 0; i < levels - 1; i++) {
    for (const link of ["a", "b"]) symlinkSync(join(lattice, `d${i + 1}`), join(lattice, `d${i}`, link), "dir");
  }
}

describe("OpenCode's menu", () => {
  it("loads recursive native and external roots up to the repository boundary with origins", () => {
    const { root, home, repo, cwd, config } = fixture();
    skill(join(config, "skill/nested/native"), "native");
    skill(join(config, "skills/plural"), "plural", "Description", "metadata:\n  opencode/slash: false\n");
    skill(join(home, ".claude/skills/claude"), "claude");
    skill(join(home, ".agents/skills/shared"), "shared");
    skill(join(repo, ".opencode/skills/project"), "project");
    skill(join(cwd, ".opencode/skill/local"), "local");
    skill(join(repo, ".claude/skills/external-project"), "external-project");
    skill(join(cwd, ".agents/skills/local-agents"), "local-agents");
    skill(join(root, ".opencode/skills/outside"), "outside");
    symlinkSync(join(config, "skills"), join(config, "skills/loop"), "dir");
    expect(paneCommands("opencode", cwd, home).filter((r) => r.source === "skill").map(({ name, origin }) => [name, origin])).toEqual([
      ["claude", "user"], ["customize-opencode", "bundled"], ["external-project", "project"],
      ["local", "project"], ["local-agents", "project"], ["native", "user"], ["plural", "user"], ["project", "project"], ["shared", "user"],
    ]);
  });

  it.each([
    ["OPENCODE_DISABLE_EXTERNAL_SKILLS", ["customize-opencode", "native"]],
    ["OPENCODE_DISABLE_CLAUDE_CODE_SKILLS", ["agents-external", "customize-opencode", "native"]],
    ["OPENCODE_DISABLE_CLAUDE_CODE", ["agents-external", "customize-opencode", "native"]],
  ] as const)("honors %s when filtering external skill roots", (flag, expected) => {
    const { home, cwd, config } = fixture();
    skill(join(config, "skills/native"), "native");
    for (const dir of [home, cwd]) {
      for (const kind of [".claude", ".agents"]) skill(join(dir, kind, "skills", `${kind.slice(1)}-external`), `${kind.slice(1)}-external`);
    }
    expect(paneCommands("opencode", cwd, home, { environ: [`${flag}=1`] }).filter((r) => r.source === "skill").map((r) => r.name)).toEqual([...expected]);
  });

  it("honors the pane config directory rather than the server environment", () => {
    const { root, home, config } = fixture();
    skill(join(config, "skills/default"), "default");
    const custom = join(root, "custom");
    skill(join(custom, "skill/custom"), "custom");
    put(join(custom, "commands/check.md"), "---\ndescription: Check\n---\nRun checks");
    expect(paneCommands("opencode", null, home, { environ: [`OPENCODE_CONFIG_DIR=${custom}`] }).filter((r) => r.source !== "builtin").map((r) => r.name)).toEqual([
      "check", "custom", "customize-opencode",
    ]);
  });

  it("bounds command folder walks under symlink fan-out and repeated file links", () => {
    const { root, home } = fixture();
    const custom1 = join(root, "custom1");
    put(join(custom1, "commands/check.md"), "---\ndescription: Check\n---\nRun checks");
    makeLattice(join(custom1, "commands/lattice"), 24);
    symlinkSync(join(custom1, "commands/lattice/d0"), join(custom1, "commands/fan"), "dir");
    expect(paneCommands("opencode", null, home, { environ: [`OPENCODE_CONFIG_DIR=${custom1}`] }).some((r) => r.name === "check")).toBe(true);

    const custom2 = join(root, "custom2"), lattice = join(custom2, "commands/lattice");
    makeLattice(lattice, 12);
    const shared = join(root, "shared.md");
    writeFileSync(shared, `---\ndescription: Shared\n---\n${"x".repeat(64 * 1024)}`);
    for (let i = 0; i < 32; i++) symlinkSync(shared, join(lattice, "d11", `c${i}.md`));
    expect(paneCommands("opencode", null, home, { environ: [`OPENCODE_CONFIG_DIR=${custom2}`] }).filter((r) => r.name.startsWith("lattice/")).length).toBeLessThanOrEqual(MAX_COMMAND_FILES);
  }, 20_000);

  it("validates v1 skill metadata and allows missing or blank descriptions", () => {
    const { home, config } = fixture();
    for (const [dir, name, desc] of [
      ["mismatch", "different", "Description"], ["missing", null, "Description"],
      ["Upper", "Upper", "Description"], ["bad--name", "bad--name", "Description"],
      ["long-description", "long-description", "x".repeat(1025)], ["not-string", "not-string", 7], ["a".repeat(65), "a".repeat(65), "Description"],
    ] as const) skill(join(config, "skills", dir), name, desc);
    skill(join(config, "skills", "a".repeat(64)), "a".repeat(64), "x".repeat(1024));
    put(join(config, "skills/bare/SKILL.md"), "---\nname: bare\n---\nBody\n");
    put(join(config, "skills/blank/SKILL.md"), '---\nname: blank\ndescription: "  "\n---\nBody\n');
    const skills = paneCommands("opencode", null, home).filter((r) => r.source === "skill");
    expect(skills.map((r) => r.name)).toEqual(["a".repeat(64), "bare", "blank", "customize-opencode"]);
    expect(skills.filter((r) => r.name === "bare" || r.name === "blank").map(({ name, description }) => [name, description])).toEqual([["bare", ""], ["blank", ""]]);
  });

  it("merges JSONC and markdown commands and lets commands win over skills", () => {
    const { home, repo, cwd, config } = fixture();
    put(join(config, "opencode.json"), JSON.stringify({ command: { user: { template: "x", description: "User" }, collision: { template: "x" }, invalid: { description: "No template" } } }));
    put(join(repo, "opencode.jsonc"), '{\n  // URL + comment-like text inside string stays intact\n  "command": { "json-command": { "template": "https://example.com/*x*/,", "description": "JSON", }, },\n}');
    put(join(repo, ".opencode/commands/collision.md"), "---\ndescription: Project command\n---\nBody");
    put(join(config, "commands/markdown.md"), "---\ndescription: >-\n  First sentence.\n  More detail.\n---\nBody");
    put(join(config, "opencode.jsonc"), "malformed");
    for (const name of ["collision", "init"]) skill(join(config, "skills", name), name);
    const commands = paneCommands("opencode", cwd, home);
    expect(commands.filter((r) => r.source === "user" || r.source === "project").map(({ name, source: s }) => [name, s])).toEqual([
      ["collision", "project"], ["json-command", "project"], ["markdown", "user"], ["user", "user"],
    ]);
    expect(commands.filter((r) => r.name === "collision")).toHaveLength(1);
    expect(commands.find((r) => r.name === "markdown")?.description).toBe("First sentence. More detail.");
    expect(commands.find((r) => r.name === "init")?.source).toBe("builtin");
  });
});

describe("OpenCode v1 catalog", () => {
  const PINNED_V1_SLASH = [
    "sessions", "new", "workspaces", "models", "agents", "mcps", "variants", "connect", "org", "status", "update", "debug",
    "themes", "help", "exit", "editor", "skills", "warp", "move", "diff",
    "rename", "timeline", "fork", "compact", "undo", "redo", "timestamps", "thinking", "copy", "export", "init", "review",
  ];

  it("pins v1 builtins, forms, exclusions, visibility, and provenance", () => {
    const { home, config } = fixture();
    skill(join(config, "skills/plain"), "plain");
    const v1Rows = paneCommands("opencode", null, home, {}, "1.19.3").filter((r) => r.source === "builtin");
    expect(v1Rows.map((r) => r.name).sort()).toEqual([...PINNED_V1_SLASH].sort());
    for (const name of ["rename", "timeline", "fork", "copy", "export", "thinking", "timestamps", "org", "warp", "workspaces"]) {
      expect(v1Rows.find((r) => r.name === name)).toMatchObject({ visibility: "terminal", forms: [{ match: "bare", interaction: "terminal" }] });
    }
    expect(v1Rows.every((r) => r.provenance?.verified === true)).toBe(true);

    const exclusions = ["agents", "connect", "editor", "sessions", "skills", "themes"];
    expect([...(source.terminalBound ?? [])].sort()).toEqual(exclusions);
    for (const name of exclusions) expect(source.builtins).toContain(name);
    for (const name of ["models", "variants", "mcps", ...exclusions, "status", "debug", "help", "diff"]) {
      expect(source.forms?.[name]).toEqual([{ match: "bare", interaction: "terminal" }]);
    }
    for (const name of ["undo", "redo"]) expect(source.forms?.[name]).toEqual([{ match: "bare", interaction: "none" }]);
    expect(source.pin).toEqual(["1.19.3", "2.0.32"]);

    const unversioned = paneCommands("opencode", null, home);
    for (const name of exclusions) expect(unversioned.find((r) => r.name === name)?.visibility).toBe("terminal");
    expect(unversioned.find((r) => r.name === "models")?.visibility).toBe("offered");
    expect(unversioned.find((r) => r.name === "plain")?.provenance).toEqual({ transport: "scan", verified: false });
  });

  it("reads nested command folders, selects v1 for missing/1.x versions, and honors XDG_CONFIG_HOME", () => {
    const r = fixture();
    writeFiles(r.repo, {
      ".opencode/commands/team/check.md": "---\ndescription: Team check\n---\nRun",
      ".opencode/command/legacy.md": "---\ndescription: Legacy\n---\nRun",
    });
    writeFiles(r.config, {
      "commands/.private/note.md": "---\ndescription: Note\n---\nRun",
      "commands/deep/er/leaf.md": "Leaf prompt",
      "commands/README.txt": "not a command",
    });
    skill(join(r.config, "skills/plain"), "plain");
    const rows = byName(source.discover(ctx(r, null)).filter((row) => row.source === "user" || row.source === "project"));
    expect(rows.map(({ name, source: s, description }) => [name, s, description])).toEqual([
      [".private/note", "user", "Note"], ["deep/er/leaf", "user", "Leaf prompt"], ["legacy", "project", "Legacy"], ["team/check", "project", "Team check"],
    ]);
    for (const version of [null, undefined, "garbage", "1.19.3"]) {
      const discovered = source.discover({ ...ctx(r, null), version });
      expect(discovered.find((row) => row.name === "plain")?.trigger).toBeUndefined();
      expect(discovered.some((row) => row.source === "builtin" && row.name === "move")).toBe(true);
      expect(discovered.some((row) => row.source === "builtin" && row.name === "open")).toBe(false);
    }
    const xdg = join(r.root, "xdg");
    skill(join(xdg, "opencode/skills/from-xdg"), "from-xdg");
    expect(source.discover(ctx(r, null, [`XDG_CONFIG_HOME=${xdg}`])).filter((row) => row.origin === "user").map((row) => row.name)).toEqual(["from-xdg"]);
  });
});

describe("OpenCode v2 catalog and skill identity", () => {
  const V2 = "2.0.32";
  const PINNED_V2_SLASH = [
    "sessions", "new", "clear", "open", "models", "agents", "mcps", "variants", "connect", "highlights", "settings", "status",
    "update", "pair", "restart", "reload", "debug", "themes", "help", "exit",
    "cd", "editor", "skills", "worktrees", "terminal", "btw", "diff", "plugins", "stats",
    "rename", "timeline", "fork", "compact", "undo", "redo", "copy", "export",
  ];

  it("verifies builtins across versions and emits v2-only builtins with forms", () => {
    const { home } = fixture();
    const verified = (version: string) => paneCommands("opencode", null, home, {}, version).find((r) => r.name === "models")?.provenance?.verified;
    expect(verified(V2)).toBeTrue();
    expect(verified("1.19.9")).toBeTrue();
    expect(verified("2.1.0")).toBeFalse();
    expect(verified("1.20.0")).toBeFalse();

    const paneV2 = paneCommands("opencode", null, home, {}, V2);
    const v2Builtins = paneV2.filter((r) => r.source === "builtin");
    const v2Names = v2Builtins.map((r) => r.name);
    expect(v2Names).not.toContain("move");
    expect(v2Names).toEqual(expect.arrayContaining(["open", "cd", "clear", "reload", "pair", "stats", "terminal", "highlights", "btw", "agents"]));
    expect(PINNED_V2_SLASH.filter((n) => !v2Names.includes(n))).toEqual([]);
    expect(v2Builtins.find((r) => r.name === "open")?.provenance).toEqual({ transport: "static", verified: true });
    expect(v2Builtins.find((r) => r.name === "settings")?.forms).toEqual([{ match: "bare", interaction: "terminal" }]);
    expect(paneCommands("opencode", null, home, {}, "1.19.3").find((r) => r.name === "move")?.provenance).toEqual({ transport: "static", verified: true });
    expect(paneCommands("opencode", null, home, {}, null).find((r) => r.name === "move")?.provenance).toEqual({ transport: "static", verified: false });
    expect(paneCommands("opencode", null, home, {}, null).find((r) => r.name === "open")).toBeUndefined();

    const discoveredV2 = source.discover(ctx(fixture(), V2)).filter((r) => r.source === "builtin");
    expect(discoveredV2.map((r) => r.name).sort()).toEqual([
      "btw", "cd", "clear", "compact", "copy", "export", "fork", "highlights", "open", "pair",
      "plugins", "reload", "rename", "restart", "settings", "stats", "terminal", "timeline", "update", "worktrees",
    ]);
    expect(discoveredV2.find((r) => r.name === "btw")?.forms).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "terminal" }]);
    expect(discoveredV2.every((r) => r.provenance?.transport === "static" && r.provenance.verified)).toBe(true);
    expect(source.discover(ctx(fixture(), "2.1.0")).filter((r) => r.source === "builtin").every((r) => r.provenance?.verified === false)).toBe(true);
    const union = new Set([...discoveredV2.map((r) => r.name), ...source.builtins]);
    expect(PINNED_V2_SLASH.filter((n) => !union.has(n))).toEqual([]);
  });

  it("handles v2 @skills, path ids, override order, commands, and non-colliding skill/command names", () => {
    const r = fixture();
    writeFiles(r.config, {
      "skills/git-release/SKILL.md": "---\nname: Git Release\ndescription: Release\n---\nBody",
      "skills/teams/release/SKILL.md": "---\nname: Team Release\n---\nBody",
      "skills/review.md": "---\ndescription: Loose\n---\nBody",
      "skills/nested/ignored.md": "---\ndescription: Not at the root\n---\nBody",
      "skills/dup/SKILL.md": "---\ndescription: config\n---\n",
    });
    writeFiles(r.home, {
      ".claude/skills/Mixed_Case/SKILL.md": "---\nname: other\ndescription: Claude\n---\n",
      ".agents/skills/dup/SKILL.md": "---\ndescription: agents\n---\n",
    });
    writeFiles(r.repo, {
      ".opencode/skills/SKILL.md": "---\ndescription: Root file\n---\nBody",
      ".opencode/commands/team/review.md": "---\ndescription: Team\n---\nBody",
      ".opencode/command/old.md": "---\ndescription: Old\n---\nBody",
      ".opencode/commands/audit.md": "Body",
      "opencode.jsonc": JSON.stringify({ commands: { audit: { template: "x", description: "Audit" } }, command: { v1only: { template: "x" } } }),
    });
    skill(join(r.config, "skills/audit"), "audit");
    const discovered = source.discover(ctx(r, V2));
    const skills = byName(discovered.filter((row) => row.source === "skill" && row.origin !== "bundled"));
    expect(skills.map(({ name, description, trigger, origin }) => [name, description, trigger, origin])).toEqual([
      ["audit", "First sentence. Second sentence.", "@", "user"],
      ["dup", "config", "@", "user"],
      ["git-release", "Release", "@", "user"],
      ["Mixed_Case", "Claude", "@", "user"],
      ["release", "", "@", "user"],
      ["review", "Loose", "@", "user"],
      ["SKILL", "Root file", "@", "project"],
    ]);
    expect(discovered.filter((row) => row.source === "project").map((row) => row.name).sort()).toEqual(["audit", "old", "team/review"]);
    expect(discovered.filter((row) => row.name === "audit").map((row) => row.source).sort()).toEqual(["project", "skill"]);
  });

  it("lists a skill reached through a symlinked alias root once, identified by its real file, in v1 and v2", () => {
    const { home, config } = fixture();
    skill(join(config, "skills/aliased"), "aliased");
    mkdirSync(join(home, ".agents"), { recursive: true });
    symlinkSync(join(config, "skills"), join(home, ".agents/skills"), "dir");
    for (const version of [null, V2]) {
      const rows = paneCommands("opencode", null, home, {}, version).filter((r) => r.name === "aliased");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source: "skill", id: realpathSync(join(config, "skills/aliased/SKILL.md")) });
    }
  });
});
