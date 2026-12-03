import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { source } from "./omo.ts";

const temps = tempTracker("omo-catalog-");
afterEach(() => temps.cleanup());

// Names and stable labels copied from the pinned Senpi README/extension registrations and OmO senpi.
const PINNED_OMO_BUILTINS = `settings\tTheme, message delivery, transport, and other preferences
model\tSwitch this session's model; Ctrl+S in the picker, or /model <id> --default, also makes it the startup default
thinking\tSwitch thinking level; Ctrl+S in the picker saves the startup default
scoped-models\tEnable/disable models for Ctrl+P cycling
favorite-models\tManage favorite models for Ctrl+P cycling
export\tExport session to HTML or JSONL file
import\tImport and resume a session from a JSONL file
share\tUpload as private GitHub gist with shareable HTML link
copy\tCopy last assistant message to clipboard
rename\tRename the current session (\`/name\` is an alias)
name\tRename the current session (\`/name\` is an alias)
session\tShow session info (file, ID, messages, tokens, cost)
changelog\tDisplay version history
hotkeys\tShow all keyboard shortcuts
fork\tCreate a new session from a previous user message
clone\tDuplicate the current active branch into a new session
trust\tSave project trust decision for future sessions (restart required)
login\tManage provider credentials
logout\tManage provider credentials
new\tStart a new session
compact\tManually compact context, optional custom instructions
resume\tPick from previous sessions
sessions\tAlias of /resume (browse and resume past sessions)
reload\tReload keybindings, extensions, skills, prompts, themes, and context files
quit\tQuit omo
exit\tQuit omo
tasks\tList session tasks (--all for every session).
dag\tList dag runs, or show one run's wave tree.
doctor\tRun deterministic memory health checks and repair skill frontmatter.
facts\tShow facts-extraction queue/backoff state, or manually retry parked batches.
memory\tView committed memory: HEAD, system bodies, external names, and uncommitted changes; unlock re-checks and removes a stranded git lock.
people\tShow the people roster and relationship graph, one person's record, or ask about them.
search\tSearch past session transcripts and show scored, numbered results.
task-kill\tCancel a session task via selector.
computer\tComputer use (experimental): on, off, status, stop, or resume (stop and resume are user-only)
dream\tRequest a manual multi-conversation memory dream run.
init\tInitialize the memory repository and instruct the agent to create initial memory.
memfs\tInspect and maintain the memory filesystem repository.
memory-repository\tConfigure the push-only mirror remote for the memory repository.
recompile\tRecompile the memory block into the system prompt on the next agent run.
reflect\tRequest a memory reflection run now, optionally scoped and focused.
remember\tPersist text to long-term memory via a memory-tool turn.
sleeptime\tShow the resolved sleeptime memory settings for this identity.
palace\tGenerate the memory palace HTML viewer for the bound identity.
help\tShow usage, keybindings, and all commands
keybindings\tOpen your keybindings.json in $EDITOR and reload it live
history\tSearch prompt history across sessions
files\tShow files read/written/edited in this session
diff\tShow git changes and open in VS Code diff view
lookat\tView and manage the current-session look_at vision model chain.
account\tList and manage credential accounts for any provider.
claude-account\tList and manage Anthropic Subscription accounts.
cursor-account\tList and manage Cursor CLI (OAuth) accounts.
gpt-account\tList and manage ChatGPT Subscription OAuth accounts.
efforts\tShow or set the reasoning effort for the current model
answer\tOpen the pending question
goal\tSet, inspect, pause, resume, or clear the persistent goal
loop\tRepeat a prompt on a fixed interval or a self-paced schedule (e.g. /loop 5m check the deploy)
mcp\tInspect and manage MCP servers.
fallback\tView and manage retry model fallback chains.
reasoning\tShow or toggle reasoning for the current model
rules\tInspect loaded pi-rules.
reload-rules\tReload pi-rules for the current session.
fast\tTurn ChatGPT Subscription fast mode on or off for the current model
todo\tShow or edit the todo list (edit/copy/export/import/append/start/done/drop/rm)
tree\tJump to any point in the session and continue from there
ttsr\tShow TTSR stream-rule status: builtin detectors, user rules, injected rules.
websearch\tShow web search provider status
ir\tImport a CI issue-analysis session from a gist ID, share URL, or issue URL and switch to it
nested-agents\tToggle the nested AGENTS.md context widget and dump cache state.
tui\tShow TUI stats
btw\tAsk a side question in parallel without touching the main session`;

function fixture() {
  const root = temps.make();
  const home = join(root, "home"), cwd = join(root, "project"), pluginDir = join(root, "plugin");
  mkdirSync(join(home, ".omo"), { recursive: true });
  mkdirSync(join(cwd, ".omo"), { recursive: true });
  const addSkill = (dirName: string, frontmatterName = dirName) =>
    writeFiles(pluginDir, { [`skills/${dirName}/SKILL.md`]: `---\nname: ${frontmatterName}\ndescription: fixture\n---\nBody\n` });
  addSkill("bundled-x");
  const discover = (overrides: { cwd?: string; repoRoot?: string; env?: string[] | null } = {}) =>
    source.discover({ home, cwd: overrides.cwd ?? cwd, repoRoot: overrides.repoRoot ?? cwd, env: overrides.env ?? null, roots: { pluginDir } });
  return { root, home, cwd, pluginDir, addSkill, discover };
}

describe("OmO command catalog", () => {
  test("matches pinned builtin names and descriptions exactly", () => {
    const ctx = fixture();
    const expected = PINNED_OMO_BUILTINS.split("\n").map((line) => line.split("\t") as [string, string]).sort(([a], [b]) => a.localeCompare(b));
    const actual = paneCommands("omo", null, ctx.home, { pluginDir: ctx.pluginDir })
      .filter((r) => r.source === "builtin")
      .map((r) => [r.name, r.description] as [string, string]);
    expect(actual).toEqual(expected);
    expect(source.pin).toBe("2026.10.19");
  });

  test("verifies static catalog rows only for the pinned Senpi major and minor", () => {
    const ctx = fixture();
    const matching = paneCommands("omo", null, ctx.home, { pluginDir: ctx.pluginDir }, "2026.10.42");
    const mismatched = paneCommands("omo", null, ctx.home, { pluginDir: ctx.pluginDir }, "2026.11.0");
    const pinnedNames = new Set([...source.builtins, ...(source.terminalBound ?? [])]);
    const pinnedRows = matching.filter((r) => r.source === "builtin" && pinnedNames.has(r.name));
    const extensionRows = matching.filter((r) => r.source === "builtin" && !pinnedNames.has(r.name));
    expect(pinnedRows.length).toBeGreaterThan(0);
    expect(pinnedRows.every((r) => r.provenance?.verified === true)).toBe(true);
    expect(extensionRows.length).toBeGreaterThan(0);
    expect(extensionRows.every((r) => r.provenance?.verified === false)).toBe(true);
    expect(mismatched.filter((r) => r.source === "builtin").every((r) => r.provenance?.verified === false)).toBe(true);
    expect(paneCommands("omo", null, ctx.home, {}, "2026.10.19").find((r) => r.name === "tasks")?.provenance).toEqual({ transport: "static", verified: false });
  });

  test("unions disabled skills from user, project, harness blocks, profiles, and omo.json fallback", () => {
    const ctx = fixture();
    for (const name of ["user-x", "project-x", "senpi-x", "native-x", "profile-x"]) ctx.addSkill(name);
    writeFileSync(join(ctx.home, ".omo", "omo.jsonc"), JSON.stringify({
      disabled_skills: ["user-x"],
      profiles: { selected: { disabled_skills: ["profile-x"] } },
    }));
    writeFileSync(join(ctx.cwd, ".omo", "omo.jsonc"), JSON.stringify({
      disabled_skills: ["bundled-x", "project-x"],
      "[senpi]": { disabled_skills: ["senpi-x"] },
      "[native]": { disabled_skills: ["native-x"] },
    }));
    const rows = ctx.discover({ env: ["OMO_PROFILE=selected"] });
    for (const name of ["bundled-x", "user-x", "project-x", "senpi-x", "native-x", "profile-x"]) {
      expect(rows.some((r) => r.name === `skill:${name}`)).toBe(false);
    }

    const fallback = fixture();
    for (const name of ["user-json-x", "project-json-x"]) fallback.addSkill(name);
    rmSync(join(fallback.home, ".omo", "omo.jsonc"), { force: true });
    rmSync(join(fallback.cwd, ".omo", "omo.jsonc"), { force: true });
    writeFileSync(join(fallback.home, ".omo", "omo.json"), JSON.stringify({ disabled_skills: ["user-json-x"] }));
    writeFileSync(join(fallback.cwd, ".omo", "omo.json"), JSON.stringify({ disabled_skills: ["project-json-x"] }));
    const fallbackRows = fallback.discover();
    expect(fallbackRows.some((r) => r.name === "skill:user-json-x")).toBe(false);
    expect(fallbackRows.some((r) => r.name === "skill:project-json-x")).toBe(false);
  });

  test.each([
    ["OCX_PROFILE", "ocx-x", "selected", (_home: string) => ["OCX_PROFILE=selected"]],
    ["OPENCODE_CONFIG_DIR", "opencode-x", "opencode", (home: string) => [`OPENCODE_CONFIG_DIR=${join(home, ".omo", "profiles", "opencode")}`]],
  ] as const)("selects disabled skills via %s", (_label, skillName, profile, makeEnv) => {
    const ctx = fixture();
    ctx.addSkill(skillName);
    writeFileSync(join(ctx.home, ".omo", "omo.jsonc"), JSON.stringify({ profiles: { [profile]: { disabled_skills: [skillName] } } }));
    expect(ctx.discover({ env: makeEnv(ctx.home) }).some((r) => r.name === `skill:${skillName}`)).toBe(false);
  });

  test.each([
    ["BOM + comments + trailing comma", "bom-x", '\uFEFF{\n  // pinned loader accepts JSONC comments\n  "disabled_skills": ["bom-x",],\n}\n', false],
    ["URL with comment-like text", "url-x", '{"disabled_skills":["url-x"],"url":"https://example.com/*x*/"}', false],
    ["unterminated block comment", "malformed-x", '{"disabled_skills":["malformed-x"]} /* unterminated', true],
    ["comment splitting boolean token", "split-bool-x", '{"disabled_skills":["split-bool-x"],"task":tru/*comment*/e}', true],
    ["comment splitting number token", "split-number-x", '{"disabled_skills":["split-number-x"],"task":1/*comment*/2}', true],
    ["malformed empty object comma", "empty-object-x", '{"disabled_skills":["empty-object-x"],"task":{,}}', true],
    ["malformed empty array comma", "empty-array-x", '{"disabled_skills":["empty-array-x"],"disabled_agents":[,]}', true],
    ["NBSP after comma", "nbsp-x", '{"disabled_skills":["nbsp-x"],\u00a0}', true],
    ["root-level trailing comma", "root-comma-x", '{"disabled_skills":["root-comma-x"]},', true],
    ["trailing non-comment garbage", "garbage-x", '{"disabled_skills":["garbage-x"]} garbage', true],
    ["comment splitting signed number", "signed-x", '{"disabled_skills":["signed-x"],"task":-/*c*/1}', true],
    ["leading-dot number", "leading-dot-x", '{"disabled_skills":["leading-dot-x"],"task":.1}', true],
    ["trailing-dot number", "trailing-dot-x", '{"disabled_skills":["trailing-dot-x"],"task":1.}', true],
  ] as const)("parses JSONC denylist edge case: %s", (_label, skillName, jsonc, expectPresent) => {
    const ctx = fixture();
    ctx.addSkill(skillName);
    writeFileSync(join(ctx.cwd, ".omo", "omo.jsonc"), jsonc);
    expect(ctx.discover().some((r) => r.name === `skill:${skillName}`)).toBe(expectPresent);
  });

  test("reads disabled skills above git boundary and ignores symlinked project .omo dirs or config files", () => {
    const ctx = fixture();
    ctx.addSkill("ancestor-x");
    ctx.addSkill("symlink-x");
    const parent = join(ctx.home, "parent"), repository = join(parent, "repo");
    mkdirSync(join(repository, ".git"), { recursive: true });
    writeFiles(parent, { ".omo/omo.jsonc": JSON.stringify({ disabled_skills: ["ancestor-x"] }) });
    expect(ctx.discover({ cwd: repository, repoRoot: repository }).some((r) => r.name === "skill:ancestor-x")).toBe(false);

    const linkedDirProj = join(ctx.root, "linked-dir-project"), linkedDirTarget = join(ctx.root, "linked-dir-target");
    mkdirSync(linkedDirProj, { recursive: true });
    writeFiles(linkedDirTarget, { ".omo/omo.jsonc": JSON.stringify({ disabled_skills: ["symlink-x"] }) });
    symlinkSync(join(linkedDirTarget, ".omo"), join(linkedDirProj, ".omo"));
    expect(ctx.discover({ cwd: linkedDirProj, repoRoot: linkedDirProj }).some((r) => r.name === "skill:symlink-x")).toBe(true);

    const linkedFileProj = join(ctx.root, "linked-file-project"), linkedFileTarget = join(ctx.root, "linked-file-omo.jsonc");
    mkdirSync(join(linkedFileProj, ".omo"), { recursive: true });
    writeFileSync(linkedFileTarget, JSON.stringify({ disabled_skills: ["symlink-x"] }));
    symlinkSync(linkedFileTarget, join(linkedFileProj, ".omo", "omo.jsonc"));
    expect(ctx.discover({ cwd: linkedFileProj, repoRoot: linkedFileProj }).some((r) => r.name === "skill:symlink-x")).toBe(true);
  });

  test("matches bundled disabled skills by directory name and lists enabled bundled skills and extension commands", () => {
    const ctx = fixture();
    const rows = ctx.discover();
    expect(rows.find((r) => r.name === "skill:bundled-x")).toMatchObject({
      origin: "bundled",
      id: realpathSync(join(ctx.pluginDir, "skills", "bundled-x", "SKILL.md")),
    });
    expect(rows.some((r) => r.name === "tasks" && r.source === "builtin")).toBe(true);

    ctx.addSkill("bundled-x", "different");
    writeFileSync(join(ctx.cwd, ".omo", "omo.jsonc"), JSON.stringify({ disabled_skills: ["bundled-x"] }));
    expect(ctx.discover().some((r) => r.name === "skill:different")).toBe(false);
  });

  test("declares terminal and dialog forms and compiles scanner metadata", () => {
    for (const name of ["tasks", "dag", "btw"]) expect(source.forms?.[name]).toEqual([{ match: "bare", interaction: "terminal" }]);
    expect(source.forms?.model).toEqual([{ match: "bare", interaction: "dialog", dialog: "omo-model" }]);
    for (const name of ["sessions", "share", "trust"]) expect(source.terminalBound).toContain(name);
    for (const name of ["import", "new", "clone", "compact", "export"]) expect(source.terminalBound).not.toContain(name);
    expect(source.forms?.import).toEqual([{ match: "bare", interaction: "unknown" }, { match: "other", interaction: "terminal" }]);
    for (const name of ["rename", "name"]) expect(source.forms?.[name]).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }]);
    const ctx = fixture();
    expect(paneCommands("omo", ctx.cwd, ctx.home, { pluginDir: ctx.pluginDir }).find((r) => r.name === "tasks")).toMatchObject({
      visibility: "terminal",
      provenance: { transport: "static", verified: false },
      forms: [{ match: "bare", interaction: "terminal" }],
    });
  });

  test("lists a skill reached through a symlinked alias root once, identified by its real file", () => {
    const home = temps.make("omo-identity-");
    const skills = join(home, ".omo", "agent", "skills");
    writeFiles(skills, { "aliased/SKILL.md": "---\nname: aliased\ndescription: Aliased skill\n---\n" });
    mkdirSync(join(home, ".agents"), { recursive: true });
    symlinkSync(skills, join(home, ".agents", "skills"), "dir");
    const rows = paneCommands("omo", null, home).filter(({ name }) => name === "skill:aliased");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "skill", origin: "user", id: realpathSync(join(skills, "aliased", "SKILL.md")) });
  });
});
