import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { paneCommands } from "./commands.ts";
import { walkSkills } from "./skills/walk.ts";
import { AGENT_SOURCES, type AgentCommandSource } from "./skills/index.ts";
import { tempTracker, withEnv, writeFiles } from "./server-test-helpers.ts";
import type { SlashCommand } from "../shared/protocol.ts";

const tracker = tempTracker("commands-");
afterEach(() => tracker.cleanup());
const temp = (prefix: string) => tracker.make(prefix);
const put = (path: string, text: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
const skill = (root: string, name: string, description = `From ${root}`) =>
  put(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`);

describe("omo's loaded commands", () => {
  const fixture = () => {
    const home = temp("omo-commands-"), agentDir = join(home, "custom-agent"), pluginDir = join(home, "plugin");
    return { home, agentDir, pluginDir, skillRoots: [join(agentDir, "skills"), join(home, ".agents", "skills"), join(pluginDir, "skills")] };
  };
  const skillRows = (home: string, opts: Parameters<typeof paneCommands>[3], cwd: string | null = null) =>
    paneCommands("omo", cwd, home, opts).filter((c) => c.source === "skill");

  it("lists builtins, enforces first-root precedence, excludes project skills, and recurses until declared skill", () => {
    const { home, agentDir, pluginDir, skillRoots } = fixture();
    skillRoots.forEach((root, i) => { skill(root, `root-${i}`); skill(root, "shared"); });
    const commands = paneCommands("omo", null, home, { agentDir, pluginDir });
    expect(commands.filter((c) => c.source === "builtin").map((c) => c.name)).toEqual(["account", "answer", "btw", "changelog", "claude-account", "clone", "compact", "computer", "copy", "cursor-account", "dag", "diff", "doctor", "dream", "efforts", "exit", "export", "facts", "fallback", "fast", "favorite-models", "files", "fork", "goal", "gpt-account", "help", "history", "hotkeys", "import", "init", "ir", "keybindings", "login", "logout", "lookat", "loop", "mcp", "memfs", "memory", "memory-repository", "model", "name", "nested-agents", "new", "palace", "people", "quit", "reasoning", "recompile", "reflect", "reload", "reload-rules", "remember", "rename", "resume", "rules", "scoped-models", "search", "session", "sessions", "settings", "share", "sleeptime", "task-kill", "tasks", "thinking", "todo", "tree", "trust", "ttsr", "tui", "websearch"]);
    expect(commands.filter((c) => c.source === "skill").map((c) => [c.name, c.origin])).toEqual([["skill:root-0", "user"], ["skill:root-1", "user"], ["skill:root-2", "bundled"], ["skill:shared", "user"]]);
    expect(commands.find((c) => c.name === "skill:shared")?.description).toBe(`From ${join(agentDir, "skills")}`);
    expect(paneCommands("claude", null, home).some((c) => c.origin !== undefined)).toBe(false);

    const defHome = temp("omo-default-"), cwd = temp("omo-project-");
    skill(join(defHome, ".omo", "agent", "skills"), "personal");
    skill(join(defHome, ".agents", "skills"), "global");
    skill(join(cwd, ".omo", "skills"), "project");
    skill(join(cwd, ".agents", "skills"), "ancestor");
    expect(skillRows(defHome, undefined, cwd).map((c) => c.name)).toEqual(["skill:global", "skill:personal"]);
    expect(paneCommands("omo", cwd, temp("omo-empty-")).every((c) => c.source === "builtin")).toBe(true);
    expect(paneCommands("pi", cwd, defHome).some((c) => c.name === "favorite-models")).toBe(false);

    const rec = fixture();
    rec.skillRoots.forEach((root, i) => { skill(join(root, "group"), `inner-${i}`); skill(root, `outer-${i}`); skill(join(root, `outer-${i}`), `hidden-${i}`); });
    expect(skillRows(rec.home, { agentDir: rec.agentDir, pluginDir: rec.pluginDir }).map((c) => c.name)).toEqual(["skill:inner-0", "skill:inner-1", "skill:inner-2", "skill:outer-0", "skill:outer-1", "skill:outer-2"]);
  });

  it("handles loose markdown, blank/long descriptions, ignore files, re-includes, and symlink/hidden/node_modules filtering", () => {
    const loose = fixture();
    for (const root of loose.skillRoots) {
      put(join(root, "solo.md"), "---\ndescription: Root markdown\n---\n");
      put(join(root, "group", "inner.md"), "---\ndescription: Nested markdown\n---\n");
    }
    expect(skillRows(loose.home, { agentDir: loose.agentDir, pluginDir: loose.pluginDir })).toMatchObject([
      { name: "skill:group", description: "Nested markdown", source: "skill", origin: "user" },
      { name: "skill:skills", description: "Root markdown", source: "skill", origin: "user" },
    ]);

    const bad = fixture();
    for (const f of ["missing/SKILL.md", "blank/SKILL.md", "missing.md", "blank.md"]) {
      put(join(bad.agentDir, "skills", f), `---\nname: invalid\n${f.startsWith("blank") ? 'description: "   "\\n' : ""}---\nBody is not a description.\n`);
    }
    expect(skillRows(bad.home, { agentDir: bad.agentDir })).toEqual([]);

    const longF = fixture(), longDesc = "한".repeat(3000);
    put(join(longF.agentDir, "skills", "long", "SKILL.md"), `---\ndescription: ${longDesc}\n---\nname: body-is-not-metadata\n`);
    expect(skillRows(longF.home, { agentDir: longF.agentDir })).toMatchObject([{ name: "skill:long", description: longDesc, source: "skill", origin: "user" }]);

    const ign = fixture(), ignRoot = join(ign.agentDir, "skills");
    skill(ignRoot, "hidden"); skill(join(ignRoot, "group"), "secret"); skill(join(ignRoot, "other"), "secret");
    put(join(ignRoot, ".gitignore"), "hidden/\n"); put(join(ignRoot, "group", ".gitignore"), "secret/\n");
    const ignRows = skillRows(ign.home, { agentDir: ign.agentDir });
    expect([ignRows.map((c) => c.name), ignRows[0]?.description]).toEqual([["skill:secret"], `From ${join(ignRoot, "other")}`]);

    const reinc = fixture(), reincRoot = join(reinc.agentDir, "skills");
    skill(reincRoot, "keep"); skill(reincRoot, "hidden");
    put(join(reincRoot, ".ignore"), "*\n!keep/\n!keep/**\n");
    expect(skillRows(reinc.home, { agentDir: reinc.agentDir }).map((c) => c.name)).toEqual(["skill:keep"]);

    const sym = fixture(), symRoot = join(sym.agentDir, "skills"), shared = temp("omo-linked-");
    skill(shared, "linked"); mkdirSync(symRoot, { recursive: true });
    symlinkSync(join(shared, "linked"), join(symRoot, "alias"), "dir");
    symlinkSync(join(shared, "absent"), join(symRoot, "broken"), "dir");
    symlinkSync(".", join(symRoot, "cycle"), "dir");
    skill(join(symRoot, ".hidden"), "hidden"); skill(join(symRoot, "node_modules"), "dependency");
    skill(symRoot, "fd-hidden"); put(join(symRoot, ".fdignore"), "fd-hidden/\n");
    expect(skillRows(sym.home, { agentDir: sym.agentDir }).map((c) => c.name)).toEqual(["skill:linked"]);
  });
});

describe("paneCommands, skills, and plugins", () => {
  it("lists sorted builtins, /goal, user/project commands, stops at given home, and resolves Windows USERPROFILE", () => {
    const claude = paneCommands("claude", null, temp("commands-home-"));
    expect(claude.some((c) => c.name === "clear" && c.source === "builtin")).toBeTrue();
    expect(claude.map((c) => c.name)).toEqual([...claude.map((c) => c.name)].sort());
    expect([paneCommands("unknown", "/tmp"), paneCommands(null, "/tmp")]).toEqual([[], []]);
    const goal = claude.find((c) => c.name === "goal");
    expect([goal?.source, goal?.description.startsWith("[condition|clear] — ")]).toEqual(["builtin", true]);
    expect(paneCommands("codex", null, temp("commands-home-")).some((c) => c.name === "goal")).toBeTrue();

    const home = temp("commands-home-"), cwd = temp("commands-project-");
    writeFiles(home, { ".claude/commands/deploy.md": "---\ndescription: Deploy safely\n---\nignored body\n" });
    writeFiles(cwd, { ".claude/commands/team/review.md": "\nReview this project thoroughly\nMore detail" });
    const cmds = paneCommands("claude", cwd, home);
    expect(cmds).toContainEqual(expect.objectContaining({ name: "deploy", description: "Deploy safely", source: "user" }));
    expect(cmds).toContainEqual(expect.objectContaining({ name: "team:review", description: "Review this project thoroughly", source: "project" }));

    const root = temp("commands-given-home-"), gHome = join(root, "home"), gCwd = join(gHome, "work");
    mkdirSync(gCwd, { recursive: true }); mkdirSync(join(root, ".git"));
    put(join(root, ".claude", "commands", "above-home.md"), "Above the home\n");
    expect(paneCommands("claude", gCwd, gHome).map((c) => c.name)).not.toContain("above-home");

    const userProfile = temp("commands-userprofile-");
    skill(join(userProfile, ".agents", "skills"), "win-skill", "Discovered via USERPROFILE");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      withEnv({ HOME: undefined, USERPROFILE: userProfile }, () => {
        expect(paneCommands("omo", null).some((c) => c.name === "skill:win-skill")).toBeTrue();
      });
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it("offers linked skills/commands, Claude/Codex skills and plugins, long/multi-line/loose YAML headers, and CRLF headers", () => {
    const home = temp("linked-home-"), cwd = temp("linked-project-"), shared = temp("linked-resources-");
    writeFiles(shared, { "skill/SKILL.md": "---\ndescription: Shared skill\n---\n", "review.md": "Shared review\n", "team/check.md": "Shared check\n" });
    symlinkSync(".", join(shared, "team", "cycle"), "dir");
    const plugin = join(home, "plugin");
    for (const root of [join(home, ".claude"), join(cwd, ".claude"), join(home, ".codex"), join(cwd, ".codex"), join(home, ".agents"), join(home, ".pi", "agent"), plugin]) {
      const skills = join(root, "skills"); mkdirSync(skills, { recursive: true });
      symlinkSync(join(shared, "skill"), join(skills, "linked"), "dir");
      symlinkSync(join(shared, "missing"), join(skills, "broken"), "dir");
      symlinkSync("cycle", join(skills, "cycle"), "dir");
    }
    for (const commands of [join(home, ".claude", "commands"), join(cwd, ".claude", "commands"), join(home, ".codex", "prompts"), join(plugin, "commands")]) {
      mkdirSync(commands, { recursive: true });
      symlinkSync(join(shared, "review.md"), join(commands, "review.md"));
      symlinkSync(join(shared, "missing.md"), join(commands, "broken.md"));
      symlinkSync("cycle.md", join(commands, "cycle.md"));
      symlinkSync(join(shared, "team"), join(commands, "team"), "dir");
      symlinkSync(join(shared, "team"), join(commands, "alias"), "dir");
      symlinkSync(".", join(commands, "cycle"), "dir");
    }
    writeFiles(home, {
      ".claude/plugins/installed_plugins.json": JSON.stringify({ plugins: { "tools@market": [{ installPath: plugin }] } }),
      ".claude/settings.json": JSON.stringify({ enabledPlugins: { "tools@market": true } }),
    });
    expect(paneCommands("claude", cwd, home).filter((c) => c.source !== "builtin")).toMatchObject([
      { name: "alias:check", description: "Shared check", source: "user" },
      { name: "linked", description: "Shared skill", source: "skill", origin: "user" },
      { name: "review", description: "Shared review", source: "user" },
      { name: "team:check", description: "Shared check", source: "user" },
      { name: "tools:alias:check", description: "Shared check", source: "plugin" },
      { name: "tools:linked", description: "Shared skill", source: "skill", origin: "plugin" },
      { name: "tools:review", description: "Shared review", source: "plugin" },
      { name: "tools:team:check", description: "Shared check", source: "plugin" },
    ]);
    expect(paneCommands("codex", cwd, home, {}, "0.117.0").filter((c) => c.source !== "builtin")).toMatchObject([
      { name: "linked", description: "Shared skill", source: "skill", trigger: "$", origin: "project" },
      { name: "prompts:review", description: "Shared review", source: "user" },
    ]);
    withEnv({ PI_CODING_AGENT_DIR: join(home, ".pi", "agent") }, () => {
      expect(paneCommands("pi", null, home).filter((c) => c.source !== "builtin")).toMatchObject([{ name: "skill:linked", description: "Shared skill", source: "skill", origin: "user" }]);
    });

    const shHome = temp("skills-home-"), shCwd = temp("skills-cwd-");
    const hudPlugin = join(shHome, ".claude", "plugins", "cache", "market", "hud", "1.0.0");
    const offPlugin = join(shHome, ".claude", "plugins", "cache", "market", "off", "1.0.0");
    writeFiles(shHome, {
      ".claude/skills/patina/SKILL.md": "---\nname: patina\ndescription: Rewrite AI prose\n---\n",
      ".claude/skills/notes/README.md": "no SKILL.md: not a skill",
      ".claude/plugins/installed_plugins.json": JSON.stringify({ plugins: { "hud@market": [{ installPath: hudPlugin }], "off@market": [{ installPath: offPlugin }] } }),
      ".claude/settings.json": JSON.stringify({ enabledPlugins: { "hud@market": true, "off@market": false } }),
    });
    writeFiles(hudPlugin, { "skills/setup/SKILL.md": "---\nname: setup\ndescription: Configure the HUD\n---\n", "commands/configure.md": "---\ndescription: Configure options\n---\n" });
    writeFiles(offPlugin, { "skills/hidden/SKILL.md": "---\nname: hidden\n---\n" });
    writeFiles(shCwd, { ".claude/skills/deploy/SKILL.md": "---\ndescription: Ship it\n---\n" });
    expect(paneCommands("claude", shCwd, shHome).filter((c) => c.source === "skill" || c.source === "plugin")).toMatchObject([
      { name: "deploy", description: "Ship it", source: "skill", origin: "project" },
      { name: "hud:configure", description: "Configure options", source: "plugin" },
      { name: "hud:setup", description: "Configure the HUD", source: "skill", origin: "plugin" },
      { name: "patina", description: "Rewrite AI prose", source: "skill", origin: "user" },
    ]);

    const wHome = temp("whole-home-");
    const long = "Builds the docs site, deploys it to a throwaway preview host and posts the address on the pull request it was asked from, then tears the host down once that pull request closes, however long that takes.";
    expect(long.length).toBeGreaterThanOrEqual(200);
    writeFiles(wHome, {
      ".claude/commands/preview.md": `---\ndescription: ${long}\n---\nbody\n`,
      ".claude/skills/patina/SKILL.md": "---\nname: patina\ndescription: >-\n  Rewrites AI prose in the house style.\n  Use when asked to deslop; never on code.\n---\n",
      ".claude/skills/literal/SKILL.md": "---\ndescription: |\n  Line one.\n  Line two.\n---\n",
      ".pi/agent/prompts/review.md": "---\ndescription: >-\n  Review the staged changes\n  one file at a time.\n---\nbody\n",
      ".claude/commands/hint.md": "---\nargument-hint: [system] [--source <path>]\ndescription: With hint\n---\nYou are the front door\n",
      ".claude/commands/colon.md": "---\ndescription: Use when: the user asks\n---\n# Heading\n",
      ".claude/commands/sibling.md": "---\nname: [broken\ndescription: \"Still here\"\n---\nBody line\n",
      ".claude/commands/none.md": "---\nname: [broken\n---\nBody line\n",
      ".claude/commands/hash.md": "---\ndescription: Close issue #102 and its PR\n---\nbody\n",
      ".claude/commands/escaped.md": "---\ndescription: \"Say \\\"hi\\\" first\"\n---\nbody\n",
    });
    const wClaude = paneCommands("claude", null, wHome);
    const descOf = (name: string) => wClaude.find((c) => c.name === name)?.description;
    for (const [name, expected] of [
      ["preview", long], ["patina", "Rewrites AI prose in the house style. Use when asked to deslop; never on code."],
      ["literal", "Line one.\nLine two."], ["hint", "With hint"], ["colon", "Use when: the user asks"],
      ["sibling", "Still here"], ["none", "Body line"], ["hash", "Close issue #102 and its PR"], ["escaped", 'Say "hi" first'],
    ] as const) expect(descOf(name)).toBe(expected);
    expect(paneCommands("pi", null, wHome).find((c) => c.name === "review")?.description).toBe("Review the staged changes one file at a time.");

    const codexHome = temp("codex-home-");
    writeFiles(codexHome, { ".codex/prompts/review.md": "Review the diff\n", ".codex/skills/deepinit/SKILL.md": "---\nname: deepinit\ndescription: Deep codebase initialization\n---\n" });
    expect(paneCommands("codex", null, codexHome, {}, "0.117.0").filter((c) => c.source !== "builtin")).toMatchObject([
      { name: "deepinit", description: "Deep codebase initialization", source: "skill", trigger: "$", origin: "user" },
      { name: "prompts:review", description: "Review the diff", source: "user" },
    ]);

    const crlf = temp("crlf-skill-");
    put(join(crlf, "folder", "SKILL.md"), "---\r\nname: declared-name\r\ndescription: Declared\r\n---\r\nBody\r\n");
    expect(walkSkills(crlf, { depth: "recursive", looseMarkdown: "none", ignoreFiles: false, requireDescription: false }).map(({ name }) => name)).toEqual(["declared-name"]);
  });
});

describe("catalog rows", () => {
  const SCAN = { transport: "scan", verified: false } as const;
  function withSource<T>(source: AgentCommandSource, run: (agent: string) => T): T {
    AGENT_SOURCES["catalog-test-agent"] = source;
    try { return run("catalog-test-agent"); } finally { delete AGENT_SOURCES["catalog-test-agent"]; }
  }

  it("handles shadowing, deduplication by canonical id, provenance, forms, visibility, and version pinning", () => {
    const claudeHome = temp("catalog-claude-");
    skill(join(claudeHome, ".claude", "skills"), "compact", "My compaction");
    expect(paneCommands("claude", null, claudeHome).filter((c) => c.name === "compact").map(({ source, shadows }) => ({ source, shadows }))).toEqual([{ source: "skill", shadows: "builtin" }]);

    const codexHome = temp("catalog-codex-");
    skill(join(codexHome, ".codex", "skills"), "compact", "My compaction");
    expect(paneCommands("codex", null, codexHome).filter((c) => c.name === "compact").map(({ source, trigger, shadows, provenance }) => ({ source, trigger, shadows, transport: provenance?.transport }))).toEqual([
      { source: "builtin", trigger: undefined, shadows: undefined, transport: "static" },
      { source: "skill", trigger: "$", shadows: undefined, transport: "scan" },
    ]);

    const filesRoot = temp("catalog-files-");
    writeFiles(filesRoot, { "a/SKILL.md": "a", "b/SKILL.md": "b" });
    symlinkSync(join(filesRoot, "a"), join(filesRoot, "link"), "dir");
    const row = (d: string): SlashCommand => ({ name: "same", description: d, source: "skill", id: realpathSync(join(filesRoot, d, "SKILL.md")) });
    expect(withSource({ builtins: [], discover: () => [row("a"), row("link"), row("b")] }, (a) => paneCommands(a, null, filesRoot)).map((r) => r.description)).toEqual(["a", "b"]);
    expect(withSource({ builtins: [], discover: () => [{ name: "same", description: "1", source: "skill" }, { name: "same", description: "2", source: "skill" }] }, (a) => paneCommands(a, null, filesRoot)).map((r) => r.description)).toEqual(["1", "2"]);

    const walkHome = temp("catalog-walk-");
    const sharedMd = "---\nname: shared\ndescription: One description\n---\n";
    writeFiles(walkHome, { "r1/a/SKILL.md": sharedMd, "r2/b/SKILL.md": sharedMd });
    mkdirSync(join(walkHome, "r3"), { recursive: true });
    symlinkSync(join(walkHome, "r1", "a"), join(walkHome, "r3", "alias"), "dir");
    const walkAll = () => ["r1", "r2", "r3"].flatMap((r) => walkSkills(join(walkHome, r), { depth: "recursive", looseMarkdown: "none", ignoreFiles: false, requireDescription: true }));
    const aId = realpathSync(join(walkHome, "r1", "a", "SKILL.md")), bId = realpathSync(join(walkHome, "r2", "b", "SKILL.md"));
    expect(walkAll().map(({ name, id }) => [name, id])).toEqual([["shared", aId], ["shared", bId], ["shared", aId]]);
    const origins = ["user", "project", "bundled"] as const;
    const walkedRows = () => walkAll().map((s, i): SlashCommand => ({ name: s.name, description: s.description, source: "skill", origin: origins[i], id: s.id }));
    const listed = (discover: () => SlashCommand[]) => withSource({ builtins: [], discover }, (a) => paneCommands(a, null, walkHome)).map(({ origin, id }) => [origin, id]);
    expect(listed(walkedRows)).toEqual([["user", aId], ["project", bId]]);
    expect(listed(() => { const [f, s, t] = walkedRows(); return [f!, t!, s!]; })).toEqual([["user", aId], ["project", bId]]);

    const piHome = temp("catalog-pi-"), piAgentDir = join(piHome, ".pi", "agent");
    writeFiles(piHome, { ".pi/agent/skills/shared/SKILL.md": sharedMd, "elsewhere/shared.md": sharedMd, ".pi/agent/settings.json": JSON.stringify({ skills: [join(piHome, "elsewhere", "shared.md")] }) });
    expect(paneCommands("pi", null, piHome, { environ: [`PI_CODING_AGENT_DIR=${piAgentDir}`] }).filter((c) => c.name === "skill:shared")).toHaveLength(2);

    const compactSkill = (): SlashCommand[] => [{ name: "compact", description: "Mine", source: "skill", id: "/skills/compact/SKILL.md" }];
    expect(withSource({ builtins: ["compact"], discover: compactSkill }, (a) => paneCommands(a, null, temp("catalog-"))).map(({ source, shadows }) => [source, shadows])).toEqual([["builtin", undefined], ["skill", undefined]]);
    expect(withSource({ builtins: ["compact"], discover: compactSkill, skillsOverrideBuiltins: true }, (a) => paneCommands(a, null, temp("catalog-")))).toEqual([{ name: "compact", description: "Mine", source: "skill", id: "/skills/compact/SKILL.md", shadows: "builtin", forms: [{ match: "bare", interaction: "unknown" }], visibility: "offered", provenance: SCAN }]);

    const provHome = temp("catalog-provenance-");
    writeFiles(provHome, { ".claude/skills/patina/SKILL.md": "---\ndescription: Rewrite prose\n---\n", ".claude/commands/deploy.md": "Deploy\n" });
    const provRows = paneCommands("claude", null, provHome);
    expect(provRows.every((c) => c.provenance !== undefined)).toBe(true);
    expect(provRows.filter((c) => c.source !== "builtin").map(({ name, provenance }) => [name, provenance])).toEqual([["deploy", SCAN], ["patina", SCAN]]);
    expect(provRows.find((c) => c.name === "clear")).toEqual({ name: "clear", description: "Clear the conversation", source: "builtin", forms: [{ match: "bare", interaction: "unknown" }], visibility: "offered", provenance: { transport: "static", verified: false } });

    const visRows = withSource({
      builtins: ["model", "clear"], terminalBound: ["theme"], agentHidden: ["clear"],
      forms: { model: [{ match: "bare", interaction: "dialog", dialog: "model-picker" }, { match: "other", interaction: "none" }] }, discover: () => [],
    }, (a) => paneCommands(a, null, temp("catalog-")));
    expect(visRows.map(({ name, visibility, forms }) => [name, visibility, forms])).toEqual([
      ["clear", "agent-hidden", [{ match: "bare", interaction: "unknown" }]],
      ["model", "offered", [{ match: "bare", interaction: "dialog", dialog: "model-picker" }, { match: "other", interaction: "none" }]],
      ["theme", "terminal", [{ match: "bare", interaction: "unknown" }]],
    ]);

    const pinSource: AgentCommandSource = { builtins: ["clear"], pin: "2.1.0", discover: () => [{ name: "mine", description: "Mine", source: "skill", id: "mine" }] };
    for (const [ver, ok] of [["2.1.301", true], ["2.2.0", false], ["12.1.0", false], [null, false], [undefined, false]] as const) {
      expect(withSource(pinSource, (a) => paneCommands(a, null, temp("catalog-"), {}, ver)).map(({ name, provenance }) => [name, provenance?.verified])).toEqual([["clear", ok], ["mine", false]]);
    }

    const customRow: SlashCommand = { name: "share", description: "Share", source: "builtin", id: "share", forms: [{ match: "bare", interaction: "none" }], visibility: "terminal", provenance: { transport: "static", verified: true } };
    expect(withSource({ builtins: [], discover: () => [customRow, { ...customRow }] }, (a) => paneCommands(a, null, temp("catalog-")))).toEqual([customRow]);
    let seenVer: string | null | undefined = "unset";
    withSource({ builtins: [], discover: (ctx) => { seenVer = ctx.version; return []; } }, (a) => paneCommands(a, null, temp("catalog-"), {}, "0.162.1"));
    expect(seenVer).toBe("0.162.1");
  });
});

describe("pi's slash commands", () => {
  it("lists builtins, user templates/skills, linked files (skipping broken/dir/nested), and withholds untrusted project resources", () => {
    const empty = paneCommands("pi", null, temp("pi-empty-home-"));
    expect(empty.map((c) => c.name)).toContain("compact");
    expect(empty).toContainEqual(expect.objectContaining({ name: "tree", visibility: "terminal", forms: [{ match: "bare", interaction: "terminal" }] }));
    expect(empty).toContainEqual(expect.objectContaining({ name: "quit", description: "Quit pi", source: "builtin" }));
    expect(empty.map((c) => c.name)).not.toContain("sessions");
    expect(empty.every((c) => c.source === "builtin")).toBeTrue();
    expect(paneCommands("pi", temp("pi-cwd-"), temp("pi-home-")).every((c) => c.source === "builtin")).toBeTrue();

    const home = temp("pi-home-"), cwd = temp("pi-project-");
    writeFiles(home, { ".pi/agent/prompts/review.md": "---\ndescription: Review staged git changes\n---\nbody\n", ".pi/agent/prompts/plain.md": "First line wins when there is no frontmatter\n", ".pi/agent/prompts/sub/deep.md": "---\ndescription: a nested one\n---\n" });
    skill(join(home, ".pi", "agent", "skills"), "pdf-tools", "Extract text from PDFs");
    skill(join(home, ".agents", "skills"), "from-agents", "Found under ~/.agents");
    put(join(cwd, ".pi", "prompts", "proj-template.md"), "---\ndescription: a project template\n---\n");
    skill(join(cwd, ".pi", "skills"), "proj-skill", "A project skill");
    const extra = paneCommands("pi", cwd, home).filter((c) => c.source !== "builtin");
    expect(extra).toMatchObject([
      { name: "plain", description: "First line wins when there is no frontmatter", source: "user" },
      { name: "review", description: "Review staged git changes", source: "user" },
      { name: "skill:from-agents", description: "Found under ~/.agents", source: "skill", origin: "user" },
      { name: "skill:pdf-tools", description: "Extract text from PDFs", source: "skill", origin: "user" },
    ]);
    expect(extra.some((c) => c.source === "project")).toBeFalse();

    const symHome = temp("pi-home-"), elsewhere = temp("pi-shared-");
    writeFiles(elsewhere, { "review.md": "---\ndescription: Review staged git changes\n---\nbody\n", "deep.md": "---\ndescription: nested\n---\n" });
    const prompts = join(symHome, ".pi", "agent", "prompts"); mkdirSync(prompts, { recursive: true });
    symlinkSync(join(elsewhere, "review.md"), join(prompts, "review.md"));
    symlinkSync(join(elsewhere, "gone.md"), join(prompts, "broken.md"));
    symlinkSync(elsewhere, join(prompts, "folder.md"));
    symlinkSync(join(elsewhere, "deep.md"), join(prompts, "ok.md"));
    expect(paneCommands("pi", null, symHome).filter((c) => c.source === "user")).toMatchObject([
      { name: "ok", description: "nested", source: "user" },
      { name: "review", description: "Review staged git changes", source: "user" },
    ]);
  });
});

describe.skipIf(process.platform === "win32")("bounded discovery and non-regular files", () => {
  const discoverInChild = (agent: string, args: Record<string, unknown>) => {
    const script = `const { AGENT_SOURCES } = await import(${JSON.stringify(join(import.meta.dir, "skills", "index.ts"))});`
      + `console.log(JSON.stringify(AGENT_SOURCES[${JSON.stringify(agent)}].discover(${JSON.stringify(args)}).map((r) => r.name)));`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 5_000, stdout: "pipe", stderr: "pipe" });
    return { exitCode: child.exitCode, names: child.exitCode === 0 ? JSON.parse(child.stdout.toString()) as string[] : [] };
  };
  const fifo = (path: string) => { mkdirSync(join(path, ".."), { recursive: true }); expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0); };
  const repoIn = (root: string) => { const repo = join(root, "repo"); mkdirSync(join(repo, ".git"), { recursive: true }); mkdirSync(join(repo, ".commandcode"), { recursive: true }); return repo; };

  it("stays bounded on Command Code FIFOs, symlink lattices, deep project trees, and unclosed frontmatter", () => {
    const fifoRepo = repoIn(temp("cmd-settings-fifo-"));
    fifo(join(fifoRepo, ".commandcode", "settings.json"));
    const fifoRes = discoverInChild("cmd", { home: temp("cmd-home-"), cwd: fifoRepo, repoRoot: null, env: null, roots: {}, version: null });
    expect(fifoRes.exitCode).toBe(0); expect(fifoRes.names).toContain("agent-browser");

    const latRepo = repoIn(temp("cmd-lattice-"));
    const level = (root: string, i: number) => join(root, "lattice", `l${i}`);
    for (let i = 0; i <= 20; i++) mkdirSync(level(latRepo, i), { recursive: true });
    for (let i = 0; i < 20; i++) for (const n of ["a", "b"]) symlinkSync(level(latRepo, i + 1), join(level(latRepo, i), n), "dir");
    writeFileSync(join(level(latRepo, 20), "SKILL.md"), "---\nname: deep-skill\ndescription: Deep\n---\n");
    for (const skills of [["./lattice/l0"], Array.from({ length: 1000 }, () => "./lattice/l0")]) {
      writeFileSync(join(latRepo, ".commandcode", "settings.json"), JSON.stringify({ skills }));
      const r = discoverInChild("cmd", { home: temp("cmd-home-"), cwd: latRepo, repoRoot: null, env: null, roots: {}, version: null });
      expect(r.exitCode).toBe(0); expect(r.names).toContain("deep-skill");
    }

    const floodRoot = temp("cmd-flood-");
    for (let i = 0; i <= 14; i++) mkdirSync(level(floodRoot, i), { recursive: true });
    for (let i = 0; i < 14; i++) for (const n of ["a", "b"]) symlinkSync(level(floodRoot, i + 1), join(level(floodRoot, i), n), "dir");
    for (let i = 0; i < 200; i++) symlinkSync(level(floodRoot, 14), join(level(floodRoot, 14), `self${i}`), "dir");
    let cwd = repoIn(floodRoot);
    for (let d = 0; d < 24; d++) {
      mkdirSync(join(cwd, ".commandcode"), { recursive: true });
      symlinkSync(level(floodRoot, 0), join(cwd, ".commandcode", "skills"), "dir");
      symlinkSync(level(floodRoot, 0), join(cwd, ".commandcode", "commands"), "dir");
      cwd = join(cwd, `p${d}`); mkdirSync(cwd, { recursive: true });
    }
    expect(discoverInChild("cmd", { home: temp("cmd-home-"), cwd, repoRoot: null, env: null, roots: {}, version: null }).exitCode).toBe(0);

    const uncHome = temp("cmd-unclosed-");
    for (const n of ["one", "two", "three"]) put(join(uncHome, ".commandcode", "commands", `${n}.md`), `---\n${"\n".repeat(65536)}---\nA normal command body.\n`);
    const unc = discoverInChild("cmd", { home: uncHome, cwd: temp("cmd-cwd-"), repoRoot: null, env: null, roots: {}, version: null });
    expect(unc.exitCode).toBe(0); expect(unc.names).toContain("three");
  });

  it("skips FIFOs named like Codex plugin manifests or OmO project configs", () => {
    const codexHome = temp("codex-fifo-");
    skill(join(codexHome, ".agents", "skills"), "shared", "Shared.");
    fifo(join(codexHome, ".agents", "plugin.json"));
    const codexRes = discoverInChild("codex", { home: codexHome, cwd: null, repoRoot: null, env: null, roots: {}, version: null });
    expect(codexRes.exitCode).toBe(0); expect(codexRes.names).toContain("shared");

    const omoRoot = temp("omo-fifo-"), omoHome = join(omoRoot, "home"), omoCwd = join(omoRoot, "project"), pluginDir = join(omoRoot, "plugin");
    mkdirSync(omoCwd, { recursive: true });
    skill(join(pluginDir, "skills"), "bundled-x", "Bundled.");
    fifo(join(omoRoot, ".omo", "omo.jsonc"));
    const omoRes = discoverInChild("omo", { home: omoHome, cwd: omoCwd, repoRoot: omoCwd, env: null, roots: { pluginDir } });
    expect(omoRes.exitCode).toBe(0); expect(omoRes.names).toContain("skill:bundled-x");
  });
});
