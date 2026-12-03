import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { source } from "./grok.ts";

// Grok 1.0.62 user guide (xai-org/grok-build 2bdd1d6a).
const temps = tempTracker("grok-skills-");
afterEach(() => temps.cleanup());
const temp = () => temps.make();

function skill(root: string, name: string, description: string | null = `Does ${name}`, fieldName: string | null = name): void {
  const lines = ["---", ...(fieldName ? [`name: ${fieldName}`] : []), ...(description ? [`description: ${description}`] : []), "---", "Body"];
  writeFiles(root, { [`${name}/SKILL.md`]: lines.join("\n") });
}
function repoFixture(nested?: string) {
  const home = temp(), repo = temp();
  mkdirSync(join(repo, ".git"));
  const cwd = nested ? join(repo, nested) : repo;
  if (nested) mkdirSync(cwd, { recursive: true });
  return { home, repo, cwd };
}
const skillsOf = (commands: ReturnType<typeof paneCommands>) =>
  commands.filter((c) => c.source === "skill").map(({ name, origin, description }) => ({ name, origin, description }));

// Canonical pager rows + shell-only BUILTIN_COMMANDS; aliases inherit canonical descriptions.
const PINNED_COMMAND_TABLE: readonly {
  name: string;
  description: string;
  aliases?: readonly string[];
  terminal?: boolean;
  agentHidden?: boolean;
}[] = [
  { name: "tutorial", description: "Quick tips to get the most out of Grok Build", aliases: ["tour", "onboarding"], terminal: true },
  { name: "settings", description: "Open the settings modal", aliases: ["config", "preferences", "prefs"], terminal: true },
  { name: "dashboard", description: "Open the Agent Dashboard", aliases: ["agents-dashboard", "sessions"], terminal: true },
  { name: "workflows", description: "Browse installed workflows", terminal: true },
  { name: "hooks", description: "View hooks", terminal: true },
  { name: "plugins", description: "View plugins", aliases: ["plugin"], terminal: true },
  { name: "marketplace", description: "View marketplace", terminal: true },
  { name: "skills", description: "View skills", terminal: true },
  { name: "btw", description: "Ask a side question without interrupting", terminal: true },
  { name: "voice", description: "Ctrl+Space/F8; Esc/Enter to stop", terminal: true },
  { name: "new", description: "Start a new session", aliases: ["clear"], terminal: true },
  { name: "effort", description: "Set reasoning effort for the current model", terminal: true },
  { name: "context-window", description: "Set the context window for the current model", terminal: true },
  { name: "model", description: "Switch the active model", aliases: ["m"], terminal: true },
  { name: "context", description: "View context usage", terminal: true },
  { name: "compact", description: "Compact conversation history", terminal: true },
  { name: "fork", description: "Branch the current session into a peer agent", terminal: true },
  { name: "resume", description: "Resume a previous session", terminal: true },
  { name: "loop", description: "Run a prompt on a recurring interval", terminal: true },
  { name: "plan", description: "Enter plan mode", terminal: true },
  { name: "view-plan", description: "View the current plan", aliases: ["show-plan", "plan-view"], terminal: true },
  { name: "remember", description: "Save a memory note", terminal: true },
  { name: "memory", description: "Browse, view, and manage your memories", aliases: ["mem"], terminal: true },
  { name: "flush", description: "Save this session's memory to disk now", terminal: true },
  { name: "dream", description: "Consolidate memory now (merge observations into topics)", terminal: true },
  { name: "recap", description: "Summarize the session so far", aliases: ["summarize"], terminal: true },
  { name: "rewind", description: "Rewind to a previous turn", aliases: ["undo"], terminal: true },
  { name: "jump", description: "Jump to a turn in the conversation", terminal: true },
  { name: "expand", description: "Re-print the last collapsed block, fully expanded (minimal mode)", terminal: true },
  { name: "edit-prompt", description: "Open an external editor for an empty prompt; use the command palette to preserve a draft", terminal: true },
  { name: "queue", description: "List the prompts queued behind the running turn", terminal: true },
  { name: "session-info", description: "Show session info", aliases: ["status", "info"], terminal: true },
  { name: "share", description: "Share this session via URL", terminal: true },
  { name: "rename", description: "Rename the current session", aliases: ["title"], terminal: true },
  { name: "history", description: "Search prompt history", terminal: true },
  { name: "transcript", description: "View the conversation transcript in your pager ($PAGER)", aliases: ["log"], terminal: true },
  { name: "export", description: "Export the current conversation to a file or clipboard", terminal: true },
  { name: "copy", description: "Copy last response to clipboard or file (/copy [N] [file])", terminal: true },
  { name: "find", description: "Search the conversation scrollback", terminal: true },
  { name: "usage", description: "View usage", aliases: ["cost"], terminal: true },
  { name: "tasks", description: "List background tasks, subagents, and scheduled tasks", terminal: true },
  { name: "mcps", description: "Show MCP server status", terminal: true },
  { name: "workflow", description: "Launch a saved workflow, list runs, or manage a run (pause, resume, stop, save)", terminal: true },
  { name: "personas", description: "Manage personas (create, edit, delete)", terminal: true },
  { name: "config-agents", description: "Manage agent definitions", aliases: ["agents"], terminal: true },
  { name: "theme", description: "Switch the color theme", aliases: ["t"], terminal: true },
  { name: "auto", description: "Toggle Auto-review (classifier approves safe tools)", terminal: true },
  { name: "always-approve", description: "Toggle always-approve mode (skip all permission prompts)", aliases: ["yolo"], terminal: true },
  { name: "vim-mode", description: "Toggle vim-style scrollback keybindings (j/k, h/l, g/G, y/Y, …)", terminal: true },
  { name: "multiline", description: "Toggle multiline input mode (swap Enter and Shift+Enter)", aliases: ["ml"], terminal: true },
  { name: "compact-mode", description: "Toggle compact UI (less padding, more content)", terminal: true },
  { name: "timestamps", description: "Toggle message timestamps on/off", terminal: true },
  { name: "toggle-mouse-reporting", description: "Toggle terminal mouse reporting (native click-drag copy/paste)", terminal: true },
  { name: "timeline", description: "Toggle the timeline sidebar", terminal: true },
  { name: "cd", description: "Change the working directory for new agents", terminal: true },
  { name: "imagine", description: "Generate an image from a text description", terminal: true },
  { name: "imagine-video", description: "Generate a video from a text description", terminal: true },
  { name: "docs", description: "Open How-to Guides or online Build docs", aliases: ["howto", "guides"], terminal: true },
  { name: "release-notes", description: "View release notes for the current version", aliases: ["changelog"], terminal: true },
  { name: "announcements", description: "Show or hide announcements", terminal: true },
  { name: "feedback", description: "Send feedback about the current session", terminal: true },
  { name: "privacy", description: "Open coding data, retention, and training settings", terminal: true },
  { name: "doctor", description: "Check this session and show available fixes", aliases: ["terminal-setup", "terminal-check", "terminal-info"], terminal: true },
  { name: "import-claude", description: "Open the Claude settings import modal", terminal: true },
  { name: "login", description: "Log in or re-authenticate with your account", terminal: true },
  { name: "logout", description: "Log out and return to the login screen", terminal: true },
  { name: "home", description: "Return to the welcome screen", aliases: ["welcome"], terminal: true },
  { name: "delete", description: "Delete this session", terminal: true },
  { name: "help", description: "Browse commands and keyboard shortcuts", terminal: true },
  { name: "quit", description: "Quit the application", aliases: ["exit"], terminal: true },
  { name: "gboom", description: "Hidden easter egg", agentHidden: true },
  { name: "debug", description: "Toggle debug overlays", agentHidden: true },
  { name: "minimal", description: "Switch this session to minimal (scrollback-native) mode, back with /fullscreen", terminal: true },
  { name: "fullscreen", description: "Switch this session to fullscreen mode, back with /minimal", aliases: ["full"], terminal: true },
  { name: "hooks-trust", description: "Trust this project for hook execution", agentHidden: true },
  { name: "hooks-list", description: "Show hooks loaded in this session", agentHidden: true },
  { name: "hooks-add", description: "Add a custom hook file or directory", agentHidden: true },
  { name: "hooks-remove", description: "Remove a custom hook file or directory path", agentHidden: true },
  { name: "hooks-untrust", description: "Remove trust for the current project", agentHidden: true },
  { name: "reload-plugins", description: "Reload plugins from disk (alias for /plugins reload)", agentHidden: true },
  { name: "deep-research", description: "Research with bounded parallel agents, cross-check evidence, and write a cited report" },
  { name: "goal", description: "Set, manage, or check an autonomous goal" },
];

describe("grok skills", () => {
  it("matches pinned builtins, descriptions, aliases, agent-hidden, and terminal pager commands", () => {
    const expected = Object.fromEntries(PINNED_COMMAND_TABLE.flatMap(({ name, description, aliases = [] }) => [
      [name, description],
      ...aliases.map((alias) => [alias, description]),
    ]));
    const pagerCommands = PINNED_COMMAND_TABLE.flatMap(({ name, aliases = [], terminal }) => terminal ? [name, ...aliases] : []);
    expect(source.pin).toBe("1.0.62");
    expect(source.descriptions).toEqual(expected);
    expect([...source.builtins].sort()).toEqual(Object.keys(expected).sort());
    expect([...(source.terminalBound ?? [])].sort()).toEqual([...pagerCommands].sort());
    expect(source.agentHidden).toEqual(PINNED_COMMAND_TABLE.filter((r) => r.agentHidden).map(({ name }) => name));
    expect(source.forms?.model).toEqual([{ match: "bare", interaction: "terminal" }]);
    expect(source.agentHidden ?? []).not.toContain("model");

    const pane = paneCommands("grok", null, temp());
    const rows = new Map(pane.map((c) => [c.name, c]));
    for (const name of ["gboom", "debug"]) {
      expect(source.agentHidden).toContain(name);
      expect(source.terminalBound).not.toContain(name);
      expect(rows.get(name)?.visibility).toBe("agent-hidden");
    }
    for (const name of pagerCommands) {
      expect(rows.get(name), `missing pager command /${name}`).toMatchObject({
        visibility: "terminal",
        forms: [{ match: "bare", interaction: "terminal" }],
      });
    }
    const builtinNames = pane.filter((c) => c.source === "builtin").map((c) => c.name);
    expect(builtinNames).toEqual(expect.arrayContaining(["context", "session-info", "deep-research", "workflow", "goal", "resume"]));
    expect(builtinNames).not.toContain("load");
  });

  it("keeps nested cwd/repo/user duplicates qualified and native skills bare over bundled or plugin", () => {
    const { home, repo, cwd } = repoFixture("packages/app");
    skill(join(cwd, ".grok", "skills"), "same", "Local copy");
    skill(join(repo, ".grok", "skills"), "same", "Repo copy");
    expect(skillsOf(paneCommands("grok", cwd, home)).map(({ name }) => name)).toEqual(["local:same", "repo:same"]);

    const f2 = repoFixture();
    skill(join(f2.repo, ".grok", "skills"), "commit", "Project commit");
    skill(join(f2.home, ".grok", "skills"), "commit", "User commit");
    expect(skillsOf(paneCommands("grok", f2.repo, f2.home))).toEqual([
      { name: "local:commit", origin: "project", description: "Project commit" },
      { name: "user:commit", origin: "user", description: "User commit" },
    ]);

    const h3 = temp();
    skill(join(h3, ".grok", "bundled", "skills"), "review", "Bundled review");
    skill(join(h3, ".grok", "skills"), "review", "User review");
    skill(join(h3, ".grok", "plugins", "team", "skills"), "review", "Plugin review");
    expect(skillsOf(paneCommands("grok", null, h3))).toEqual([
      { name: "review", origin: "user", description: "User review" },
      { name: "team:review", origin: "plugin", description: "Plugin review" },
    ]);
  });

  it("reads project, user, Claude and plugin roots with their origins", () => {
    const { home, repo, cwd } = repoFixture("packages/app");
    skill(join(cwd, ".grok", "skills"), "local-one");
    skill(join(repo, ".grok", "skills"), "repo-one");
    skill(join(repo, ".claude", "skills"), "claude-project");
    skill(join(home, ".grok", "skills"), "mine");
    skill(join(home, ".claude", "skills"), "claude-user");
    skill(join(home, ".grok", "plugins", "team", "skills"), "from-plugin");
    const installed = join(home, "cache", "tools");
    skill(join(installed, "skills"), "claude-plugin");
    writeFiles(home, { ".claude/plugins/installed_plugins.json": JSON.stringify({ plugins: { "tools@market": [{ installPath: installed }] } }) });
    const found = Object.fromEntries(skillsOf(paneCommands("grok", cwd, home)).map(({ name, origin }) => [name, origin]));
    expect(found).toEqual({
      "local-one": "project", "repo-one": "project", "claude-project": "project",
      mine: "user", "claude-user": "user", "team:from-plugin": "plugin", "tools:claude-plugin": "plugin",
    });
  });

  it("requires descriptions, ignores .gitignore, and scans every documented tier and bundled skill", () => {
    const h = temp();
    skill(join(h, ".grok", "skills"), "complete");
    skill(join(h, ".grok", "skills"), "no-description", null);
    skill(join(h, ".grok", "skills"), "no-name", "Present", null);
    expect(skillsOf(paneCommands("grok", null, h)).map((c) => c.name)).toEqual(["complete", "no-name"]);

    const { home, repo, cwd } = repoFixture("packages/app");
    writeFileSync(join(repo, ".gitignore"), "ignored-skill/\n");
    skill(join(repo, ".grok", "skills"), "ignored-skill");
    skill(join(repo, ".grok", "skills"), "tracked-skill");
    expect(skillsOf(paneCommands("grok", repo, home)).map(({ name, origin }) => [name, origin])).toEqual([
      ["ignored-skill", "project"], ["tracked-skill", "project"],
    ]);

    for (const [root, name, desc] of [
      [join(home, ".agents/skills"), "agent-user"],
      [join(home, ".grok/bundled/skills"), "bundle-only"],
      [join(home, ".grok/bundled/skills"), "duplicate", "Bundled duplicate"],
      [join(home, ".grok/skills"), "duplicate", "User duplicate"],
      [join(cwd, ".grok/skills"), "duplicate", "Local duplicate"],
      [join(cwd, ".agents/skills"), "agent-local"],
      [join(cwd, ".claude/skills"), "claude-local"],
      [join(cwd, ".cursor/skills"), "cursor-local"],
      [join(home, ".cursor/skills"), "cursor-user"],
      [join(home, ".claude/skills/synced"), "synced-user"],
      [join(repo, ".agents/skills"), "agent-repo"],
      [join(repo, ".claude/skills"), "claude-repo"],
      [join(repo, ".cursor/skills"), "cursor-repo"],
    ] as [string, string, string?][]) skill(root, name, desc);
    writeFiles(repo, { ".agents/commands/ignored-command.md": "Ignored command", ".grok/commands/repo-command.md": "Repo command" });
    writeFiles(home, { ".grok/commands/user-command.md": "User command" });
    const names = source.discover({ home, cwd, repoRoot: repo, env: null, roots: {} }).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining([
      "agent-user", "bundle-only", "agent-local", "agent-repo", "claude-local", "claude-repo",
      "cursor-local", "cursor-repo", "cursor-user", "ignored-command", "repo-command", "user-command",
      "user:duplicate", "local:duplicate", "synced-user",
    ]));
    expect(names.filter((n) => n.endsWith("duplicate"))).toEqual(["local:duplicate", "user:duplicate"]);
  });

  it("honors GROK_HOME and config.toml [skills], and tolerates missing homes or broken TOML", () => {
    const home = temp(), moved = temp(), extra = temp();
    skill(join(home, ".grok", "skills"), "default-home");
    skill(join(moved, "skills"), "moved-home");
    skill(extra, "extra-one");
    skill(extra, "wip", "Work in progress");
    writeFileSync(join(moved, "config.toml"), `[skills]\npaths = ["${extra}", "relative/dir"]\nignore = ["${join(extra, "wip")}"]\n`);
    expect(skillsOf(paneCommands("grok", null, home, { environ: [`GROK_HOME=${moved}`] })).map((c) => c.name)).toEqual(["extra-one", "moved-home"]);

    const broken = temp();
    writeFiles(broken, { ".grok/config.toml": "[skills\npaths = " });
    expect(skillsOf(paneCommands("grok", null, broken))).toEqual([]);
    expect(skillsOf(paneCommands("grok", null, join(broken, "absent")))).toEqual([]);
  });

  it("deduplicates symlinked alias roots for skills and legacy commands by real file path", () => {
    const home = temps.make("grok-identity-");
    writeFiles(home, {
      ".agents/skills/aliased/SKILL.md": "---\nname: aliased\ndescription: Aliased skill\n---\n",
      ".agents/commands/ship.md": "Ship it\n",
    });
    mkdirSync(join(home, ".grok"), { recursive: true });
    symlinkSync(join(home, ".agents", "skills"), join(home, ".grok", "skills"), "dir");
    symlinkSync(join(home, ".agents", "commands"), join(home, ".grok", "commands"), "dir");
    const rows = paneCommands("grok", null, home);
    const aliased = rows.filter(({ name }) => name === "aliased");
    expect(aliased).toHaveLength(1);
    expect(aliased[0]).toMatchObject({ source: "skill", origin: "user", id: realpathSync(join(home, ".agents/skills/aliased/SKILL.md")) });
    const ship = rows.filter(({ name }) => name === "ship");
    expect(ship).toHaveLength(1);
    expect(ship[0]).toMatchObject({ id: realpathSync(join(home, ".agents/commands/ship.md")) });
  });
});
