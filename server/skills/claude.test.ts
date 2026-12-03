import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { claudeCommandNames, comparableName, source } from "./claude.ts";
import type { AgentCommandContext } from "./index.ts";

const temps = tempTracker("claude-menu-");
afterEach(() => temps.cleanup());

const real = (path: string) => realpathSync(path);
const put = (path: string, text: string) => writeFiles(dirname(path), { [path.split("/").pop()!]: text });
const skill = (root: string, name: string, fields = "", body = "Probe skill") =>
  put(join(root, name, "SKILL.md"), `---\n${fields}\n---\n${body}\n`);
const ctx = (home: string, cwd: string, env: string[] | null = null): AgentCommandContext => ({ home, cwd, repoRoot: null, env, roots: {} });
const found = (home: string, cwd: string) => source.discover(ctx(home, cwd)).filter(({ source: kind }) => kind !== "builtin");
const foundNames = (home: string, cwd: string) => found(home, cwd).map(({ name }) => name).sort();

function fixture() {
  const home = temps.make();
  const repo = join(home, "repo"), cwd = join(repo, "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(cwd);
  return { home, repo, cwd };
}

describe("Claude discovery", () => {
  it("loads personal and nearest ancestor skills before commands, without descendants", () => {
    const { home, repo, cwd } = fixture();
    skill(join(home, ".claude/skills"), "shared", "description: Personal");
    skill(join(repo, ".claude/skills"), "shared", "description: Project");
    skill(join(repo, ".claude/skills"), "parent");
    skill(join(cwd, ".claude/skills"), "local", "name: renamed");
    skill(join(cwd, ".claude/skills"), "hidden", "user-invocable: false");
    skill(join(cwd, "sub/.claude/skills"), "deep");
    put(join(home, ".claude/commands/shared.md"), "Legacy command");
    put(join(repo, ".claude/commands/team/check.md"), "Check");
    const commands = paneCommands("claude", cwd, home).filter(({ source: s }) => s !== "builtin");
    expect(commands).toMatchObject([
      { name: "parent", description: "Probe skill", source: "skill", origin: "project", id: real(join(repo, ".claude/skills/parent/SKILL.md")) },
      { name: "renamed", description: "Probe skill", source: "skill", origin: "project", id: real(join(cwd, ".claude/skills/local/SKILL.md")) },
      { name: "shared", description: "Personal", source: "skill", origin: "user", id: real(join(home, ".claude/skills/shared/SKILL.md")) },
      { name: "team:check", description: "Check", source: "project", id: real(join(repo, ".claude/commands/team/check.md")) },
    ]);
  });

  it("honors the process config directory for synced skills, plugins and commands", () => {
    const { home, cwd } = fixture();
    const config = join(home, "custom"), plugin = join(home, "plugin");
    skill(join(home, ".claude/skills"), "wrong-home");
    skill(join(config, "skills/synced"), "probe-skill");
    skill(join(plugin, "skills"), "folder", "name: named");
    skill(join(plugin, "skills"), "hidden", "user-invocable: false");
    put(join(plugin, "commands/check.md"), "Check");
    put(join(config, "commands/local.md"), "Local");
    put(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { "tools@market": true, "off@market": false } }));
    put(join(config, "plugins/installed_plugins.json"), JSON.stringify({ plugins: { "tools@market": [{ installPath: plugin }], "off@market": [{ installPath: plugin }] } }));
    const commands = paneCommands("claude", cwd, home, { environ: [`CLAUDE_CONFIG_DIR=${config}`] }).filter(({ source: s }) => s !== "builtin");
    expect(commands).toMatchObject([
      { name: "local", description: "Local", source: "user", id: real(join(config, "commands/local.md")) },
      { name: "probe-skill", description: "Probe skill", source: "skill", origin: "user", id: real(join(config, "skills/synced/probe-skill/SKILL.md")) },
      { name: "tools:check", description: "Check", source: "plugin", id: real(join(plugin, "commands/check.md")) },
      { name: "tools:named", description: "Probe skill", source: "skill", origin: "plugin", id: real(join(plugin, "skills/folder/SKILL.md")) },
    ]);
  });

  it("falls back only to the main checkout when a linked worktree has no skill roots", () => {
    const { home, repo } = fixture();
    const worktree = join(home, "linked"), gitdir = join(repo, ".git/worktrees/linked");
    put(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
    put(join(gitdir, "commondir"), "../..\n");
    skill(join(repo, ".claude/skills"), "main");
    skill(join(home, "sibling/.claude/skills"), "untracked-sibling");
    mkdirSync(join(worktree, ".claude/skills"), { recursive: true });
    const skills = () => paneCommands("claude", worktree, home).filter(({ source: s }) => s === "skill").map(({ name }) => name);
    expect(skills()).toEqual(["main"]);
    skill(join(worktree, ".claude/skills"), "own");
    expect(skills()).toEqual(["own"]);
  });

  it("pins builtins, terminal-bound screens, agent-hidden entries, and forms", () => {
    const { home, cwd } = fixture();
    const bundled = source.discover(ctx(home, cwd));
    const names = new Set([...source.builtins, ...bundled.map(({ name }) => name)]);
    for (const name of ["agents", "heapdump", "setup-bedrock", "setup-vertex", "code-review", "review", "config", "theme", "batch", "loop"]) expect(names.has(name)).toBe(true);
    for (const name of ["pr-comments", "vim", "ultraplan"]) expect(names.has(name)).toBe(false);
    expect(new Set(source.builtins).size).toBe(source.builtins.length);
    expect(source.forms?.review).toEqual(source.forms?.["code-review"]);
    expect(source.descriptions?.review).toContain("/code-review");
    expect(source.pin).toBe("2.1.301");
    expect(source.skillsOverrideBuiltins).toBe(true);

    expect([...(source.terminalBound ?? [])].sort()).toEqual([
      "add-dir", "artifacts", "auto-mode-setup", "autofix-pr", "bug", "cd", "chrome", "config", "copy", "cost", "design-login", "desktop",
      "diff", "feedback", "help", "hooks", "ide", "import", "install-github-app", "install-slack-app", "keybindings", "login", "logout",
      "mcp", "memory", "mobile", "passes", "permissions", "plugin", "powerup", "privacy-settings", "radio", "rate-limit-options",
      "remote-control", "remote-env", "resume", "sandbox", "scroll-speed", "skill-doctor", "skills", "stats", "status", "stickers", "tasks",
      "teleport", "terminal-setup", "theme", "ultrareview", "upgrade", "usage", "usage-credits", "voice", "web-setup", "workflows",
    ]);
    for (const name of source.terminalBound ?? []) expect(source.builtins).toContain(name);
    expect([...(source.agentHidden ?? [])].sort()).toEqual(["agents", "heapdump", "setup-bedrock", "setup-vertex"]);
    for (const name of source.agentHidden ?? []) expect(source.builtins).toContain(name);

    expect(source.forms).toEqual({
      model: [{ match: "bare", interaction: "dialog", dialog: "claude-model" }, { match: "other", interaction: "none" }],
      effort: [{ match: "bare", interaction: "dialog", dialog: "claude-effort" }, { match: "other", interaction: "none" }],
      goal: [{ match: "bare", interaction: "dialog", dialog: "claude-goal" }, { match: { sub: "clear" }, interaction: "none" }, { match: "other", interaction: "none" }],
      btw: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "terminal" }],
      rewind: [{ match: "bare", interaction: "terminal" }],
      fast: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }],
      autocompact: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }],
      advisor: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }],
      export: [{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }],
      plan: [{ match: "bare", interaction: "unknown" }, { match: { sub: "open" }, interaction: "terminal" }, { match: "other", interaction: "unknown" }],
      review: [{ match: "bare", interaction: "unknown" }],
      "code-review": [{ match: "bare", interaction: "unknown" }],
    });
    for (const name of Object.keys(source.forms ?? {})) expect(names.has(name)).toBe(true);

    const rows = paneCommands("claude", cwd, home);
    for (const name of ["config", "usage", "cost", "status", "help", "add-dir", "mcp"]) expect(rows.find((r) => r.name === name)?.visibility).toBe("terminal");
    for (const name of ["fast", "export", "context", "plan", "compact"]) expect(rows.find((r) => r.name === name)?.visibility).toBe("offered");
    expect(rows.find((r) => r.name === "heapdump")?.visibility).toBe("agent-hidden");

    expect(claudeCommandNames()).toEqual(expect.arrayContaining(["compact", "plugin-authoring", "config", "heapdump"]));
    for (const s of ["doctor", "code-review", "simplify"]) expect(claudeCommandNames()).not.toContain(s);
    expect(new Set(claudeCommandNames()).size).toBe(claudeCommandNames().length);
  });

  it("hides non-invocable skills and legacy commands across accepted spellings", () => {
    const { home, cwd } = fixture();
    const root = join(cwd, ".claude/skills");
    skill(root, "plain");
    for (const [name, value] of [["a", "false"], ["b", "no"], ["c", "Off"], ["d", "0"]] as const) skill(root, name, `user-invocable: ${value}`);
    skill(root, "e", "user-invocable: true");
    writeFiles(home, {
      "repo/.claude/commands/hidden.md": "---\nuser-invocable: false\n---\nHidden",
      "repo/.claude/commands/team/inner.md": "---\nuser-invocable: no\n---\nHidden",
      ".claude/commands/personal.md": "---\nuser-invocable: false\n---\nHidden",
      "repo/.claude/commands/shown.md": "---\nuser-invocable: true\n---\nShown",
    });
    expect(foundNames(home, cwd)).toEqual(["e", "plain", "shown"]);
  });

  it("applies skillOverrides across scopes, leaves plugins and static builtins alone, and restores on removal", () => {
    const { home, repo, cwd } = fixture();
    const plugin = join(home, "plugin");
    for (const n of ["deploy", "keep", "user-only"]) skill(join(home, ".claude/skills"), n);
    skill(join(repo, ".claude/skills"), "project-off");
    skill(join(plugin, "skills"), "review-plugin");
    put(join(home, ".claude/commands/legacy.md"), "Legacy");
    put(join(home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ plugins: { "tools@market": [{ installPath: plugin }] } }));
    const pane = () => paneCommands("claude", cwd, home);
    expect(foundNames(home, cwd)).toEqual(["deploy", "keep", "legacy", "project-off", "user-only"]);
    expect(pane().find((r) => r.name === "code-review")?.visibility).toBe("offered");

    put(join(home, ".claude/settings.json"), JSON.stringify({
      enabledPlugins: { "tools@market": true },
      skillOverrides: {
        deploy: "off", "user-only": "user-invocable-only", legacy: "off", "review-plugin": "off",
        "plugin-authoring": "off", verify: "off", "code-review": "off", doctor: "off", compact: "off", loop: "name-only",
      },
    }));
    put(join(repo, ".claude/settings.local.json"), JSON.stringify({ skillOverrides: { "project-off": "off" } }));
    expect(foundNames(home, cwd)).toEqual(["keep", "tools:review-plugin", "user-only"]);
    const overridden = pane();
    expect(overridden.find((r) => r.name === "plugin-authoring")?.visibility).toBe("offered");
    for (const n of ["verify", "code-review", "doctor"]) expect(overridden.find((r) => r.name === n)).toBeUndefined();
    for (const n of ["review", "compact", "loop"]) expect(overridden.find((r) => r.name === n)?.visibility).toBe("offered");

    put(join(repo, ".claude/settings.local.json"), JSON.stringify({ skillOverrides: { deploy: "on" } }));
    expect(foundNames(home, cwd)).toEqual(["deploy", "keep", "project-off", "tools:review-plugin", "user-only"]);
    rmSync(join(home, ".claude/settings.json"));
    rmSync(join(repo, ".claude/settings.local.json"));
    expect(foundNames(home, cwd)).toEqual(["deploy", "keep", "legacy", "project-off", "user-only"]);
    expect(pane().find((r) => r.name === "code-review")?.visibility).toBe("offered");
  });

  it("skips reserved names and folders, and namespaces colliding synced skills", () => {
    const { home, repo, cwd } = fixture();
    const personal = join(home, ".claude/skills");
    skill(personal, "synced", "description: Authored");
    skill(join(repo, ".claude/skills"), "Synced");
    skill(personal, "anthropic-skills");
    skill(join(repo, ".claude/skills"), "anthropic-skills", "name: sneaky");
    skill(join(repo, ".claude/skills"), "Anthropic-Skills:x", "name: sneaky2");
    skill(join(repo, ".claude/skills"), "fine", "name: anthropic-skills:renamed");
    put(join(home, ".claude/commands/anthropic-skills/x.md"), "Reserved");
    put(join(home, ".claude/commands/anthropic-skills.md"), "Reserved");
    for (const n of ["pdf", "deploy", "compact", "Commit", "Compact", "ｄｅｐｌｏｙ", "fresh", "ΟΣ"]) skill(join(personal, "synced"), n);
    for (const n of ["deploy", "commit", "οσ"]) skill(personal, n);
    const listed = found(home, cwd);
    expect(listed.map(({ name }) => name).sort()).toEqual([
      "anthropic-skills:Commit", "anthropic-skills:Compact", "anthropic-skills:compact", "anthropic-skills:deploy",
      "anthropic-skills:ΟΣ", "anthropic-skills:ｄｅｐｌｏｙ", "commit", "deploy", "fresh", "pdf", "οσ",
    ]);
    expect(listed.find(({ name }) => name === "deploy")?.id).toBe(real(join(personal, "deploy/SKILL.md")));
  });

  it("treats dash variants as the plain hyphen when a synced name meets a local one", () => {
    const { home, cwd } = fixture();
    const dashes = ["\u2010", "\u2011", "\u2013", "\u2014", "\u2212", "\uFE58", "\uFF0D"];
    dashes.forEach((dash, index) => {
      skill(join(home, ".claude/skills"), `local${index}-name`);
      skill(join(home, ".claude/skills/synced"), `local${index}${dash}name`);
    });
    skill(join(home, ".claude/skills/synced"), "plain\u2010free");
    const names = foundNames(home, cwd);
    for (const [index, dash] of dashes.entries()) {
      expect(names).toContain(`anthropic-skills:local${index}${dash}name`);
      expect(names).not.toContain(`local${index}${dash}name`);
    }
    expect(names).toContain("plain\u2010free");
  });

  it.each([
    ["U+00AD soft hyphen", "\u00AD"], ["U+034F combining grapheme joiner", "\u034F"], ["U+200B zero width space", "\u200B"],
    ["U+2060 word joiner", "\u2060"], ["U+FEFF byte order mark", "\uFEFF"], ["U+FE0F variation selector 16", "\uFE0F"],
  ])("ignores %s when a synced name meets a local one", (_label, invisible) => {
    const { home, cwd } = fixture();
    skill(join(home, ".claude/skills"), "foo-bar");
    skill(join(home, ".claude/skills/synced"), `foo${invisible}-bar`);
    const names = foundNames(home, cwd);
    expect(names).toContain(`anthropic-skills:foo${invisible}-bar`);
    expect(names).not.toContain(`foo${invisible}-bar`);
    expect(names).toContain("foo-bar");
  });

  describe("the name a synced skill is compared by", () => {
    const invisibles = ["\u034F", "\u200B", "\u00AD", " ", "\uFEFF"];
    const bases = ["café", "foo-bar", "Commit", "ｄｅｐｌｏｙ", "a\u0301b"];
    const forms = (name: string): string[] => [name, name.normalize("NFC"), name.normalize("NFD"), name.normalize("NFKD")];

    it("ignores invisibles/spaces at every position, normalizes forms, and is idempotent", () => {
      for (const base of bases) {
        const key = comparableName(base);
        for (const form of forms(base)) {
          expect(comparableName(form)).toBe(key);
          expect(comparableName(key)).toBe(key);
          const chars = [...form];
          for (let at = 0; at <= chars.length; at++) {
            for (const invisible of invisibles) {
              const inserted = [...chars.slice(0, at), invisible, ...chars.slice(at)].join("");
              expect(comparableName(inserted), JSON.stringify(inserted)).toBe(key);
            }
          }
        }
      }
      for (const base of ["\u0130stanbul", "caf\u0130", "\u0130\u0130"]) {
        const key = comparableName(base);
        expect(comparableName(key)).toBe(key);
        expect(comparableName(base.replaceAll("\u0130", "i\u0307"))).toBe(key);
        const chars = [...base];
        for (const invisible of invisibles) {
          for (let at = 0; at <= chars.length; at++) {
            const inserted = [...chars.slice(0, at), invisible, ...chars.slice(at)].join("");
            expect(comparableName(inserted), JSON.stringify(inserted)).toBe(key);
            expect(comparableName(comparableName(inserted))).toBe(key);
          }
        }
      }
      for (const [spacing, composed] of [["a\u00A8", "\u00E4"], ["e\u00B4", "\u00E9"], ["a\u02DA", "\u00E5"]] as const) {
        const key = comparableName(spacing);
        expect(comparableName(key), JSON.stringify(spacing)).toBe(key);
        expect(key).toBe(comparableName(composed));
      }
    });

    it("folds Unicode case pairs, keeps dotless i and distinct names apart", () => {
      expect(comparableName("ΟΣ")).toBe(comparableName("οσ"));
      expect(comparableName("ΟΣΟΣ")).toBe(comparableName("οσος"));
      expect(comparableName("Straße")).toBe(comparableName("STRASSE"));
      expect(comparableName("\u0131")).not.toBe(comparableName("i"));
      expect(comparableName("\u0131")).not.toBe(comparableName("I"));
      expect(comparableName("I")).toBe(comparableName("i"));
      expect(comparableName("café")).not.toBe(comparableName("cafe"));
      expect(comparableName("foo-bar")).not.toBe(comparableName("foobar"));
      const apart: string[] = [];
      for (let cp = 0; cp < 0x30000; cp++) {
        if (cp >= 0xD800 && cp < 0xE000) continue;
        const c = String.fromCodePoint(cp);
        const upper = c.toUpperCase(), lower = c.toLowerCase();
        if (upper === lower) continue;
        for (const [a, b] of [[upper, lower], [`a${upper}b`, `a${lower}b`], [`x${upper}`, `x${lower}`]] as const) {
          if (comparableName(a) !== comparableName(b)) { apart.push(cp.toString(16)); break; }
        }
      }
      expect(apart).toEqual(["131"]);
    });
  });

  it("marks skills shadowing bundled or builtin commands and assigns stable canonical ids", () => {
    const { home, repo, cwd } = fixture();
    for (const name of ["doctor", "compact"]) skill(join(cwd, ".claude/skills"), name);
    skill(join(repo, ".claude/skills"), "one");
    put(join(repo, ".claude/commands/two.md"), "Two");
    for (const name of ["doctor", "compact"]) {
      const rows = paneCommands("claude", cwd, home).filter((r) => r.name === name);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source: "skill", shadows: "builtin" });
    }
    expect(found(home, cwd).filter(({ name }) => name === "one" || name === "two").map(({ id }) => id).sort()).toEqual([
      real(join(repo, ".claude/commands/two.md")), real(join(repo, ".claude/skills/one/SKILL.md")),
    ].sort());
  });

  it("lists a skill reached through a symlinked alias root once, identified by its real file", () => {
    const { home, repo, cwd } = fixture();
    skill(join(home, ".claude/skills"), "aliased", "description: Aliased");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    symlinkSync(join(home, ".claude/skills"), join(repo, ".claude/skills"), "dir");
    const rows = paneCommands("claude", cwd, home).filter(({ name }) => name === "aliased");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "skill", origin: "user", id: real(join(home, ".claude/skills/aliased/SKILL.md")) });
  });
});
