import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { clearFileCache, filesNamed, GIT_LIST_DEADLINE_MS, GIT_LIST_MAX_BYTES, MAX_MARKDOWN_DOCUMENTS, paneDocuments, paneFiles, readMarkdownDocuments, setGitListOptions } from "./files.ts";
import { tempTracker, writeFiles } from "./server-test-helpers.ts";

const dirs = tempTracker();
const inherited = (["GIT_DIR", "GIT_COMMON_DIR", "PATH"] as const).map((name) => [name, process.env[name]] as const);
afterEach(() => {
  clearFileCache();
  setGitListOptions();
  for (const [name, value] of inherited) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  dirs.cleanup();
});

const WALK = ["README.md", "src/api.ts", "src/components/PromptCard.tsx"];
const INERT_ARGV = ["--no-pager", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor="];

function fixture(git = false): string {
  const root = dirs.make("files-search-");
  writeFiles(root, {
    "src/components/PromptCard.tsx": "export {};",
    "src/api.ts": "export {};",
    "README.md": "read me",
    "node_modules/hidden/prompt.ts": "hidden",
    ...(git ? { ".gitignore": "README.md\n" } : {}),
  });
  if (git) gitRun("init", "-q", root);
  return root;
}

const gitRun = (...args: string[]) => expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
const mkfifo = (path: string) => expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);

function fakeGit(script: (folder: string) => string): { git: string; folder: string } {
  const folder = dirs.make("files-fake-git-");
  const git = join(folder, "git");
  writeFileSync(git, `#!/bin/sh\n${script(folder)}\n`);
  chmodSync(git, 0o755);
  return { git, folder };
}

function within<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function heldGit() {
  const { git, folder } = fakeGit((dir) => `printf 'ghost-held\\0'\nsh -c 'exec 3>"$1"; echo $$ >&3; read _ < "$2"' holder "${dir}/life" "${dir}/hold" &\nexit 0`);
  for (const fifo of ["life", "hold"]) mkfifo(join(folder, fifo));
  const watcher = Bun.spawn(["cat", join(folder, "life")], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const ready = Promise.withResolvers<number>(), exited = Promise.withResolvers<void>();
  let pid: number | undefined, running = true;
  ready.promise.catch(() => undefined);
  void (async () => {
    const reader = watcher.stdout.getReader(), decoder = new TextDecoder();
    let text = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      text += decoder.decode(chunk.value, { stream: true });
      if (pid === undefined && text.includes("\n")) { pid = Number(text.slice(0, text.indexOf("\n"))); ready.resolve(pid); }
    }
    running = false;
    ready.reject(new Error("the holder ended before it was ready"));
    exited.resolve();
  })();
  return {
    git, ready: ready.promise, holding: () => running,
    async end(): Promise<void> {
      if (pid === undefined) watcher.kill("SIGKILL"); else process.kill(pid, "SIGKILL");
      await within(exited.promise, 5_000, "the holder's exit");
      await within(watcher.exited, 5_000, "the FIFO watcher's exit");
    },
  };
}

describe("paneFiles", () => {
  it("walks non-git trees, clamps limits, honors git ignores and nested cwds, and preserves Unicode/newline names", async () => {
    const plain = fixture();
    expect(await paneFiles(plain, "prompt", 20)).toEqual(["src/components/PromptCard.tsx"]);
    expect(await paneFiles(plain, "sat", 20)).toContain("src/api.ts");
    expect(await paneFiles(plain, "", 2)).toHaveLength(2);
    expect(await paneFiles(plain, "", 0)).toHaveLength(3);
    expect(await paneFiles(plain, "", 1)).toHaveLength(1);
    const nfd = "문서.md".normalize("NFD");
    writeFileSync(join(plain, nfd), "fixture");
    clearFileCache();
    expect(await paneFiles(plain, "문서".normalize("NFC"))).toContain(nfd);

    const repo = fixture(true);
    const files = await paneFiles(repo, "", 100);
    expect(files).toContain("src/api.ts");
    expect(files).not.toContain("README.md");
    for (const name of ["설계 문서.md", "line\nbreak.txt"]) writeFileSync(join(repo, name), "fixture");
    clearFileCache();
    const withSpecial = await paneFiles(repo, "", 100);
    expect(withSpecial).toContain("설계 문서.md");
    expect(withSpecial).toContain("line\nbreak.txt");

    const nested = fixture();
    gitRun("init", "-q", nested);
    writeFiles(nested, { ".gitignore": "src/secret.txt\n", "src/secret.txt": "private" });
    expect(await paneFiles(join(nested, "src"), "", 100)).toEqual(["api.ts", "components/PromptCard.tsx"]);
  });

  it("preserves ASCII matches and scores for decomposed Unicode names", async () => {
    const root = dirs.make("files-unicode-search-");
    writeFiles(root, Object.fromEntries([
      "abc/x.md", "café.txt".normalize("NFD"), "docs/readme.md", "ée/x.md", "éé/x.md".normalize("NFD"),
      "src/main.ts", "x.md", "메모.md", "문서.md".normalize("NFD"),
    ].map((name) => [name, "fixture"])));
    expect(await paneFiles(root, "cafe", 100)).toContain("café.txt".normalize("NFD"));
    expect(await paneFiles(root, "x", 100)).toEqual(["x.md", "ée/x.md", "abc/x.md", "éé/x.md".normalize("NFD"), "café.txt".normalize("NFD")]);
    expect(await paneFiles(root, "md", 100)).toEqual(["x.md", "메모.md", "ée/x.md", "abc/x.md", "문서.md".normalize("NFD"), "éé/x.md".normalize("NFD"), "docs/readme.md"]);
  });

  it("keeps files listed after a folder of thousands in the git inventory", async () => {
    const root = dirs.make("files-search-");
    mkdirSync(join(root, "a-data"));
    for (let i = 0; i < 5_100; i++) writeFileSync(join(root, "a-data", `page-${i}.txt`), "");
    writeFiles(root, { "docs/design/11_two-version-design.md": "# design" });
    gitRun("init", "-q", root);
    expect(await paneFiles(root, "two-version", 20)).toEqual(["docs/design/11_two-version-design.md"]);
  });
});

describe("paneDocuments", () => {
  const at = (root: string, path: string, iso: string): void => utimesSync(join(root, path), new Date(iso), new Date(iso));

  it("lists Markdown files newest first, respects gitignore and time limits, and finds notes in crowded folders", async () => {
    const root = fixture();
    writeFiles(root, { "docs/plan.markdown": "# Plan\n", "NOTES.MD": "n", "node_modules/hidden/skipped.md": "x" });
    at(root, "README.md", "2026-11-01T00:00:00.000Z");
    at(root, "docs/plan.markdown", "2026-11-03T00:00:00.000Z");
    at(root, "NOTES.MD", "2026-11-02T00:00:00.000Z");
    expect(await paneDocuments(root)).toEqual({
      root, truncated: false,
      documents: [
        { path: "docs/plan.markdown", size: 7, modified: "2026-11-03T00:00:00.000Z" },
        { path: "NOTES.MD", size: 1, modified: "2026-11-02T00:00:00.000Z" },
        { path: "README.md", size: 7, modified: "2026-11-01T00:00:00.000Z" },
      ],
    });
    expect(readMarkdownDocuments(root, null, 0)).toEqual({ documents: [], cut: true });
    expect(readMarkdownDocuments(root, ["README.md"], 0)).toEqual({ documents: [], cut: true });
    expect(readMarkdownDocuments(root, ["README.md"])).toMatchObject({ documents: [{ path: "README.md" }], cut: false });

    const repo = fixture();
    gitRun("init", "-q", repo);
    writeFiles(repo, { "out/report.md": "built", ".gitignore": "out/\n" });
    expect((await paneDocuments(repo)).documents.map((d) => d.path)).toEqual(["README.md"]);

    const crowded = fixture();
    rmSync(join(crowded, "README.md"));
    for (let i = 0; i < 1_000; i++) writeFileSync(join(crowded, `a${String(i).padStart(4, "0")}.txt`), "");
    writeFileSync(join(crowded, "z-note.md"), "note");
    expect(await paneDocuments(crowded)).toMatchObject({ documents: [{ path: "z-note.md" }], truncated: false });
  });

  it("caps results at MAX_MARKDOWN_DOCUMENTS and finds the newest among thousands in git", async () => {
    const capped = fixture();
    rmSync(join(capped, "README.md"));
    for (let i = 0; i <= MAX_MARKDOWN_DOCUMENTS; i++) {
      writeFileSync(join(capped, `n${i}.md`), "");
      at(capped, `n${i}.md`, new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString());
    }
    const listed = await paneDocuments(capped);
    expect([listed.truncated, listed.documents.length, listed.documents[0]!.path]).toEqual([true, MAX_MARKDOWN_DOCUMENTS, `n${MAX_MARKDOWN_DOCUMENTS}.md`]);
    expect(listed.documents.some((d) => d.path === "n0.md")).toBe(false);

    const repo = fixture();
    gitRun("init", "-q", repo);
    mkdirSync(join(repo, "notes"));
    for (let i = 0; i < 2_000; i++) {
      const name = `notes/a${String(i).padStart(5, "0")}.md`;
      writeFileSync(join(repo, name), "");
      at(repo, name, "2026-01-01T00:00:00.000Z");
    }
    writeFileSync(join(repo, "zz-newest.md"), "new");
    at(repo, "README.md", "2026-01-01T00:00:00.000Z");
    at(repo, "zz-newest.md", "2026-11-05T00:00:00.000Z");
    const repoListed = await paneDocuments(repo);
    expect([repoListed.documents[0]!.path, repoListed.truncated]).toEqual(["zz-newest.md", true]);
  });
});

describe("git inventories", () => {
  it("isolates from inherited GIT_DIR/GIT_COMMON_DIR, passes inert argv/env asynchronously, and disables local fsmonitor", async () => {
    const root = fixture(true), foreign = dirs.make("files-foreign-");
    gitRun("init", "-q", foreign);
    writeFileSync(join(foreign, "foreign-only.txt"), "elsewhere");
    gitRun("-C", foreign, "add", "foreign-only.txt");

    const script = `import { filesNamed, paneFiles } from ${JSON.stringify(join(import.meta.dir, "files.ts"))};
      const root = process.env.FILES_ROOT;
      console.log(JSON.stringify({ listed: await paneFiles(root, "", 100), foreign: await filesNamed(root, "foreign-only.txt"), api: await filesNamed(root, "api.ts") }));`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdin: "ignore", stdout: "pipe", stderr: "inherit",
      env: { ...process.env, FILES_ROOT: root, GIT_DIR: join(foreign, ".git"), GIT_WORK_TREE: foreign, GIT_INDEX_FILE: join(foreign, ".git", "index") },
    });
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(exitCode).toBe(0);
    const { listed, foreign: foreignNamed, api } = JSON.parse(output) as { listed: string[]; foreign: string[]; api: string[] };
    expect(listed).toContain("src/api.ts");
    expect(listed).not.toContain("README.md");
    expect(listed).not.toContain("foreign-only.txt");
    expect(foreignNamed).toEqual([]);
    expect(api).toEqual(["src/api.ts"]);

    // Inherited GIT_COMMON_DIR excludes and config
    const buried = "deep/1/2/3/4/5/6/buried.txt";
    writeFiles(root, { [buried]: "deep" });
    writeFiles(foreign, { ".git/info/exclude": "src/api.ts\n", excludes: "buried.txt\n" });
    gitRun("-C", foreign, "config", "core.excludesFile", join(foreign, "excludes"));
    process.env["GIT_COMMON_DIR"] = join(foreign, ".git");
    clearFileCache();
    const commonListed = await paneFiles(root, "", 100);
    expect(commonListed).toContain("src/api.ts");
    expect(commonListed).toContain(buried);
    expect(commonListed).not.toContain("README.md");
    expect(await filesNamed(root, "buried.txt")).toEqual([buried]);
    delete process.env["GIT_COMMON_DIR"];

    // Inert argv/env & async spawn (never spawnSync)
    const r2 = fixture(true);
    process.env["GIT_DIR"] = join(r2, "elsewhere");
    const spawn = spyOn(Bun, "spawn"), spawnSync = spyOn(Bun, "spawnSync");
    try {
      await paneFiles(r2, "", 100);
      await filesNamed(r2, "api.ts");
      const argv = ["git", ...INERT_ARGV, "-C", r2, "ls-files", "-z", "-co", "--exclude-standard"];
      const calls = spawn.mock.calls as unknown as [string[], { stdin?: string; env?: Record<string, string> }][];
      expect(calls).toHaveLength(2);
      for (const [command, options] of calls) {
        expect(command).toEqual(argv);
        expect(options.stdin).toBe("ignore");
        expect(options.env?.["GIT_DIR"]).toBeUndefined();
        expect(options.env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" });
      }
      expect(spawnSync).not.toHaveBeenCalled();
      expect([GIT_LIST_MAX_BYTES, GIT_LIST_DEADLINE_MS]).toEqual([16 * 1024 * 1024, 3_000]);
    } finally { spawn.mockRestore(); spawnSync.mockRestore(); }
    delete process.env["GIT_DIR"];

    // Disables local fsmonitor and ignores `false` executable on PATH
    const r3 = fixture(true);
    gitRun("-C", r3, "add", "src");
    const hook = fakeGit((folder) => `touch "${folder}/ran"\nexit 1`);
    gitRun("-C", r3, "config", "core.fsmonitor", hook.git);
    const config = readFileSync(join(r3, ".git", "config"), "utf8");
    const onPath = dirs.make("files-path-");
    writeFileSync(join(onPath, "false"), `#!/bin/sh\ntouch "${onPath}/ran"\nexit 1\n`);
    chmodSync(join(onPath, "false"), 0o755);
    process.env["PATH"] = `${onPath}${delimiter}${process.env["PATH"] ?? ""}`;
    const files = await paneFiles(r3, "", 100);
    expect(files).toContain("src/components/PromptCard.tsx");
    expect(files).not.toContain("README.md");
    expect(await filesNamed(r3, "PromptCard.tsx")).toEqual(["src/components/PromptCard.tsx"]);
    expect([existsSync(join(hook.folder, "ran")), existsSync(join(onPath, "ran"))]).toEqual([false, false]);
    expect(readFileSync(join(r3, ".git", "config"), "utf8")).toBe(config);
  });

  it("falls back instead of accepting an overflowing or unterminated listing", async () => {
    const root = fixture(), cap = 64, listing = join(dirs.make("files-listing-"), "listing");
    setGitListOptions({ git: fakeGit(() => `exec cat "${listing}"`).git, maxBytes: cap });
    for (const bytes of [cap - 1, cap, cap + 1]) {
      const second = `ghost-${bytes}-`.padEnd(bytes - "ghost-first\0".length - 1, "x");
      writeFileSync(listing, `ghost-first\0${second}\0`);
      expect(readFileSync(listing).byteLength).toBe(bytes);
      clearFileCache();
      const listed = await paneFiles(root, "", 100), named = await filesNamed(root, second);
      if (bytes <= cap) {
        expect(listed).toEqual([second, "ghost-first"].sort());
        expect(named).toEqual([second]);
      } else {
        expect(listed).toEqual(WALK);
        expect(named).toEqual([]);
        expect(await filesNamed(root, "ghost-first")).toEqual([]);
      }
    }

    setGitListOptions({ git: fakeGit(() => `cat "${listing}"\nexit 0`).git });
    for (const output of ["ghost-partial", "ghost-whole\0ghost-partial"]) {
      writeFileSync(listing, output);
      clearFileCache();
      expect(await paneFiles(root, "", 100)).toEqual(WALK);
      expect(await filesNamed(root, "ghost-partial")).toEqual([]);
      expect(await filesNamed(root, "ghost-whole")).toEqual([]);
      expect(await filesNamed(root, "api.ts")).toEqual(["src/api.ts"]);
    }
  });

  it("ends an inventory whose descendant holds stdout", async () => {
    const root = fixture(), deadlineMs = 300;
    const asyncHolder = heldGit();
    setGitListOptions({ git: asyncHolder.git, deadlineMs });
    const gitExit = Promise.withResolvers<number>();
    const spawn = Bun.spawn;
    const spy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
      const proc = spawn(...args);
      void proc.exited.then(gitExit.resolve);
      return proc;
    }) as unknown as typeof Bun.spawn);
    try {
      const started = performance.now(), listed = paneFiles(root, "", 100);
      expect(await within(gitExit.promise, deadlineMs + 1_000, "git's exit")).toBe(0);
      await within(asyncHolder.ready, deadlineMs + 1_000, "the holder's readiness");
      expect(await within(listed, deadlineMs + 1_000, "the async inventory")).toEqual(WALK);
      expect(performance.now() - started).toBeLessThan(deadlineMs + 1_000);
      expect(asyncHolder.holding()).toBe(true);
    } finally { spy.mockRestore(); await asyncHolder.end(); }

    const namedHolder = heldGit();
    setGitListOptions({ git: namedHolder.git, deadlineMs });
    clearFileCache();
    try {
      const started = performance.now();
      expect(await within(filesNamed(root, "ghost-held"), deadlineMs + 1_000, "the name lookup")).toEqual([]);
      expect(performance.now() - started).toBeLessThan(deadlineMs + 1_000);
      await within(namedHolder.ready, 1_000, "the holder's readiness");
      expect(namedHolder.holding()).toBe(true);
    } finally { await namedHolder.end(); }
  });

  it("runs other work while a name lookup waits for a slow git, and drops stale listings across clearFileCache", async () => {
    const root = fixture();
    const { git, folder } = fakeGit((dir) => `read _ < "${dir}/go"\nprintf 'slow-name\\0'`);
    mkfifo(join(folder, "go"));
    setGitListOptions({ git });
    const spawn = spyOn(Bun, "spawn");
    try {
      let answered = false;
      const named = filesNamed(root, "slow-name").finally(() => { answered = true; });
      const again = filesNamed(root, "api.ts");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(answered).toBe(false);
      await within(writeFile(join(folder, "go"), "\n"), 5_000, "git's release");
      expect(await within(named, 5_000, "the name lookup")).toEqual(["slow-name"]);
      expect(await within(again, 5_000, "the second lookup")).toEqual(["src/api.ts"]);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally { spawn.mockRestore(); }

    const r2 = fixture();
    const slow = fakeGit((dir) => `read _ < "${dir}/go"\nprintf 'old-name\\0'`);
    mkfifo(join(slow.folder, "go"));
    const fast = fakeGit(() => `printf 'new-name\\0'`);
    setGitListOptions({ git: slow.git });
    const old = filesNamed(r2, "old-name");
    clearFileCache();
    setGitListOptions({ git: fast.git });
    expect(await within(filesNamed(r2, "new-name"), 5_000, "the new lookup")).toEqual(["new-name"]);
    await within(writeFile(join(slow.folder, "go"), "\n"), 5_000, "the old git's release");
    expect(await within(old, 5_000, "the old lookup")).toEqual(["old-name"]);
    expect(await filesNamed(r2, "old-name")).toEqual([]);
    expect(await filesNamed(r2, "new-name")).toEqual(["new-name"]);
  });
});
