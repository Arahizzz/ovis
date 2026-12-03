import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { source } from "./omp.ts";

const temps = tempTracker("omp-skills-");
afterEach(() => temps.cleanup());
const put = (path: string, content: string) => writeFiles(dirname(path), { [path.split("/").pop()!]: content });

function fixture() {
  const home = temps.make(), repo = join(home, "repo"), cwd = join(repo, "packages", "app"), agent = join(home, ".omp", "agent");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const skill = (root: string, name: string, extra = "", desc = "A skill. More detail.") =>
    put(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n${extra}---\nInstructions.\n`);
  const cfg = (yml: string, dir = agent) => put(join(dir, "config.yml"), yml);
  const commands = (env: string[] = []) => paneCommands("omp", cwd, home, { environ: env });
  const skillNames = (env: string[] = []) => commands(env).filter((r) => r.source === "skill").map((r) => r.name).sort();
  return { home, repo, cwd, agent, skill, cfg, commands, skillNames };
}

describe("omp command discovery", () => {
  it("uses provider priority, ancestor boundaries, realpath dedupe, and skips dangling/dir .md links", () => {
    const f = fixture();
    put(join(f.agent, "commands/real.md"), "Real command");
    symlinkSync(join(f.home, "gone.md"), join(f.agent, "commands/dangling.md"));
    symlinkSync(join(f.agent, "commands"), join(f.agent, "commands/folder.md"), "dir");
    symlinkSync(join(f.home, "gone.md"), join(f.agent, "prompts-dangling.md"));
    mkdirSync(join(f.agent, "prompts"), { recursive: true });
    symlinkSync(join(f.home, "gone.md"), join(f.agent, "prompts/dangling.md"));
    const nonBuiltins = f.commands().filter((r) => r.source !== "builtin").map((r) => r.name);
    expect(nonBuiltins).toContain("real");
    expect(nonBuiltins.some((n) => n === "dangling" || n === "folder")).toBeFalse();

    const f2 = fixture();
    for (const [root, name, extra, desc] of [
      [join(f2.cwd, ".omp/skills"), "collision"], [join(f2.repo, ".omp/skills"), "ancestor"], [join(f2.agent, "skills"), "collision"],
      [join(f2.home, ".claude/skills"), "collision"], [join(f2.home, ".claude/skills"), "claude-user"], [join(f2.repo, ".agents/skills"), "agents-project"],
      [join(f2.home, ".agent/skills"), "agents-user"], [join(f2.home, ".codex/skills"), "codex-user"], [join(f2.cwd, ".opencode/skills"), "opencode-project"],
      [join(f2.home, ".config/opencode/skills"), "opencode-user"], [join(f2.cwd, ".github/skills"), "github-project"], [join(f2.agent, "managed-skills"), "managed"],
      [join(f2.home, ".omp/skills"), "outside-repo"], [join(f2.agent, "skills"), ".hidden"], [join(f2.agent, "skills"), "disabled", "enabled: false\n"],
      [join(f2.agent, "skills"), "missing", "", '""'], [join(f2.agent, "skills/group/deep"), "nested"],
    ] as [string, string, string?, string?][]) f2.skill(root, name, extra, desc);
    put(join(f2.agent, "skills/loose.md"), "---\ndescription: Loose\n---\n");
    symlinkSync(join(f2.cwd, ".omp/skills/collision"), join(f2.agent, "skills/linked"));
    const skills = f2.commands().filter((r) => r.source === "skill");
    expect(skills.map((r) => r.name).sort()).toEqual([
      "agents-project", "agents-user", "ancestor", "claude-user", "codex-user", "collision", "github-project", "managed", "opencode-project", "opencode-user",
    ].map((n) => `skill:${n}`).sort());
    expect([skills.find((r) => r.name === "skill:collision")?.origin, skills.find((r) => r.name === "skill:claude-user")?.origin]).toEqual(["project", "user"]);
  });

  it("honors skill toggles, globs, custom overrides, profiles, env roots, and malformed config fallback", () => {
    const f = fixture();
    for (const [root, name, desc] of [
      [join(f.agent, "skills"), "native"], [join(f.home, ".claude/skills"), "shared"], [join(f.home, ".agents/skills"), "agent-user"],
      [join(f.repo, ".agents/skills"), "agent-project"], [join(f.agent, "managed-skills"), "managed"],
      [join(f.home, "custom"), "shared", "Custom wins."], [join(f.home, "custom"), "ignored-one"],
    ] as [string, string, string?][]) f.skill(root, name, "", desc);
    f.cfg("skills:\n  enablePiUser: false\n  enableAgentsUser: false\n  includeSkills: ['shared', 'managed', 'agent-*']\n  ignoredSkills: ['*-project', 'ignored-*']\n  customDirectories: ['~/custom']\n");
    const rows = f.commands().filter((r) => r.source === "skill");
    expect(rows.map((r) => r.name).sort()).toEqual(["skill:managed", "skill:shared"]);
    expect(rows.find((r) => r.name === "skill:shared")?.description).toBe("Custom wins.");

    for (const key of ["enabled", "enableSkillCommands"]) {
      const f2 = fixture();
      f2.skill(join(f2.agent, "skills"), "probe");
      f2.cfg(`skills:\n  ${key}: false\n`);
      put(join(f2.agent, "commands/deploy.md"), "Deploy the app");
      expect([f2.commands().some((r) => r.source === "skill"), f2.commands().some((r) => r.name === "deploy")]).toEqual([false, true]);
    }

    const f3 = fixture();
    f3.skill(join(f3.agent, "managed-skills"), "managed");
    f3.skill(join(f3.cwd, ".github/skills"), "third-party");
    f3.cfg("skills:\n  enableCodexUser: false\n  enableClaudeUser: false\n  enableClaudeProject: false\n  enablePiUser: false\n  enablePiProject: false\n");
    expect(f3.skillNames()).toEqual(["skill:managed"]);

    const f4 = fixture();
    f4.skill(join(f4.agent, "skills"), "default");
    f4.skill(join(f4.home, ".omp/profiles/work/agent/skills"), "profile");
    f4.skill(join(f4.home, "moved/skills"), "moved");
    f4.skill(join(f4.home, "claude/skills"), "claude");
    expect(f4.skillNames(["OMP_PROFILE=work"])).toEqual(["skill:profile"]);
    expect(f4.skillNames(["PI_PROFILE=work"])).toEqual(["skill:profile"]);
    expect(f4.skillNames([`PI_CODING_AGENT_DIR=${f4.home}/moved`, `CLAUDE_CONFIG_DIR=${f4.home}/claude`])).toEqual(["skill:claude", "skill:moved"]);
    f4.cfg("skills: [broken");
    expect(f4.skillNames()).toContain("skill:default");
    f4.cfg("profile: work\n");
    expect(f4.skillNames()).toEqual(["skill:profile"]);
  });

  it("loads configured/installed/portable plugins, file commands/templates, aliases, provider toggles, and gitignore", () => {
    const f = fixture();
    const ext = join(f.home, "extension"), cache = join(f.home, ".claude/plugins/cache/market/pkg/1"), disabled = join(f.home, "disabled-plugin"), installed = join(f.home, ".omp/plugins/node_modules/installed");
    f.cfg(`extensions:\n  - ${ext}\n`);
    f.skill(join(ext, "skills"), "extension");
    put(join(ext, "commands/plugin-command.md"), "Plugin command");
    f.skill(join(cache, "skills"), "market-skill");
    put(join(cache, "commands/check.md"), "Check changes");
    f.skill(join(disabled, "skills"), "disabled-plugin");
    put(join(f.home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pkg@market": [{ installPath: cache, scope: "user" }], "disabled@market": [{ installPath: disabled, enabled: false }] } }));
    put(join(f.home, ".omp/plugins/omp-plugins.lock.json"), JSON.stringify({ plugins: { installed: { enabled: true } } }));
    put(join(installed, "package.json"), JSON.stringify({ omp: {} }));
    f.skill(join(installed, "skills"), "installed");
    const r1 = f.commands();
    expect(r1.filter((r) => r.origin === "plugin").map((r) => r.name).sort()).toEqual(["skill:extension", "skill:installed", "skill:market-skill"]);
    expect([r1.find((r) => r.name === "pkg:check")?.source, r1.some((r) => r.name === "plugin-command")]).toEqual(["user", true]);

    const f2 = fixture();
    writeFiles(f2.home, {
      "repo/packages/app/.omp/commands/deploy.md": "---\ndescription: Deploy the app. Then check its health.\n---\nBody",
      ".omp/agent/prompts/review-docs.md": "---\ndescription: Review documentation. Explain the changes.\n---\nBody",
      ".omp/agent/prompts/deploy.md": "Hidden by the file command",
      ".omp/agent/prompts/model.md": "Hidden even though the model screen is excluded",
      ".omp/agent/prompts/force:.md": "Hidden alias",
      ".omp/agent/prompts/providers.md": "Hidden setup alias",
      ".omp/agent/prompts/nested/deep.md": "Deep prompt",
      ".agents/commands/team.md": "Team command",
      ".codex/prompts/codex.md": "---\nname: renamed\n---\nCodex prompt",
      "repo/packages/app/.github/prompts/github.prompt.md": "GitHub prompt",
    });
    const r2 = f2.commands();
    expect(r2.filter((r) => r.name === "deploy")).toMatchObject([{ name: "deploy", description: "Deploy the app. Then check its health.", source: "project" }]);
    expect([r2.find((r) => r.name === "review-docs")?.description, r2.find((r) => r.name === "deep")?.description]).toEqual(["Review documentation. Explain the changes. (user)", "Deep prompt (user:nested)"]);
    for (const name of ["team", "renamed", "github"]) expect(r2.some((r) => r.name === name)).toBeTrue();
    expect(r2.some((r) => r.source !== "builtin" && ["help", "sessions", "model", "resume", "settings", "agents", "mcp", "plugins", "skills", "effort", "tree", "force:"].includes(r.name))).toBeFalse();
    expect([r2.filter((r) => r.source === "builtin").length, r2.some((r) => r.name === "providers")]).toEqual([88, false]);

    const f3 = fixture(), plugin = join(f3.home, "portable");
    f3.cfg(`extensions:\n  - ${plugin}\n`);
    put(join(plugin, "plugin.json"), JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "portable" }));
    f3.skill(join(plugin, "skills"), "portable-skill");
    f3.skill(join(plugin, "skills"), "invalid", "extra: true\n");
    f3.skill(join(f3.home, "outside"), "escaping");
    symlinkSync(join(f3.home, "outside/escaping"), join(plugin, "skills/escaping"));
    expect(f3.commands().filter((r) => r.source === "skill").map((r) => [r.name, r.origin])).toEqual([["skill:portable-skill", "plugin"]]);

    const f4 = fixture();
    writeFiles(f4.home, {
      ".claude/commands/team/check.md": "Check changes",
      "repo/packages/app/.opencode/commands/hidden.md": "Disabled command",
      "repo/packages/app/.omp/commands/ignored.md": "Ignored command",
      "repo/.gitignore": "ignored.md\n",
      ".omp/agent/config.yml": "commands:\n  enableOpencodeProject: false\n",
    });
    expect(f4.commands().filter((r) => r.source !== "builtin").map((r) => r.name)).toEqual(["check", "team:check"]);
  });
});

// Canonical registry: can1357/oh-my-pi 53a0377d packages/coding-agent/src/slash-commands/builtin-*.ts
const PINNED_DESCRIPTIONS: Readonly<Record<string, string>> = {
  security: "Plan, run, inspect, import, and compare OMP-native security scans",
  settings: "Open settings menu",
  setup: "Open provider setup",
  plan: "Toggle plan mode (agent plans before executing)",
  "plan-review": "Re-open the plan review for the latest plan (plan mode only)",
  vibe: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)",
  goal: "Toggle goal mode (persistent autonomous objective for this session)",
  "guided-goal": "Have the agent interview you in chat, then set up goal mode",
  loop: "Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with `--until '<cmd>'` / `--while '<cmd>'` — the command's exit status decides whether the next iteration runs.",
  queue: "Queue a message for after the agent yields",
  model: "Switch model for this session",
  switch: "Switch model for this session (same as alt+p); accepts fuzzy ids, provider/id, @role, :level",
  fast: "Toggle fast service (OpenAI service_tier=priority or ultrafast, Anthropic speed=fast, Google priority)",
  slow: "Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit",
  skillful: "Toggle listing available skills in the system prompt (session only)",
  "extended-context": "Toggle extended context windows",
  computer: "Toggle the native computer-use eval prelude for this session",
  ratchet: "Build (or reuse) an eval for an LLM flow, then hillclimb it unattended",
  prewalk: "Arm, restart, or cancel a one-shot model handoff",
  modelpreset: "Save and switch model presets (role models + thinking level)",
  effort: "Set reasoning effort (thinking level, intelligence) for this session",
  advisor: "Toggle the advisor (a second model that reviews each turn and injects notes)",
  export: "Export session to HTML file",
  trace: "Open this session's trace in the stats dashboard",
  dump: "Copy session transcript to clipboard (and write LLM request JSON to tmp)",
  share: "Share session via an encrypted link (share server or secret gist)",
  collab: "Share this session live via a relay",
  join: "Join a shared collab session",
  leave: "Leave the collab session",
  browser: "Toggle browser eval-prelude headless vs visible mode",
  copy: "Pick text or code from the conversation to copy",
  open: "Open the last link from the conversation in your browser (or pick one with /copy)",
  todo: "View or modify the agent's todo list",
  session: "Session management commands",
  jobs: "Show async background jobs status",
  usage: "Show provider usage and limits",
  stats: "Launch the local stats dashboard",
  changelog: "Show changelog entries",
  hotkeys: "Show all keyboard shortcuts",
  tools: "Show tools currently visible to the agent",
  context: "Show estimated context usage breakdown",
  extensions: "Open Extension Control Center dashboard",
  agents: "Open the agents hub (per-agent model, prewalk, and advisor)",
  git: "Open the git UI (split diff viewer, staging, commit composer)",
  hub: "Open the live Agent Hub",
  branch: "Rewind to a previous message, keeping the old path as a branch",
  fork: "Fork this session, or open it in a multiplexer pane or window",
  tree: "Navigate session tree (switch branches)",
  login: "Login with OAuth provider",
  logout: "Logout from OAuth provider",
  mcp: "Manage MCP servers (add, list, remove, test)",
  ssh: "Manage SSH hosts (add, list, remove)",
  new: "Start a new session",
  fresh: "Reset provider stream state without changing the local transcript",
  clear: "Clear the conversation context in place, keeping the session",
  delete: "Delete the current session and start a new one",
  compact: "Manually compact the session context",
  shake: "Drop heavy content from context (tool results, large blocks)",
  handoff: "Summarize the session into a handoff document and compact in place",
  resume: "Resume a different session",
  pin: "Pin or unpin a session at the top of the resume list",
  btw: "Ask a side question, or browse this session's BTW history",
  tan: "Run a full background agent on tangential work",
  omfg: "Forge a TTSR rule from a complaint to stop a recurring behavior",
  cleanse: "Detect and fix project diagnostics with weighted parallel subagents",
  retry: "Retry the last failed agent turn",
  debug: "Open debug tools selector",
  memory: "Inspect and operate memory maintenance",
  rename: "Rename the current session (omit title to generate)",
  move: "Move the current session to a different directory",
  wt: "Move this session into a new worktree, changes included",
  "add-dir": "Add a workspace directory to this session (multi-root)",
  "remove-dir": "Remove a workspace directory from this session",
  dirs: "List this session's workspace directories",
  exit: "Exit the application",
  restart: "Restart omp with the same launch flags, resuming this session",
  marketplace: "Manage marketplace plugin sources and installed plugins",
  plugins: "View and manage installed plugins",
  "reload-plugins": "Reload all plugins (skills, commands, hooks, tools, agents, MCP)",
  skills: "Search, install, and update skills from the skills.omp.sh registry",
  force: "Force next turn to use a specific tool",
  live: "Start Codex-backed realtime voice mode",
  record: "Start or stop recording this screen to a replayable file (omp play)",
  pause: "Freeze all agents (main, subagents, advisor) until resumed",
  "forget-approvals": "Forget every file and folder approval Ask and remember has recorded",
  quit: "Quit the application",
  seance: "Consult a saved session without resuming it",
};
const PINNED_TUI_ONLY = ["settings", "setup", "plan", "plan-review", "vibe", "goal", "guided-goal", "loop", "queue", "collab", "join", "leave", "copy", "open", "hotkeys", "extensions", "agents", "git", "hub", "branch", "fork", "tree", "login", "logout", "new", "clear", "delete", "resume", "btw", "tan", "omfg", "cleanse", "debug", "exit", "restart", "skills", "live", "record", "pause", "quit", "seance"];

describe("omp builtin registry, forms, and provider settings", () => {
  it("matches the pinned registry, terminal exclusions, dialog forms, and drops non-builtin extension commands", () => {
    expect([Object.keys(PINNED_DESCRIPTIONS).length, source.builtins.length, source.pin]).toEqual([87, 88, "18.12.3"]);
    expect([...source.builtins].sort()).toEqual([...Object.keys(PINNED_DESCRIPTIONS), "init"].sort());
    for (const name of ["skillful", "ratchet", "modelpreset", "forget-approvals", "model", "switch", "init"]) expect(source.builtins).toContain(name);
    const f = fixture(), rows = f.commands();
    for (const name of ["resume", "settings", "agents", "mcp", "plugins", "skills", "effort", "tree"]) {
      expect([source.builtins.includes(name), source.terminalBound?.includes(name), rows.find((r) => r.name === name)?.visibility]).toEqual([true, true, "terminal"]);
    }
    expect(rows.find((r) => r.name === "seance")?.visibility).toBe("terminal");
    for (const name of PINNED_TUI_ONLY.filter((n) => n !== "btw")) expect(source.terminalBound).toContain(name);
    for (const name of ["login", "logout", "new", "clear", "delete", "plan", "goal", "git", "hub", "exit", "quit", "changelog", "context", "tools", "hotkeys", "usage", "stats", "session", "dirs"]) {
      expect(source.terminalBound).toContain(name);
      expect(source.forms?.[name]?.every((form) => form.interaction === "terminal")).toBeTrue();
    }
    for (const name of ["compact", "btw", "handoff", "todo", "export", "switch"]) expect(source.terminalBound).not.toContain(name);
    const builtins = rows.filter((r) => r.source === "builtin");
    expect(Object.entries(PINNED_DESCRIPTIONS).filter(([name, text]) => builtins.find((r) => r.name === name)?.description !== text).map(([n]) => n)).toEqual([]);
    expect(rows.find((r) => r.name === "resume")).toMatchObject({ description: "Resume a different session", visibility: "terminal" });
    expect(source.forms?.resume?.every((form) => form.interaction === "terminal")).toBeTrue();

    expect(source.forms?.model).toEqual([{ match: "bare", interaction: "dialog", dialog: "omp-model" }, { match: "other", interaction: "none" }]);
    expect(source.forms?.switch).toEqual(source.forms?.model);
    expect(source.forms?.handoff).toEqual([{ match: "bare", interaction: "dialog", dialog: "omp-handoff" }, { match: "other", interaction: "dialog", dialog: "omp-handoff" }]);
    expect(source.forms?.btw).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }]);
    expect(source.forms?.modelpreset).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }]);
    expect(source.forms?.move).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "terminal" }]);
    expect(source.forms?.todo).toContainEqual({ match: { sub: "edit" }, interaction: "terminal" });
    expect(source.forms?.advisor).toContainEqual({ match: { sub: "configure" }, interaction: "terminal" });

    for (const name of ["review", "autoresearch", "green"]) expect(rows.map((r) => r.name)).not.toContain(name);
    const ext = join(f.home, "bundled");
    f.cfg(`extensions:\n  - ${ext}\n`);
    put(join(ext, "commands/review.md"), "Review changes");
    const withExt = f.commands();
    expect([withExt.find((r) => r.name === "review")?.source, withExt.some((r) => r.name === "green")]).toEqual(["user", false]);
  });

  it("applies provider filters, namespaces colliding skills, assigns canonical ids, and prefers project config.yml", () => {
    const f1 = fixture();
    f1.skill(join(f1.home, ".claude/skills"), "claude-user");
    f1.skill(join(f1.cwd, ".claude/skills"), "claude-project");
    f1.skill(join(f1.home, ".codex/skills"), "codex-user");
    f1.skill(join(f1.agent, "skills"), "native");
    put(join(f1.home, ".claude/commands/claude-cmd.md"), "Claude command");
    expect([f1.skillNames().includes("skill:claude-user"), f1.commands().some((r) => r.name === "claude-cmd")]).toEqual([true, true]);
    f1.cfg("disabledProviders: [claude]\n");
    expect([f1.skillNames(), f1.commands().some((r) => r.name === "claude-cmd")]).toEqual([["skill:codex-user", "skill:native"], false]);
    f1.cfg("skills:\n  enableClaudeUser: false\n  enableCodexUser: false\n  enableClaudeProject: false\n  enablePiUser: false\n  enablePiProject: false\nenabledProviders: [claude]\n");
    expect(f1.skillNames()).toEqual(["skill:claude-user"]);
    f1.cfg("skills:\n  enableClaudeUser: false\nenabledProviders: [claude]\ndisabledProviders: [claude]\n");
    expect(f1.skillNames()).not.toContain("skill:claude-user");

    const f2 = fixture(), plugin = join(f2.home, "my-plugin");
    for (const [root, name, desc] of [
      [join(f2.cwd, ".omp/skills"), "deploy", "Project deploy."], [join(f2.home, ".claude/skills"), "deploy", "Claude deploy."],
      [join(f2.agent, "skills"), "deploy", "Project deploy."], [join(f2.agent, "managed-skills"), "deploy", "Managed deploy."],
      [join(f2.agent, "managed-skills"), "learned", "Managed only."], [join(plugin, "skills"), "deploy", "Plugin deploy."],
    ] as const) f2.skill(root, name, "", desc);
    f2.cfg(`extensions:\n  - ${plugin}\n`);
    const s2 = f2.commands().filter((r) => r.source === "skill");
    expect(s2.map((r) => r.name).sort()).toEqual(["skill:claude/deploy", "skill:deploy", "skill:learned", "skill:my-plugin/deploy"]);
    expect(s2.find((r) => r.name === "skill:deploy")?.description).toBe("Project deploy.");

    const f3 = fixture();
    f3.skill(join(f3.agent, "skills"), "native");
    f3.skill(join(f3.home, ".claude/skills"), "aliased");
    mkdirSync(join(f3.home, ".agents"), { recursive: true });
    symlinkSync(join(f3.home, ".claude/skills"), join(f3.home, ".agents/skills"), "dir");
    put(join(f3.agent, "commands/deploy.md"), "Deploy");
    put(join(f3.agent, "prompts/ask.md"), "Ask");
    expect(f3.commands().filter((r) => r.source !== "builtin").map((r) => [r.name, r.id]).sort()).toEqual([
      ["ask", realpathSync(join(f3.agent, "prompts/ask.md"))],
      ["deploy", realpathSync(join(f3.agent, "commands/deploy.md"))],
      ["skill:aliased", realpathSync(join(f3.home, ".claude/skills/aliased/SKILL.md"))],
      ["skill:native", realpathSync(join(f3.agent, "skills/native/SKILL.md"))],
    ]);

    const f4 = fixture(), user = join(f4.home, "user-ext"), project = join(f4.home, "project-ext");
    f4.skill(join(user, "skills"), "from-user");
    f4.skill(join(project, "skills"), "from-project");
    const plugins = () => f4.commands().filter((r) => r.origin === "plugin").map((r) => r.name);
    f4.cfg(`extensions:\n  - ${user}\n`);
    expect(plugins()).toEqual(["skill:from-user"]);
    f4.cfg(`extensions:\n  - ${project}\n`, join(f4.cwd, ".omp"));
    expect(plugins()).toEqual(["skill:from-project"]);
    f4.cfg("");
    f4.cfg("", join(f4.cwd, ".omp"));
    put(join(f4.agent, "settings.json"), JSON.stringify({ extensions: [user] }));
    expect(plugins()).toEqual([]);
  });
});
