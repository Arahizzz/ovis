import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { paneCommands } from "../commands.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { typedTerminalCommand } from "../../src/lib/compose.ts";
import { source } from "./cmd.ts";
import { createWalkBudget } from "./walk.ts";

// Command Code 1.84.0 slash commands (+ aliases new/sessions/quit/issue/courses).
const PINNED_SLASH_COMMANDS = [
  "init", "import", "goal", "memory", "resume", "fork", "worktree", "clone", "rename", "name", "rewind",
  "tree", "clear", "theme", "language", "share", "unshare", "taste", "learn-taste", "skills", "agents",
  "design", "mcp", "model", "effort", "connect", "compact", "compact-mode", "config", "context", "ide",
  "terminal-setup", "login", "logout", "learn", "feedback", "trace", "session-file", "copy", "export",
  "changelog", "hotkeys", "todos", "loop", "rc", "plan", "mode", "mode:default", "mode:accept-edits",
  "mode:plan", "plans", "plan-review", "review", "pr-comments", "add-dir", "status", "statusline", "usage",
  "upgrade", "extra", "update", "reload", "mods", "help", "exit",
];

const temps = tempTracker("cmd-skills-");
afterEach(() => temps.cleanup());
const temp = () => temps.make();
const put = (path: string, text: string) => writeFiles(join(path, ".."), { [path.split("/").pop()!]: text });
const skill = (root: string, name: string, description = `${name} skill`): string => {
  writeFiles(root, { [`${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${description}\n---\nBody\n` });
  return join(root, name, "SKILL.md");
};
const settings = (root: string, value: object, local = false) =>
  put(join(root, ".commandcode", local ? "settings.local.json" : "settings.json"), JSON.stringify(value));
const discover = (home: string, cwd: string | null = null) => source.discover({ home, cwd, repoRoot: null, env: null, roots: {} });
const namesOf = (home: string, cwd: string | null = null) => discover(home, cwd).map(({ name }) => name);
const ordinaryIds = (home: string, cwd: string | null = null) => discover(home, cwd).filter(({ name }) => name.startsWith("ordinary-")).map(({ id }) => id).sort();
const repoFixture = (nested?: string) => {
  const home = temp(), repo = join(temp(), "repo");
  put(join(repo, ".git"), "");
  const cwd = nested ? join(repo, nested) : repo;
  if (nested) mkdirSync(cwd, { recursive: true });
  return { home, repo, cwd };
};

describe("Command Code command catalog", () => {
  it.each([
    ["personal", 0, 600], ["project", 0, 600], ["project", 3, 300], ["agents", 5, 100],
  ] as const)("lists all %i ordinary %s skills with cwd %i levels deep", (location, depth, count) => {
    const { home, repo } = repoFixture();
    const cwd = join(repo, ...Array.from({ length: depth }, (_, i) => `level-${i}`));
    mkdirSync(cwd, { recursive: true });
    const dir = location === "personal" ? join(home, ".commandcode/skills") : join(repo, location === "agents" ? ".agents/skills" : ".commandcode/skills");
    const expected = Array.from({ length: count }, (_, i) => realpathSync(skill(dir, `ordinary-${i}`))).sort();
    expect(ordinaryIds(home, cwd)).toEqual(expected);
  });

  it("handles missing configured roots, leftover budget reuse, and missing ancestor command roots", () => {
    const f1 = repoFixture();
    const exp1 = Array.from({ length: 100 }, (_, i) => realpathSync(skill(join(f1.repo, "existing"), `ordinary-${i}`))).sort();
    settings(f1.repo, { skills: [...Array.from({ length: 1022 }, (_, i) => `./missing-${i}`), "./existing"] });
    expect(ordinaryIds(f1.home, f1.repo)).toEqual(exp1);

    const f2 = repoFixture();
    const exp2 = [
      ...Array.from({ length: 3000 }, (_, i) => realpathSync(skill(join(f2.home, ".commandcode/skills"), `ordinary-personal-${i}`))),
      ...Array.from({ length: 900 }, (_, i) => realpathSync(skill(join(f2.repo, ".agents/skills"), `ordinary-project-${i}`))),
    ].sort();
    expect(ordinaryIds(f2.home, f2.repo)).toEqual(exp2);

    const f3 = repoFixture("one/two/three/four/five");
    const exp3 = Array.from({ length: 600 }, (_, i) => {
      const p = join(f3.home, ".commandcode/commands", `ordinary-${i}.md`);
      put(p, "Command");
      return realpathSync(p);
    }).sort();
    expect(ordinaryIds(f3.home, f3.cwd)).toEqual(exp3);
  }, 15000);

  it("enforces skill, command, ancestor, and builtin precedence rules", () => {
    // Project skills ahead of user/agents/configured collisions
    const f1 = repoFixture();
    const winner = skill(join(f1.repo, ".commandcode/skills"), "collision");
    for (const dir of [join(f1.repo, ".agents/skills"), join(f1.home, ".commandcode/skills"), join(f1.home, ".agents/skills"), join(f1.repo, "extra")]) skill(dir, "collision");
    settings(f1.repo, { skills: ["./extra"] });
    expect(discover(f1.home, f1.repo).filter(({ name }) => name === "collision").map(({ id }) => id)).toEqual([realpathSync(winner)]);

    // Command ancestors stop at repo root
    const f2 = repoFixture("src/nested");
    for (const [dir, name] of [[f2.cwd, "near"], [join(f2.repo, "src"), "middle"], [f2.repo, "root"], [join(f2.repo, ".."), "outside"]] as const) {
      put(join(dir, ".commandcode/commands", `${name}.md`), name);
    }
    const n2 = namesOf(f2.home, f2.cwd);
    expect(n2).toEqual(expect.arrayContaining(["near", "middle", "root"]));
    expect(n2).not.toContain("outside");

    // User command beats cwd/root; cwd beats root
    for (const withUser of [false, true]) {
      const f = repoFixture("src");
      put(join(f.repo, ".commandcode/commands/deploy.md"), "Root");
      const local = join(f.cwd, ".commandcode/commands/deploy.md"), user = join(f.home, ".commandcode/commands/deploy.md");
      put(local, "Cwd");
      if (withUser) put(user, "User");
      expect(discover(f.home, f.cwd).filter(({ name }) => name === "deploy").map(({ id }) => id)).toEqual([realpathSync(withUser ? user : local)]);
    }

    // Builtin wins over same-name custom command
    const h = temp();
    put(join(h, ".commandcode/commands/model.md"), "Custom");
    expect(paneCommands("cmd", null, h).filter(({ name }) => name === "model").map(({ source: s }) => s)).toEqual(["builtin"]);
  });

  it.each([
    ["z-a", ["z", "a"], "a"], ["a-z", ["a", "z"], "a"],
    ["ff3a-1f600", ["\uFF3A", "\u{1F600}"], "\uFF3A"], ["1f600-ff3a", ["\u{1F600}", "\uFF3A"], "\uFF3A"],
  ] as const)("keeps the first Node UTF-8 nested component in %s creation order", (_label, order, winner) => {
    const home = temp(), root = join(home, ".commandcode/commands");
    for (const dir of order) put(join(root, dir, "component.md"), dir);
    expect(discover(home).filter(({ name }) => name === "component")).toMatchObject([{ id: realpathSync(join(root, winner, "component.md")), description: `${winner} · ${winner}` }]);
  });

  it("enforces walk budgets across huge roots, aliases, missing probes, shared folders, and cut-short command roots", () => {
    // Huge first configured root still finds personal, project, and remaining configured folders
    const f1 = repoFixture(), folders = Array.from({ length: 10 }, (_, i) => join(f1.repo, `extra-${i}`));
    for (let i = 0; i < 4097; i++) put(join(f1.repo, "extra-0", `${i}.md`), "---\nname: huge\ndescription: Huge\n---\n");
    folders.forEach((folder, i) => skill(folder, `configured-${i}`));
    skill(join(f1.home, ".commandcode/skills"), "personal");
    skill(join(f1.repo, ".commandcode/skills"), "project");
    settings(f1.repo, { skills: folders });
    expect(namesOf(f1.home, f1.repo)).toEqual(expect.arrayContaining(["personal", "project", "huge", ...Array.from({ length: 9 }, (_, i) => `configured-${i + 1}`)]));

    // Personal catalog fits inside reserved half against 512 hostile aliases
    const f2 = repoFixture(), personal = join(f2.home, ".commandcode/skills"), shared = join(f2.repo, "shared");
    for (let i = 0; i < 100; i++) put(join(personal, `personal-${i}.md`), `---\nname: personal-${i}\ndescription: Personal\n---\n`);
    for (let i = 0; i < 16284; i++) put(join(personal, `asset-${i}.dat`), "");
    for (let i = 0; i < 32; i++) put(join(shared, `hostile-${i}.md`), `---\nname: hostile-${i}\ndescription: Hostile\n---\n`);
    const aliases = Array.from({ length: 512 }, (_, i) => `alias-${i}`);
    for (const alias of aliases) symlinkSync(shared, join(f2.repo, alias), "dir");
    settings(f2.repo, { skills: aliases });
    let reads = spyOn(fs, "readdirSync");
    try {
      const rows = discover(f2.home, f2.repo);
      expect(reads.mock.results.reduce((c, r) => c + (r.type === "return" ? r.value.length : 0), 0)).toBe(createWalkBudget().entries);
      expect(rows.filter(({ name }) => name.startsWith("personal-"))).toHaveLength(100);
    } finally { reads.mockRestore(); }

    // 1000 existing aliases bounded
    const f3 = repoFixture(), sh3 = join(f3.repo, "shared"), size = 4096;
    for (let i = 0; i < size; i++) put(join(sh3, `file-${i}`), "");
    const conf3 = Array.from({ length: 1000 }, (_, i) => `alias-${i}`);
    for (const name of conf3) symlinkSync(sh3, join(f3.repo, name), "dir");
    settings(f3.repo, { skills: conf3 });
    reads = spyOn(fs, "readdirSync");
    try {
      discover(f3.home, f3.repo);
      const dirents = reads.mock.results.reduce((c, r) => c + (r.type === "return" ? r.value.length : 0), 0);
      expect(reads.mock.calls.length).toBeGreaterThan(0);
      expect(reads.mock.calls.length).toBeLessThanOrEqual(createWalkBudget().entries / size);
      expect(dirents).toBeLessThanOrEqual(createWalkBudget().entries);
    } finally { reads.mockRestore(); }

    // Missing configured root probes bounded by folders
    const f4 = repoFixture(), conf4 = Array.from({ length: 6000 }, (_, i) => String(i)), paths4 = new Set(conf4.map((n) => join(f4.repo, n)));
    settings(f4.repo, { skills: conf4 });
    const exists = spyOn(fs, "existsSync"), canonical = spyOn(fs, "realpathSync");
    try {
      discover(f4.home, f4.repo);
      const probes = [...exists.mock.calls, ...canonical.mock.calls].filter(([p]) => paths4.has(String(p)));
      expect(probes.length).toBeGreaterThan(0);
      expect(probes.length).toBeLessThanOrEqual(createWalkBudget().folders);
    } finally { exists.mockRestore(); canonical.mockRestore(); }

    // Shared work bound across distinct configured folders
    const h5 = temp(), dirs5 = [join(h5, "extra-a"), join(h5, "extra-b")];
    for (const folder of dirs5) for (let i = 0; i < 2200; i++) put(join(folder, `${i}.md`), `---\nname: skill-${i}\ndescription: Present\n---\n`);
    settings(h5, { skills: dirs5 });
    const opens = spyOn(fs, "openSync");
    try {
      discover(h5);
      const skillReads = opens.mock.calls.filter(([p]) => dirs5.some((d) => String(p).startsWith(`${d}/`)));
      expect(skillReads.some(([p]) => String(p).startsWith(`${dirs5[0]}/`))).toBeTrue();
      expect(skillReads.some(([p]) => String(p).startsWith(`${dirs5[1]}/`))).toBeTrue();
      expect(skillReads.length).toBeLessThanOrEqual(createWalkBudget().reads);
    } finally { opens.mockRestore(); }

    // Reserves personal skills against 4200 hostile roots & protects skills from huge project command root
    const f6 = repoFixture(), personal6 = Array.from({ length: 600 }, (_, i) => `personal-${i}`), hostile6 = join(f6.repo, "hostile");
    for (const name of personal6) skill(join(f6.home, ".commandcode/skills"), name);
    for (let i = 0; i < 64; i++) put(join(hostile6, `file-${i}`), "");
    for (let i = 0; i < 4200; i++) symlinkSync(hostile6, join(f6.repo, String(i)), "dir");
    settings(f6.repo, { skills: Array.from({ length: 4200 }, (_, i) => `./${i}`) });
    expect(namesOf(f6.home, f6.repo).filter((n) => n.startsWith("personal-")).sort()).toEqual(personal6.sort());

    const f7 = repoFixture();
    for (let i = 0; i < 4097; i++) put(join(f7.repo, ".commandcode/commands", `${i}.md`), "Command");
    skill(join(f7.home, ".commandcode/skills"), "personal");
    skill(join(f7.repo, "extra"), "configured");
    settings(f7.repo, { skills: ["./extra"] });
    expect(namesOf(f7.home, f7.repo)).toEqual(expect.arrayContaining(["skill:personal", "skill:configured"]));
  }, 30000);

  it("drops rows shadowed by cut-short command roots (reads and folders bounds)", () => {
    const f1 = repoFixture(), uc1 = join(f1.home, ".commandcode/commands");
    for (let i = 0; i < createWalkBudget().reads; i++) put(join(uc1, `a-${String(i).padStart(4, "0")}.md`), `User ${i}`);
    put(join(uc1, "zdeploy.md"), "User deploy");
    put(join(f1.repo, ".commandcode/commands/zdeploy.md"), "Project deploy");
    skill(join(f1.home, ".commandcode/skills"), "personal");
    const rows = paneCommands("cmd", f1.repo, f1.home), names = rows.map(({ name }) => name);
    expect(rows.filter(({ description }) => description === "Project deploy")).toEqual([]);
    expect(names).not.toContain("zdeploy");
    expect(names).toContain("skill:personal");
    expect(names).not.toContain("personal");
    expect(names).toContain("help");

    const h2 = temp(), uc2 = join(h2, ".commandcode/commands");
    for (let i = 0; i < createWalkBudget().folders; i++) mkdirSync(join(uc2, "a-empty", String(i).padStart(4, "0")), { recursive: true });
    put(join(uc2, "b-skipped/deploy.md"), "Skipped deploy");
    put(join(uc2, "deploy.md"), "Root deploy");
    expect(paneCommands("cmd", null, h2).filter(({ description }) => /(Root|Skipped) deploy$/.test(description))).toEqual([]);
  }, 20000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the catalog when a project command root cannot be read", () => {
    const { home, repo } = repoFixture(), locked = join(repo, ".commandcode/commands");
    put(join(locked, "hidden.md"), "Hidden command");
    put(join(home, ".commandcode/commands/user-command.md"), "User command");
    skill(join(home, ".commandcode/skills"), "personal");
    chmodSync(locked, 0o000);
    try {
      const names = paneCommands("cmd", repo, home).map(({ name }) => name);
      expect(names).toEqual(expect.arrayContaining(["help", "personal", "user-command"]));
      expect(names).not.toContain("hidden");
    } finally { chmodSync(locked, 0o755); }
  });

  it("pins builtins/forms and handles plain-file roots, symlinks, qualification, disabled/relative/local settings, and 64 KiB descriptions", () => {
    // Pinned builtins & forms
    expect(new Set(source.builtins)).toEqual(new Set([...PINNED_SLASH_COMMANDS, "new", "sessions", "quit", "issue", "courses"]));
    expect([new Set(source.builtins).size, source.pin]).toEqual([70, "18.12.3" === source.pin ? "" : "1.84.0"]);
    expect(source.forms?.["compact"]).toEqual([{ match: "bare", interaction: "none" }]);
    expect(source.forms?.["goal"]?.find(({ match }) => match === "bare")?.interaction).toBe("unknown");
    expect(source.forms?.["model"]).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }]);
    expect(source.forms?.["config"]).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "terminal" }]);
    expect(source.forms?.["mode"]).toEqual([{ match: "bare", interaction: "terminal" }, { match: "other", interaction: "none" }]);
    expect(source.forms?.["rc"]?.find(({ match }) => match === "bare")?.interaction).toBe("terminal");
    expect(source.forms?.["plans"]).toContainEqual({ match: "other", interaction: "terminal" });
    expect(source.forms?.["worktree"]).toContainEqual({ match: { sub: "list" }, interaction: "terminal" });
    expect(source.forms?.["rc"]).toContainEqual({ match: { sub: "status" }, interaction: "terminal" });
    expect(source.forms?.["memory"]).toEqual([{ match: "bare", interaction: "terminal" }]);
    for (const name of ["add-dir", "compact-mode", "context", "language"]) expect(source.forms?.[name]?.[0]).toEqual({ match: "bare", interaction: "terminal" });
    expect(source.forms?.["language"]?.[1]).toEqual({ match: "other", interaction: "none" });
    expect(source.forms?.["design"]?.find(({ match }) => match === "bare")?.interaction).toBe("terminal");
    expect(source.forms?.["model"]?.some((f) => typeof f.match === "object" && f.match.sub === "*")).toBe(false);
    expect(source.forms?.["model"]?.some((f) => f.match === "other")).toBe(true);
    const model = paneCommands("cmd", null, temp()).find(({ name }) => name === "model")!;
    expect(model.visibility).not.toBe("terminal");
    expect([typedTerminalCommand([model], "/model"), typedTerminalCommand([model], "/model gpt-5")]).toEqual([model, null]);

    // Plain-file command root
    const fp = repoFixture();
    put(join(fp.repo, ".commandcode/commands"), "Not a directory");
    put(join(fp.home, ".commandcode/commands/user-command.md"), "User command");
    skill(join(fp.home, ".commandcode/skills"), "personal");
    expect(paneCommands("cmd", fp.repo, fp.home).map(({ name }) => name)).toEqual(expect.arrayContaining(["help", "personal", "user-command"]));

    // Primary slash name, builtin qualification, symlink dedupe
    const h1 = temp(), target = skill(join(h1, ".commandcode/skills"), "x");
    skill(join(h1, ".commandcode/skills"), "compact");
    mkdirSync(join(h1, ".agents/skills"), { recursive: true });
    symlinkSync(join(target, ".."), join(h1, ".agents/skills/linked"), "dir");
    const r1 = discover(h1);
    expect(r1.map(({ name }) => name)).toEqual(expect.arrayContaining(["x", "agent-browser"]));
    expect(r1.filter(({ source: s }) => s === "skill").map(({ name }) => name)).toEqual(expect.arrayContaining(["skill:compact", "x", "skill:loop"]));
    expect(source.skillsOverrideBuiltins).not.toBe(true);
    expect(r1.filter(({ name }) => name === "x").map(({ id }) => id)).toEqual([realpathSync(target)]);
    const p1 = paneCommands("cmd", null, h1);
    expect(p1.some(({ name, source: s }) => name === "model" && s === "builtin")).toBe(true);
    expect(p1.find(({ name }) => name === "x")?.id).toBe(realpathSync(target));

    // Nested custom commands & external symlinked commands
    const f2 = repoFixture(), outside = join(temp(), "shared-commands"), linked = join(outside, "deploy.md");
    put(join(f2.home, ".commandcode/commands/frontend/component.md"), "Build a component");
    put(linked, "Shared deploy");
    mkdirSync(join(f2.repo, ".commandcode/commands"), { recursive: true });
    symlinkSync(outside, join(f2.repo, ".commandcode/commands/team"), "dir");
    skill(join(f2.home, ".commandcode/skills"), "deploy");
    const r2 = discover(f2.home, f2.repo);
    expect(r2).toContainEqual(expect.objectContaining({ name: "component", description: "frontend · Build a component" }));
    expect(r2.find(({ name }) => name === "deploy")).toEqual(expect.objectContaining({ source: "project", description: "team · Shared deploy", id: realpathSync(linked) }));
    expect(r2.map(({ name }) => name)).toContain("skill:deploy");

    // Disabled / non-invocable, relative roots, 64 KiB description & loose file, settings.local.json override, case-insensitive qualification
    const f3 = repoFixture("app");
    put(join(f3.home, ".commandcode/skills/hidden/SKILL.md"), "---\nname: hidden\ndescription: hidden\nuser-invocable: false\n---\n");
    skill(join(f3.home, ".commandcode/skills"), "user-disabled");
    settings(f3.home, { disabledSkills: ["user-disabled"] });
    skill(join(f3.repo, ".commandcode/skills"), "project-disabled");
    settings(f3.repo, { disabledSkills: ["project-disabled"] });
    const n3 = namesOf(f3.home, f3.cwd);
    for (const h of ["hidden", "user-disabled", "project-disabled"]) expect(n3).not.toContain(h);

    const f4 = repoFixture("src");
    skill(join(f4.repo, "vendor/skills"), "project-extra");
    skill(join(f4.repo, "team/skills"), "user-extra");
    settings(f4.home, { skills: ["./team/skills"] });
    expect(discover(f4.home, f4.cwd).find(({ name }) => name === "user-extra")?.origin).toBe("user");
    settings(f4.home, { skills: ["./vendor/skills"] });
    expect(namesOf(f4.home, f4.cwd)).toContain("project-extra");
    expect(namesOf(f4.home, f4.cwd)).not.toContain("user-extra");

    const f5 = repoFixture();
    put(join(f5.home, ".commandcode/commands/huge.md"), "x".repeat(2 * 1024 * 1024));
    put(join(f5.repo, "loose.md"), "---\nname: loose\ndescription: Loose\n---\n");
    settings(f5.repo, { skills: ["./loose.md"] });
    const r5 = discover(f5.home, f5.repo);
    expect(r5.find(({ name }) => name === "huge")?.description.length).toBeLessThanOrEqual(64 * 1024);
    expect(r5.map(({ name }) => name)).toContain("agent-browser");

    const f6 = repoFixture("src");
    skill(join(f6.repo, "vendor/base-skills"), "base-extra");
    skill(join(f6.repo, "vendor/local-skills"), "local-extra");
    settings(f6.repo, { skills: ["./vendor/base-skills"] });
    settings(f6.repo, { skills: ["./vendor/local-skills"] }, true);
    expect(namesOf(f6.home, f6.cwd)).toContain("local-extra");
    expect(namesOf(f6.home, f6.cwd)).not.toContain("base-extra");
    settings(f6.repo, { skills: [] }, true);
    expect(namesOf(f6.home, f6.cwd)).not.toContain("local-extra");
    expect(namesOf(f6.home, f6.cwd)).not.toContain("base-extra");

    const h7 = temp();
    put(join(h7, ".commandcode/commands/help.md"), "Custom help");
    put(join(h7, ".commandcode/commands/Deploy.md"), "Deploy this project");
    for (const name of ["new", "help", "deploy"]) skill(join(h7, ".commandcode/skills"), name);
    const n7 = namesOf(h7);
    expect(n7).toEqual(expect.arrayContaining(["skill:new", "skill:help", "Deploy", "skill:deploy"]));
    expect(n7).not.toContain("help");
    expect(n7.filter((n) => n.toLowerCase() === "deploy")).toHaveLength(1);
  });
});
