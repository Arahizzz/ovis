import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { awaitBuild, cacheKey, deliver, entriesOf, evict, mayWrite, refreshLock, releaseLock, restore, store, takeLock } from "./build-cache.ts";
import { gitRun, initGitRepo, sha256, tempTracker, writeFiles, writeStub } from "./ci-workflow.test-helpers.ts";

const tracker = tempTracker("ovis-build-cache-");
afterEach(tracker.cleanup);
const temp = (suffix = "") => tracker.temp(suffix);
const git = (root: string, ...args: string[]) => gitRun(root, args);

function checkout(): string {
  return initGitRepo(temp("repo-"), { ".gitignore": "dist/\nnode_modules/\n.env\n*.log\n", "main.ts": "export const a = 1;\n" }, "one").dir;
}
const keyOf = (root: string, env: Record<string, string | undefined> = {}, args: string[] = []): string => {
  const result = cacheKey(root, env, args);
  if (!("key" in result)) throw new Error(`expected a key, got bypass: ${result.bypass}`);
  return result.key;
};

describe("cacheKey", () => {
  it("hashes build inputs deterministically and misses on any env, arg, .env, file, commit, or tag change", () => {
    const root = checkout();
    expect(keyOf(root, { PATH: "/a", HOME: "/x" })).toBe(keyOf(root, { PATH: "/b" }));
    const base = keyOf(root);
    const keys = new Set([base]);
    const changed = (k: string) => { expect(keys.has(k)).toBe(false); keys.add(k); };
    for (const [env, args] of [[{ VITE_FLAG: "1" }, []], [{ HERDR_TEST_HOOKS: "1" }, []], [{ NODE_ENV: "development" }, []], [{}, ["--mode", "shell"]]] as const) changed(keyOf(root, env, [...args]));
    writeFileSync(join(root, ".env"), "VITE_A=1\n"); changed(keyOf(root));
    writeFileSync(join(root, ".env"), "VITE_A=2\n"); changed(keyOf(root));
    rmSync(join(root, ".env")); expect(keyOf(root)).toBe(base);
    writeFileSync(join(root, "main.ts"), "export const a = 2;\n"); git(root, "commit", "-q", "-am", "two"); changed(keyOf(root));
    writeFileSync(join(root, "bun.lock"), "{}\n"); git(root, "add", "bun.lock"); git(root, "commit", "-q", "-m", "lock"); changed(keyOf(root));
    git(root, "commit", "-q", "--allow-empty", "-m", "empty"); changed(keyOf(root));
    git(root, "tag", "beta/v0.1.0-beta.1"); changed(keyOf(root));
  });

  it("bypasses on dirty trees, non-PR/main Actions runs, variable .env, ignored build inputs, tracked links, and non-git dirs", () => {
    const root = checkout();
    writeFileSync(join(root, "main.ts"), "export const a = 3;\n");
    expect(cacheKey(root, {}, [])).toEqual({ bypass: "the checkout has uncommitted changes" });
    git(root, "checkout", "-q", "--", "main.ts");
    writeFileSync(join(root, "new.ts"), "export {};\n");
    expect(cacheKey(root, {}, [])).toEqual({ bypass: "the checkout has uncommitted changes" });
    rmSync(join(root, "new.ts")); git(root, "add", "-A");
    expect("key" in cacheKey(root, {}, [])).toBe(true);

    expect("key" in cacheKey(root, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" }, [])).toBe(true);
    expect("key" in cacheKey(root, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, [])).toBe(true);
    for (const [event, ref] of [["push", "refs/tags/v1.0.0"], ["push", "refs/heads/other"], ["workflow_dispatch", "refs/heads/main"], ["pull_request_target", ""], [undefined, ""]] as const) {
      expect(cacheKey(root, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_REF: ref }, [])).toEqual({ bypass: "only pull request runs and pushes to main use it" });
    }

    writeFileSync(join(root, ".env"), "VITE_A=$HOME\n");
    expect(cacheKey(root, {}, [])).toEqual({ bypass: ".env refers to other variables" });
    rmSync(join(root, ".env"));

    writeFiles(root, { "public/extra.log": "copied into dist/ by Vite" });
    expect(cacheKey(root, {}, [])).toEqual({ bypass: "ignored files where the build reads" });
    rmSync(join(root, "public/extra.log"));
    writeFileSync(join(root, "top.log"), "not read by the build");
    expect("key" in cacheKey(root, {}, [])).toBe(true);
    writeFiles(root, { "public/dist/x.d.ts": "" });
    expect(cacheKey(root, {}, [])).toEqual({ bypass: "ignored files where the build reads" });
    rmSync(join(root, "public/dist"), { recursive: true });
    writeFiles(root, { "shared/vendor/x/a.ts": "export {};\n" });
    git(root, "add", "-f", "shared/vendor/x/a.ts"); git(root, "commit", "-q", "-m", "vendor");
    writeFiles(root, { "shared/vendor/x/dist/a.d.ts": "", "shared/vendor/x/dist/a.d.ts.map": "", "shared/vendor/x/dist/tsconfig.tsbuildinfo": "" });
    expect("key" in cacheKey(root, {}, [])).toBe(true);
    writeFileSync(join(root, "shared/vendor/x/dist/a.js"), "");
    expect(cacheKey(root, {}, [])).toEqual({ bypass: "ignored files where the build reads" });

    const linked = checkout();
    mkdirSync(join(linked, "src"));
    symlinkSync("/etc/hostname", join(linked, "src/link"));
    git(linked, "add", "src/link"); git(linked, "commit", "-q", "-m", "link");
    expect(cacheKey(linked, {}, [])).toEqual({ bypass: "a tracked link where the build reads" });
    expect(cacheKey(temp("nogit-"), {}, [])).toEqual({ bypass: "no git commit" });
  });
});

describe("store, restore, mayWrite, and locks", () => {
  const dist = (root: string, entries: Record<string, string>): string => {
    const dir = join(root, "dist");
    rmSync(dir, { recursive: true, force: true });
    writeFiles(dir, entries);
    return dir;
  };
  const files = (dir: string): Record<string, string> => Object.fromEntries(
    (readdirSync(dir, { recursive: true }) as string[]).sort().filter((n) => !n.endsWith("assets")).map((n) => [n, readFileSync(join(dir, n), "utf8")]),
  );
  const ageLock = (dir: string, key = "k") => { const old = new Date(Date.now() - 60_000); utimesSync(join(dir, `.lock-${key}`), old, old); };

  it("restores stored trees with 0755 mode, misses partial entries, refuses tampered/linked/.manifest entries, keeps first, evicts LRU, and scopes by run", () => {
    const root = temp("dist-"), cache = join(root, "cache");
    store(cache, "k", dist(root, { "index.html": "<p>", "assets/a.js": "a" }), 1 << 30);
    dist(root, { "stale.js": "old" });
    expect(restore(cache, "k", join(root, "dist"))).toBe(true);
    expect(files(join(root, "dist"))).toEqual({ "assets/a.js": "a", "index.html": "<p>" });
    expect(statSync(join(root, "dist")).mode & 0o777).toBe(0o755);

    writeFiles(join(cache, "half"), { "index.html": "partial" });
    dist(root, { "index.html": "mine" });
    expect([restore(cache, "absent", join(root, "dist")), restore(cache, "half", join(root, "dist"))]).toEqual([false, false]);
    expect(files(join(root, "dist"))).toEqual({ "index.html": "mine" });

    for (const damage of [
      (e: string) => rmSync(join(e, "assets"), { recursive: true }),
      (e: string) => writeFileSync(join(e, "index.html"), "<p>planted"),
      (e: string) => writeFileSync(join(e, "extra.js"), "planted"),
    ]) {
      rmSync(cache, { recursive: true, force: true });
      store(cache, "k", dist(root, { "index.html": "<p>", "assets/a.js": "a" }), 1 << 30);
      damage(join(cache, "k"));
      dist(root, { "index.html": "mine" });
      expect(() => restore(cache, "k", join(root, "dist"))).toThrow("the entry's files do not match its manifest");
      expect(files(join(root, "dist"))).toEqual({ "index.html": "mine" });
    }
    expect(readdirSync(join(root, "node_modules/.cache"))).toEqual([]);

    const linkRoot = temp("link-"), linkCache = join(linkRoot, "cache");
    writeFileSync(join(linkRoot, "secret"), "token");
    mkdirSync(join(linkCache, "k"), { recursive: true });
    symlinkSync(join(linkRoot, "secret"), join(linkCache, "k/leak"));
    writeFileSync(join(linkCache, "k/.manifest"), `${sha256("token")}  ./leak\n`);
    expect(() => restore(linkCache, "k", join(linkRoot, "dist"))).toThrow("./leak is not a file or a directory");
    expect(existsSync(join(linkRoot, "dist"))).toBe(false);

    const outRoot = temp("outbox-"), outbox = join(outRoot, "outbox");
    mkdirSync(outbox);
    deliver(outbox, "k", dist(outRoot, { "index.html": "<p>", "assets/a.js": "a" }), "123", "2");
    expect([readdirSync(outbox).sort(), readFileSync(join(outbox, "k.claim"), "utf8")]).toEqual([["k.claim", "k.tar"], "123 2\n"]);
    expect(spawnSync("tar", ["-tf", join(outbox, "k.tar")], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort()).toEqual(["./", "./assets/", "./assets/a.js", "./index.html"]);

    const ownRoot = temp("own-"), ownCache = join(ownRoot, "cache");
    store(ownCache, "k", dist(ownRoot, { "index.html": "<p>", ".manifest": "the app's own" }), 1 << 30);
    expect([existsSync(join(ownCache, "k")), restore(ownCache, "k", join(ownRoot, "dist"))]).toEqual([false, false]);

    store(ownCache, "k", dist(ownRoot, { "index.html": "first" }), 1 << 30);
    store(ownCache, "k", dist(ownRoot, { "index.html": "second" }), 1 << 30);
    restore(ownCache, "k", join(ownRoot, "dist"));
    expect([files(join(ownRoot, "dist")), readdirSync(ownCache).sort()]).toEqual([{ "index.html": "first" }, ["k"]]);

    const lruRoot = temp("lru-"), lruCache = join(lruRoot, "cache");
    for (const [k, s] of [["old", 1_000], ["mid", 2_000], ["new", 3_000]] as const) {
      store(lruCache, k, dist(lruRoot, { "a.js": "x".repeat(1000) }), 1 << 30);
      utimesSync(join(lruCache, k), new Date(s * 1000), new Date(s * 1000));
    }
    restore(lruCache, "old", join(lruRoot, "dist"));
    evict(lruCache, 2_500);
    expect(readdirSync(lruCache).sort()).toEqual(["new", "old"]);

    expect([entriesOf("/cache", undefined, undefined), entriesOf("/cache", undefined, "7"), entriesOf("/cache", "/outbox", "7"), entriesOf("/cache", "/outbox", "19234567890")])
      .toEqual(["/cache", "/cache", join("/cache", "7"), join("/cache", "19234567890")]);
    for (const run of [undefined, "", "7a", "-7", "../7", "7/8", " 7", "1".repeat(21)]) expect(entriesOf("/cache", "/outbox", run)).toBeNull();

    const runRoot = temp("run-"), runCache = join(runRoot, "cache");
    store(join(runCache, "7"), "k", dist(runRoot, { "index.html": "built by run 7" }), 1 << 30);
    store(join(runCache, "8"), "k", dist(runRoot, { "index.html": "built by run 8" }), 1 << 30);
    const [r7, r8, r9] = ["7", "8", "9"].map((r) => entriesOf(runCache, join(runRoot, "outbox"), r)!) as [string, string, string];
    expect(restore(r7, "k", join(runRoot, "dist"))).toBe(true); expect(files(join(runRoot, "dist"))).toEqual({ "index.html": "built by run 7" });
    expect(restore(r8, "k", join(runRoot, "dist"))).toBe(true); expect(files(join(runRoot, "dist"))).toEqual({ "index.html": "built by run 8" });
    expect([restore(r9, "k", join(runRoot, "dist")), restore(runCache, "k", join(runRoot, "dist"))]).toEqual([false, false]);
  });

  it("checks mayWrite trust rules", () => {
    const event = (pull: unknown) => { const p = join(temp("event-"), "event.json"); writeFileSync(p, JSON.stringify({ pull_request: pull })); return p; };
    const actions = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "owner/repo" };
    const pr = (author: string, actor: string, head = "owner/repo") => ({ ...actions, GITHUB_EVENT_NAME: "pull_request", GITHUB_TRIGGERING_ACTOR: actor, GITHUB_EVENT_PATH: event({ user: { login: author }, head: { repo: { full_name: head } } }) });
    expect([
      mayWrite({}, undefined),
      mayWrite({ ...actions, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, undefined),
      mayWrite({ ...actions, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/other" }, "w"),
      mayWrite(pr("w", "w"), "w"),
      mayWrite(pr("w", "w"), undefined),
      mayWrite(pr("other", "w"), "w"),
      mayWrite(pr("w", "other"), "w"),
      mayWrite(pr("w", "w", "fork/repo"), "w"),
      mayWrite({ ...pr("w", "w"), GITHUB_EVENT_PATH: "/nonexistent" }, "w"),
    ]).toEqual([true, true, false, true, false, false, false, false, false]);
  });

  it("manages lock ownership, stale takeover, errors, wait/release, and deadlines", async () => {
    const relDir = temp("release-");
    const relTok = takeLock(relDir, "k")!;
    writeFiles(join(relDir, ".lock-k/sub"), { f: "" });
    chmodSync(join(relDir, ".lock-k/sub"), 0o000);
    try { expect(() => releaseLock(relDir, "k", relTok)).not.toThrow(); } finally { chmodSync(join(relDir, ".lock-k/sub"), 0o755); }

    const staleDir = temp("stale-");
    takeLock(staleDir, "k"); ageLock(staleDir);
    const t0 = Date.now();
    await awaitBuild(staleDir, "k", 30_000, { lock: join(staleDir, ".lock-k"), staleMs: 30_000 });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(takeLock(staleDir, "k", 30_000)).toBeTruthy();

    const ownDir = temp("owner-");
    const first = takeLock(ownDir, "k")!;
    ageLock(ownDir);
    const second = takeLock(ownDir, "k", 30_000)!;
    expect(second).toBeTruthy(); expect(second).not.toBe(first);
    releaseLock(ownDir, "k", first); expect(existsSync(join(ownDir, ".lock-k"))).toBe(true);
    ageLock(ownDir);
    refreshLock(ownDir, "k", first); expect(statSync(join(ownDir, ".lock-k")).mtimeMs).toBeLessThan(Date.now() - 30_000);
    refreshLock(ownDir, "k", second); expect(statSync(join(ownDir, ".lock-k")).mtimeMs).toBeGreaterThan(Date.now() - 30_000);
    releaseLock(ownDir, "k", second); expect(existsSync(join(ownDir, ".lock-k"))).toBe(false);

    const errDir = temp("lockerr-");
    writeFileSync(join(errDir, "not-a-directory"), "");
    expect(() => takeLock(join(errDir, "not-a-directory"), "k")).toThrow();

    const lockDir = temp("lock-");
    const tok = takeLock(lockDir, "k")!;
    expect([Boolean(tok), takeLock(lockDir, "k"), Boolean(takeLock(lockDir, "other"))]).toEqual([true, null, true]);
    releaseLock(lockDir, "k", tok); expect(takeLock(lockDir, "k")).toBeTruthy();
    ageLock(lockDir); expect(takeLock(lockDir, "k", 30_000)).toBeTruthy();

    const waitRoot = temp("wait-"), waitCache = join(waitRoot, "cache");
    writeFiles(join(waitRoot, "dist"), { "index.html": "built" }); mkdirSync(waitCache);
    takeLock(waitCache, "k");
    const waited = awaitBuild(waitCache, "k", 30_000, { lock: join(waitCache, ".lock-k") }).then(() => existsSync(join(waitCache, "k")));
    store(waitCache, "k", join(waitRoot, "dist"), 1 << 30);
    expect(await waited).toBe(true);

    const nextDir = temp("next-");
    const f1 = takeLock(nextDir, "k")!;
    const wNext = awaitBuild(nextDir, "k", 30_000, { lock: join(nextDir, ".lock-k") });
    releaseLock(nextDir, "k", f1); expect(takeLock(nextDir, "k")).toBeTruthy();
    const sNext = Date.now(); await wNext; expect(Date.now() - sNext).toBeLessThan(3_000);
    mkdirSync(join(nextDir, ".lock-j"));
    const from = Date.now(), early = awaitBuild(nextDir, "j", 1_000, { lock: join(nextDir, ".lock-j") });
    writeFileSync(join(nextDir, ".lock-j/owner"), "its token");
    await early; expect(Date.now() - from).toBeGreaterThanOrEqual(900);

    const giveDir = temp("giveup-");
    const gTok = takeLock(giveDir, "k")!;
    const wGive = awaitBuild(giveDir, "k", 30_000, { lock: join(giveDir, ".lock-k") });
    releaseLock(giveDir, "k", gTok); await wGive;
    takeLock(giveDir, "k");
    const sGive = Date.now(); await awaitBuild(giveDir, "k", 300, { lock: join(giveDir, ".lock-k") });
    expect(Date.now() - sGive).toBeLessThan(10_000);
  });
});

describe("bun scripts/build-cache.ts", () => {
  const script = join(import.meta.dir, "build-cache.ts");
  const promoter = join(import.meta.dir, "self-hosted-runner/build-cache-promote.sh");
  const runsIn = (dir: string) => (existsSync(join(dir, "node_modules/runs")) ? readFileSync(join(dir, "node_modules/runs"), "utf8").length : 0);

  function project() {
    const root = checkout();
    writeStub(join(root, "node_modules/.bin"), "vite", `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync("node_modules/runs", "x");
if (process.env.BUILD_GATE) {
  const gate = require("node:child_process").spawnSync(process.execPath, [process.env.BUILD_GATE, process.env.BUILD_RELEASE, process.env.BUILD_READY], { timeout: 20000, stdio: "inherit" });
  if (gate.status !== 0) process.exit(1);
}
fs.rmSync("dist", { recursive: true, force: true }); fs.mkdirSync("dist");
fs.writeFileSync("dist/index.html", fs.readFileSync("main.ts", "utf8") + (process.env.VITE_FLAG ?? ""));
if (process.env.EDIT_DURING_BUILD) fs.writeFileSync("main.ts", process.env.EDIT_DURING_BUILD);
`);
    return { root, runs: () => runsIn(root) };
  }
  const buildEnv = (cache: string | null, extra: Record<string, string> = {}): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const n of Object.keys(env)) if (n.startsWith("OVIS_BUILD_CACHE_") || ["GITHUB_ACTIONS", "GITHUB_EVENT_NAME", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"].includes(n)) delete env[n];
    Object.assign(env, extra);
    if (cache) env["OVIS_BUILD_CACHE_DIR"] = cache;
    return env;
  };
  const keyFor = (root: string): string => (cacheKey(root, buildEnv(null), []) as { key: string }).key;
  const build = (root: string, cache: string | null, extra: Record<string, string> = {}): string => {
    const r = spawnSync(process.execPath, [script], { cwd: root, env: buildEnv(cache, extra), encoding: "utf8" });
    expect(r.status).toBe(0);
    return readFileSync(join(root, "dist/index.html"), "utf8");
  };
  const clone = (root: string) => {
    const copy = temp("job-");
    git(copy, "clone", "-q", root, ".");
    spawnSync("cp", ["-a", join(root, "node_modules"), copy]);
    return { copy, runs: () => runsIn(copy) };
  };
  const built = (entries: Record<string, string>): string => { const d = temp("built-"); writeFiles(d, entries); return d; };
  const runnerDirs = (suffix: string) => {
    const base = temp(suffix);
    const [cache, outbox, locks] = ["cache", "outbox", "locks"].map((n) => join(base, n)) as [string, string, string];
    for (const d of [cache, outbox, locks]) mkdirSync(d);
    return { base, cache, outbox, locks };
  };

  function launcher(slots: string[], runs: Record<string, { slots: string[]; pull?: boolean }>, late = 0) {
    const base = temp("launcher-");
    const [entries, outboxes, locks, bin, github] = ["entries", "outboxes", "locks", "bin", "github"].map((n) => join(base, n)) as [string, string, string, string, string];
    for (const d of [entries, locks, bin, github, ...slots.map((s) => join(outboxes, s))]) mkdirSync(d, { recursive: true });
    const sha = "5".repeat(40);
    const rid = (slot: string) => 100 + slots.indexOf(slot);
    writeFileSync(join(github, "runners.json"), JSON.stringify({ runners: slots.map((s) => ({ name: s, id: rid(s) })) }));
    for (const [id, run] of Object.entries(runs)) {
      writeFileSync(join(github, `jobs-${id}.json`), JSON.stringify({ jobs: run.slots.map((s) => ({ runner_name: s, status: "in_progress", runner_id: rid(s), started_at: "2026-11-10T12:00:10Z" })) }));
      writeFileSync(join(github, `run-${id}.json`), JSON.stringify(run.pull
        ? { event: "pull_request", head_branch: "feature", head_sha: sha, head_repository: { full_name: "owner/repo" }, triggering_actor: { login: "w" }, pull_requests: [{ number: 5 }] }
        : { event: "push", head_branch: "main", head_repository: { full_name: "owner/repo" } }));
    }
    writeFileSync(join(github, "pull-5.json"), JSON.stringify({ user: { login: "w" }, head: { sha } }));
    writeStub(bin, "gh", `github="\${0%/bin/gh}/github"\n${late > 0 ? `sleep ${late}` : ":"}\necho "$2" >> "$github/asked"
case "$2" in
  repos/owner/repo) echo main; exit 0 ;;
  repos/owner/repo/actions/runners) cat "$github/runners.json"; exit 0 ;;
  repos/owner/repo/actions/runs/*/attempts/*/jobs*) kind=jobs; id="\${2#repos/owner/repo/actions/runs/}"; id="\${id%/attempts/*}" ;;
  repos/owner/repo/actions/runs/*) kind=run; id="\${2#repos/owner/repo/actions/runs/}" ;;
  repos/owner/repo/pulls/*) kind=pull; id="\${2#repos/owner/repo/pulls/}" ;;
  *) kind=none; id=none ;;
esac
file="$github/$kind-$id.json"; [ -f "$file" ] || file="$github/$kind-any.json"
[ -f "$file" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; cat "$file"\n`);
    writeStub(bin, "docker", '[ "$1 $2" = "container inspect" ] || exit 1\nfor slot; do :; done\necho "container-of-$slot true 2026-11-10T12:00:00.5Z"\n');
    return {
      base, entries, outboxes, locks, bin,
      pass: (maxMb = "2048") => spawnSync("bash", [promoter, "owner/repo", base, outboxes, "w", maxMb, ...slots], { encoding: "utf8", env: { ...process.env, PATH: [bin, process.env.PATH].join(":") } }),
      job: (slot: string, run: string, extra: Record<string, string> = {}) => ({ OVIS_BUILD_CACHE_OUTBOX: join(outboxes, slot), OVIS_BUILD_CACHE_LOCKS: locks, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: "1", ...extra }),
      filed: () => readdirSync(entries).sort().flatMap((n) => /^\d+$/.test(n) && lstatSync(join(entries, n)).isDirectory() ? [`${n}/`, ...readdirSync(join(entries, n)).sort().map((k) => `${n}/${k}`)] : [n]),
      asked: () => (existsSync(join(github, "asked")) ? readFileSync(join(github, "asked"), "utf8").split("\n").filter(Boolean) : []),
    };
  }
  async function alongside(procs: { exited: Promise<number>; kill: () => void }[], pass: () => unknown): Promise<void> {
    let ended = false;
    void Promise.all(procs.map((p) => p.exited)).then(() => { ended = true; });
    const deadline = Date.now() + 50_000;
    while (!ended && Date.now() < deadline) { pass(); await Bun.sleep(50); }
    if (!ended) for (const p of procs) p.kill();
  }

  it("builds once per inputs, skips dirty/mid-build edits, and always builds without OVIS_BUILD_CACHE_DIR", () => {
    const { root, runs } = project();
    const cache = join(temp("dir-"), "cache");
    expect([build(root, cache), runs()]).toEqual(["export const a = 1;\n", 1]);
    rmSync(join(root, "dist"), { recursive: true });
    expect([build(root, cache), runs()]).toEqual(["export const a = 1;\n", 1]);
    expect([build(root, cache, { VITE_FLAG: "!" }), runs()]).toEqual(["export const a = 1;\n!", 2]);
    writeFileSync(join(root, "main.ts"), "export const a = 2;\n");
    expect([build(root, cache), runs()]).toEqual(["export const a = 2;\n", 3]);
    git(root, "commit", "-q", "-am", "two");
    expect([build(root, cache), runs()]).toEqual(["export const a = 2;\n", 4]);
    expect([build(root, cache), runs()]).toEqual(["export const a = 2;\n", 4]);

    const edit = project(), editCache = join(temp("dir-"), "cache");
    expect(build(edit.root, editCache, { EDIT_DURING_BUILD: "export const a = 9;\n" })).toBe("export const a = 1;\n");
    git(edit.root, "checkout", "-q", "--", "main.ts");
    expect(existsSync(editCache) ? readdirSync(editCache) : []).toEqual([]);
    build(edit.root, editCache); expect(edit.runs()).toBe(2);

    const noCache = project();
    build(noCache.root, null); build(noCache.root, null);
    expect(noCache.runs()).toBe(2);
  }, 60_000);

  it("builds a commit once when jobs start together, including contender race (#4159)", async () => {
    const { root, runs } = project();
    const cache = join(temp("dir-"), "cache");
    const jobs = [0, 1, 2, 3].map(() => { const j = clone(root); return { ...j, proc: Bun.spawn([process.execPath, script], { cwd: j.copy, env: buildEnv(cache), stdout: "pipe", stderr: "pipe" }) }; });
    for (const { proc } of jobs) expect(await proc.exited).toBe(0);
    expect(jobs.map((j) => j.runs()).reduce((a, b) => a + b, 0)).toBe(1);
    for (const { copy } of jobs) expect(readFileSync(join(copy, "dist/index.html"), "utf8")).toBe("export const a = 1;\n");
    expect([readdirSync(cache).filter((n) => n.startsWith(".lock-")), runs()]).toEqual([[], 0]);

    const race = project(), contender = clone(race.root), gates = temp("gates-"), raceCache = join(gates, "cache");
    const [gate, preload, firstReady, firstRelease, secondReady, secondRelease] = ["gate.ts", "contender.cjs", "first-ready", "first-release", "second-ready", "second-release"].map((n) => join(gates, n)) as [string, string, string, string, string, string];
    writeFileSync(gate, `import { existsSync, watch, writeFileSync } from "node:fs"; import { dirname } from "node:path";
const [, , release, ready] = process.argv; if (ready) writeFileSync(ready, "");
await new Promise((r) => { const w = watch(dirname(release), check); function check() { if (!existsSync(release)) return; w.close(); r(); } check(); });`);
    writeFileSync(preload, `const fs = require("node:fs"), { basename } = require("node:path"), mkdir = fs.mkdirSync; let n = 0;
fs.mkdirSync = (p, ...a) => { if (basename(p).startsWith(".lock-") && ++n === 2) {
  const g = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(gate)}, ${JSON.stringify(secondRelease)}, ${JSON.stringify(secondReady)}], { timeout: 20000, stdio: "inherit" });
  if (g.status !== 0) process.exit(1);
} return mkdir(p, ...a); }; require("node:module").syncBuiltinESMExports();`);
    const waitFor = async (p: string) => expect(await Bun.spawn([process.execPath, gate, p], { env: process.env, timeout: 15_000 }).exited, p).toBe(0);
    const first = Bun.spawn([process.execPath, script], { cwd: race.root, env: buildEnv(raceCache, { BUILD_GATE: gate, BUILD_RELEASE: firstRelease, BUILD_READY: firstReady }), stdout: "pipe", stderr: "inherit", timeout: 30_000 });
    let second: typeof first | undefined;
    try {
      await waitFor(firstReady);
      second = Bun.spawn([process.execPath, "--preload", preload, script], { cwd: contender.copy, env: buildEnv(raceCache, { OVIS_BUILD_CACHE_WAIT_SECONDS: "0" }), stdout: "pipe", stderr: "inherit", timeout: 30_000 });
      await waitFor(secondReady);
      writeFileSync(firstRelease, ""); expect(await first.exited, await new Response(first.stdout).text()).toBe(0);
      writeFileSync(secondRelease, ""); expect(await second.exited, await new Response(second.stdout).text()).toBe(0);
      expect([[race.runs(), contender.runs()], readFileSync(join(contender.copy, "dist/index.html"), "utf8")]).toEqual([[1, 0], "export const a = 1;\n"]);
    } finally {
      writeFileSync(firstRelease, ""); writeFileSync(secondRelease, "");
      await Promise.all([first.exited, second?.exited]);
    }
  }, 60_000);

  it("writes only outbox on the runner, ignores planted lock symlinks, skips waits on untrusted runs, and stops on judged verdict", async () => {
    const p1 = project(), d1 = runnerDirs("runner-");
    chmodSync(d1.cache, 0o555);
    try { expect(build(p1.root, d1.cache, { OVIS_BUILD_CACHE_OUTBOX: d1.outbox, OVIS_BUILD_CACHE_LOCKS: d1.locks, OVIS_BUILD_CACHE_PROMOTE_SECONDS: "0", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1" })).toBe("export const a = 1;\n"); }
    finally { chmodSync(d1.cache, 0o755); }
    expect([p1.runs(), readdirSync(d1.cache), readdirSync(d1.outbox).map((n) => n.replace(/^[0-9a-f]{64}/, "<key>")).sort(), readdirSync(d1.locks)]).toEqual([1, [], ["<key>.claim", "<key>.tar"], []]);

    const p2 = project(), d2 = runnerDirs("planted-"), k2 = keyFor(p2.root);
    store(join(d2.cache, "7"), k2, built({ "index.html": "export const a = 1;\n" }), 1 << 30);
    const victim = join(d2.base, "victim.ts");
    writeFileSync(victim, "process.exit(1);\n"); symlinkSync(victim, join(d2.locks, `used-${k2}`));
    expect(build(p2.root, d2.cache, { OVIS_BUILD_CACHE_OUTBOX: d2.outbox, OVIS_BUILD_CACHE_LOCKS: d2.locks, GITHUB_RUN_ID: "7" })).toBe("export const a = 1;\n");
    expect([readFileSync(victim, "utf8"), readdirSync(d2.outbox)]).toEqual(["process.exit(1);\n", [`used-${k2}`]]);

    const p3 = project(), d3 = runnerDirs("untrusted-");
    mkdirSync(join(d3.locks, `.lock-${keyFor(p3.root)}-7`));
    const t0 = Date.now();
    expect(build(p3.root, d3.cache, { OVIS_BUILD_CACHE_OUTBOX: d3.outbox, OVIS_BUILD_CACHE_LOCKS: d3.locks, OVIS_BUILD_CACHE_WRITER: "w", GITHUB_RUN_ID: "7", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_TRIGGERING_ACTOR: "other" })).toBe("export const a = 1;\n");
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect([p3.runs(), readdirSync(d3.outbox)]).toEqual([1, []]);

    const p4 = project(), d4 = runnerDirs("refused-");
    const job = Bun.spawn([process.execPath, script], { cwd: p4.root, env: buildEnv(d4.cache, { OVIS_BUILD_CACHE_OUTBOX: d4.outbox, OVIS_BUILD_CACHE_LOCKS: d4.locks, OVIS_BUILD_CACHE_PROMOTE_SECONDS: "120", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1" }), stdout: "pipe", stderr: "pipe" });
    const claimed = () => readdirSync(d4.outbox).find((n) => n.endsWith(".claim"));
    const deadline = Date.now() + 30_000;
    while (!claimed() && Date.now() < deadline) await Bun.sleep(25);
    const k4 = claimed()!.slice(0, -".claim".length);
    for (const n of readdirSync(d4.outbox)) rmSync(join(d4.outbox, n));
    mkdirSync(join(d4.outbox, `judged-${k4}`));
    const refusedAt = Date.now();
    expect(await job.exited).toBe(0);
    expect(Date.now() - refusedAt).toBeLessThan(10_000);
    expect(await new Response(job.stdout).text()).toContain("was not taken in");
    expect(readdirSync(d4.locks)).toEqual([]);
  }, 60_000);

  it("coordinates concurrent runner jobs with launcher promotion, per-run isolation, and flat-entry compatibility", async () => {
    const runGroup = async (slots: string[], preFlat: boolean) => {
      const { root, runs } = project(), key = keyFor(root), runner = launcher(slots, { "7": { slots } }, 0.5);
      if (preFlat) store(runner.entries, key, built({ "index.html": "filed by the key alone" }), 1 << 30);
      const jobs = slots.map((s) => { const j = clone(root); return { ...j, proc: Bun.spawn([process.execPath, script], { cwd: j.copy, env: buildEnv(runner.entries, runner.job(s, "7", { OVIS_BUILD_CACHE_PROMOTE_SECONDS: "30" })), stdout: "pipe", stderr: "pipe" }) }; });
      await alongside(jobs.map(({ proc }) => proc), () => runner.pass());
      for (const { proc } of jobs) expect(await proc.exited).toBe(0);
      expect(jobs.map((j) => j.runs()).reduce((a, b) => a + b, 0)).toBe(1);
      for (const { copy } of jobs) expect(readFileSync(join(copy, "dist/index.html"), "utf8")).toBe("export const a = 1;\n");
      expect([runner.filed().sort(), runs()]).toEqual([["7/", `7/${key}`].sort(), 0]);
    };
    await runGroup(["s1", "s2", "s3", "s4"], false);
    await runGroup(["s1", "s2", "s3"], true);

    // old launcher still filing flat: jobs build without waiting out the budget
    const { root } = project(), key = keyFor(root), flatRunner = launcher(["s1", "s2"], {});
    store(flatRunner.entries, key, built({ "index.html": "filed by the key alone" }), 1 << 30);
    const waits = { OVIS_BUILD_CACHE_PROMOTE_SECONDS: "300", OVIS_BUILD_CACHE_WAIT_SECONDS: "300" };
    const flatJobs = ["s1", "s2"].map((s) => { const j = clone(root); return { ...j, proc: Bun.spawn([process.execPath, script], { cwd: j.copy, env: buildEnv(flatRunner.entries, flatRunner.job(s, "7", waits)), stdout: "pipe", stderr: "pipe" }) }; });
    const started = Date.now();
    await alongside(flatJobs.map(({ proc }) => proc), () => {
      for (const s of ["s1", "s2"]) {
        const ob = join(flatRunner.outboxes, s);
        if (!existsSync(join(ob, `${key}.claim`))) continue;
        for (const n of [`${key}.claim`, `${key}.tar`]) rmSync(join(ob, n), { force: true });
        mkdirSync(join(ob, `judged-${key}`), { recursive: true });
      }
    });
    for (const j of flatJobs) {
      expect([await j.proc.exited, j.runs(), readFileSync(join(j.copy, "dist/index.html"), "utf8")]).toEqual([0, 1, "export const a = 1;\n"]);
      expect(await new Response(j.proc.stdout).text()).toContain("was not filed under this run but by its key alone");
    }
    expect(Date.now() - started).toBeLessThan(45_000);
    expect(readdirSync(flatRunner.locks)).toEqual([]);
  }, 120_000);

  it("isolates per-run entries, invalid run IDs, foreign locks, and PR vs main runs", async () => {
    const { root, runs } = project(), r1 = launcher(["s1"], {}), k1 = keyFor(root);
    store(join(r1.entries, "7"), k1, built({ "index.html": "built by run 7" }), 1 << 30);
    store(join(r1.entries, "8"), k1, built({ "index.html": "built by run 8" }), 1 << 30);
    expect(build(root, r1.entries, r1.job("s1", "7", { OVIS_BUILD_CACHE_PROMOTE_SECONDS: "0" }))).toBe("built by run 7");
    expect(build(root, r1.entries, r1.job("s1", "8", { OVIS_BUILD_CACHE_PROMOTE_SECONDS: "0" }))).toBe("built by run 8");
    expect(runs()).toBe(0);
    expect(build(root, r1.entries, r1.job("s1", "9", { OVIS_BUILD_CACHE_PROMOTE_SECONDS: "0" }))).toBe("export const a = 1;\n");
    expect([runs(), readdirSync(join(r1.outboxes, "s1")).sort()]).toEqual([1, [`${k1}.claim`, `${k1}.tar`, `used-${k1}`]]);

    const pBad = project(), rBad = launcher(["s1"], {}), kBad = keyFor(pBad.root);
    store(join(rBad.entries, "7"), kBad, built({ "index.html": "built by run 7" }), 1 << 30);
    store(rBad.entries, kBad, built({ "index.html": "filed by the key alone" }), 1 << 30);
    for (const run of [undefined, "", "7/../7", "seven"]) {
      const env = rBad.job("s1", "7");
      if (run === undefined) delete env["GITHUB_RUN_ID"]; else env["GITHUB_RUN_ID"] = run;
      const res = spawnSync(process.execPath, [script], { cwd: pBad.root, env: buildEnv(rBad.entries, env), encoding: "utf8" });
      expect([res.status, res.stdout.includes("build cache: not used (on the runner an entry is read under its run"), readFileSync(join(pBad.root, "dist/index.html"), "utf8")]).toEqual([0, true, "export const a = 1;\n"]);
    }
    expect([pBad.runs(), readdirSync(join(rBad.outboxes, "s1")), readdirSync(rBad.locks)]).toEqual([4, [], []]);

    const pLock = project(), rLock = launcher(["s1"], {}), kLock = keyFor(pLock.root);
    mkdirSync(join(rLock.locks, `.lock-${kLock}-8`)); mkdirSync(join(rLock.locks, `.lock-${kLock}`));
    const lockRes = spawnSync(process.execPath, [script], { cwd: pLock.root, env: buildEnv(rLock.entries, rLock.job("s1", "7", { OVIS_BUILD_CACHE_PROMOTE_SECONDS: "0", OVIS_BUILD_CACHE_WAIT_SECONDS: "300" })), encoding: "utf8", timeout: 20_000 });
    expect([lockRes.status, lockRes.stdout.includes("waiting for it"), pLock.runs(), readdirSync(rLock.locks).sort()]).toEqual([0, false, 1, [`.lock-${kLock}`, `.lock-${kLock}-8`]]);

    // PR build never restored in main's run
    const pMain = project(), kMain = keyFor(pMain.root);
    const rMain = launcher(["s1", "s2", "s3"], { "100": { slots: ["s1"] }, "200": { slots: ["s2", "s3"], pull: true } });
    deliver(join(rMain.outboxes, "s2"), kMain, built({ "index.html": "not main's client" }), "200", "1");
    deliver(join(rMain.outboxes, "s3"), kMain, built({ "index.html": "not main's client" }), "100", "1");
    expect([rMain.pass().status, rMain.filed(), readFileSync(join(rMain.entries, "200", kMain, "index.html"), "utf8")]).toEqual([0, ["200/", `200/${kMain}`], "not main's client"]);
    const first = clone(pMain.root), push = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
    const proc = Bun.spawn([process.execPath, script], { cwd: first.copy, env: buildEnv(rMain.entries, rMain.job("s1", "100", push)), stdout: "pipe", stderr: "pipe" });
    await alongside([proc], () => rMain.pass());
    expect([await proc.exited, first.runs(), readFileSync(join(first.copy, "dist/index.html"), "utf8"), rMain.filed(), readFileSync(join(rMain.entries, "100", kMain, "index.html"), "utf8")])
      .toEqual([0, 1, "export const a = 1;\n", ["100/", `100/${kMain}`, "200/", `200/${kMain}`], "export const a = 1;\n"]);
    const second = clone(pMain.root);
    expect([build(second.copy, rMain.entries, rMain.job("s1", "100", push)), second.runs()]).toEqual(["export const a = 1;\n", 0]);
  }, 60_000);

  it("enforces promoter admission, LRU eviction, read-only cleanup, unremovable flat entries, odd run IDs, and symlinks", async () => {
    const r1 = launcher(["s1", "s2", "s3"], { "100": { slots: ["s1"] } });
    const [mine, theirs, none] = ["a", "b", "c"].map((l) => l.repeat(64)) as [string, string, string];
    deliver(join(r1.outboxes, "s1"), mine, built({ "index.html": "<p>" }), "100", "1");
    deliver(join(r1.outboxes, "s2"), theirs, built({ "index.html": "<p>" }), "100", "1");
    deliver(join(r1.outboxes, "s3"), none, built({ "index.html": "<p>" }), "300", "1");
    expect([r1.pass().status, r1.filed(), readFileSync(join(r1.entries, "100", mine, ".manifest"), "utf8")]).toEqual([0, ["100/", `100/${mine}`], `${sha256("<p>")}  ./index.html\n`]);
    expect([statSync(join(r1.entries, "100")).mode & 0o777, statSync(join(r1.entries, "100", mine)).mode & 0o777]).toEqual([0o755, 0o755]);
    expect(["s1", "s2", "s3"].map((s) => readdirSync(join(r1.outboxes, s)))).toEqual([[`judged-${mine}`], [`judged-${theirs}`], [`judged-${none}`]]);
    const asked = r1.asked().length;
    deliver(join(r1.outboxes, "s1"), mine, built({ "index.html": "another" }), "100", "2");
    expect([r1.pass().status, r1.asked().length, readFileSync(join(r1.entries, "100", mine, "index.html"), "utf8")]).toEqual([0, asked, "<p>"]);

    // legacy flat entry evicted on per-run admission + verdict wakes awaitBuild
    const rFlat = launcher(["s1"], { "7": { slots: ["s1"] } }), kFlat = "a".repeat(64), obFlat = join(rFlat.outboxes, "s1");
    store(rFlat.entries, kFlat, built({ "index.html": "flat" }), 1 << 30);
    deliver(obFlat, kFlat, built({ "index.html": "run 7" }), "7", "1");
    expect([rFlat.pass().status, rFlat.filed()]).toEqual([0, ["7/", `7/${kFlat}`]]);
    const flatDist = join(temp("flat-"), "dist");
    expect([restore(rFlat.entries, kFlat, flatDist), existsSync(flatDist)]).toEqual([false, false]);
    const tFlat = Date.now();
    await awaitBuild(rFlat.entries, kFlat, 300_000, { verdict: join(obFlat, `judged-${kFlat}`) });
    expect(Date.now() - tFlat).toBeLessThan(10_000);

    // LRU across runs + empty run dir removal
    const rLru = launcher(["s1"], { "300": { slots: ["s1"] } });
    const [a, b, c, d, left, fresh] = ["a", "b", "c", "d", "e", "f"].map((l) => l.repeat(64)) as [string, string, string, string, string, string];
    const big = { "a.js": "x".repeat(600_000) };
    for (const [run, k, s] of [["100", a, 1_000], ["250", a, 1_100], ["150", d, 1_200], ["", left, 1_500], ["200", b, 2_000], ["200", c, 2_500]] as const) {
      store(join(rLru.entries, run), k, built(big), 1 << 30);
      utimesSync(join(rLru.entries, run, k), new Date(s * 1000), new Date(s * 1000));
    }
    mkdirSync(join(rLru.base, "used")); writeFileSync(join(rLru.base, "used", b), ""); utimesSync(join(rLru.base, "used", b), new Date(2_100_000), new Date(2_100_000));
    for (const k of [a, left]) writeFileSync(join(rLru.outboxes, "s1", `used-${k}`), "");
    deliver(join(rLru.outboxes, "s1"), fresh, built({ "index.html": "<p>" }), "300", "1");
    expect([rLru.pass("2").status, rLru.filed(), readdirSync(join(rLru.base, "used")), readdirSync(join(rLru.outboxes, "s1"))])
      .toEqual([0, ["100/", `100/${a}`, "200/", `200/${c}`, "250/", `250/${a}`, "300/", `300/${fresh}`], [a], [`judged-${fresh}`]]);

    // read-only dirs in old flat entry and aborted .new- dir
    for (const kind of ["flat", "new"] as const) {
      const rRo = launcher(["s1"], { "9": { slots: ["s1"] } }), kRo = "a".repeat(64);
      const dirRo = kind === "flat" ? (store(rRo.entries, "e".repeat(64), built({ "index.html": "old" }), 1 << 30), join(rRo.entries, "e".repeat(64))) : join(rRo.entries, ".new-abc123");
      writeFiles(join(dirRo, "assets"), { "app.js": "export {};\n" });
      chmodSync(join(dirRo, "assets"), 0o555);
      if (kind === "new") { const old = new Date(Date.now() - 2 * 3_600_000); utimesSync(dirRo, old, old); }
      deliver(join(rRo.outboxes, "s1"), kRo, built({ "index.html": "run 9" }), "9", "1");
      try {
        expect([rRo.pass().status, rRo.filed(), readdirSync(join(rRo.outboxes, "s1"))]).toEqual([0, ["9/", `9/${kRo}`], [`judged-${kRo}`]]);
      } finally { if (existsSync(join(dirRo, "assets"))) chmodSync(join(dirRo, "assets"), 0o755); }
    }

    // unremovable flat entry moved away + logged once; read-only entries/ logged once
    const rMv = launcher(["s1"], {}), kOld = "e".repeat(64);
    store(rMv.entries, kOld, built({ "index.html": "old" }), 1 << 30);
    writeStub(rMv.bin, "rm", 'case "$*" in *.new-gone-*) exit 1 ;; esac\nexec /bin/rm "$@"\n');
    const pMv = [rMv.pass(), rMv.pass(), rMv.pass()];
    expect([pMv.map((p) => p.status), rMv.filed().map((n) => n.replace(/^\.new-gone-.*$/, ".new-gone-*")), pMv.map((p) => p.stderr.split("\n").filter((l) => l.includes("could not")).length)])
      .toEqual([[0, 0, 0], [".new-gone-*"], [1, 0, 0]]);

    const rNoWr = launcher(["s1"], {});
    store(rNoWr.entries, kOld, built({ "index.html": "old" }), 1 << 30);
    chmodSync(rNoWr.entries, 0o555);
    try {
      const pNoWr = [rNoWr.pass(), rNoWr.pass(), rNoWr.pass()];
      expect([pNoWr.map((p) => p.status), pNoWr.map((p) => p.stderr.split("\n").filter((l) => l.includes("could not")).length), rNoWr.filed(), readdirSync(join(rNoWr.entries, kOld))])
        .toEqual([[0, 0, 0], [1, 0, 0], [kOld], []]);
    } finally { chmodSync(rNoWr.entries, 0o755); }

    // odd run IDs refused without asking GitHub
    const odd = ["../escape", "7/../8", "7/", "/7", "-7", "+7", "0x7", "7.0", "7e1", "1".repeat(21), "7 1"];
    const oddSlots = odd.map((_, i) => `s${i}`);
    const rOdd = launcher(oddSlots, { any: { slots: oddSlots } });
    const before = readdirSync(rOdd.base).sort();
    odd.forEach((run, i) => deliver(join(rOdd.outboxes, oddSlots[i]!), String(i).padStart(64, "a"), built({ "index.html": "<p>" }), run, "1"));
    expect([rOdd.pass().status, rOdd.filed(), readdirSync(rOdd.base).sort(), rOdd.asked(), oddSlots.map((s) => readdirSync(join(rOdd.outboxes, s)))])
      .toEqual([0, [], before, [], odd.map((_, i) => [`judged-${String(i).padStart(64, "a")}`])]);

    // symlinked run dir never followed for filing or eviction
    const rSym = launcher(["s1", "s2"], { "7": { slots: ["s1"] }, "8": { slots: ["s2"] } });
    const [kA, kB] = ["a".repeat(64), "b".repeat(64)];
    const outside = join(rSym.base, "outside");
    writeFiles(join(outside, "kept"), { "a.js": "x".repeat(2_000_000) });
    utimesSync(join(outside, "kept"), new Date(1_000_000), new Date(1_000_000));
    symlinkSync(outside, join(rSym.entries, "7"));
    deliver(join(rSym.outboxes, "s1"), kA, built({ "index.html": "for run 7" }), "7", "1");
    deliver(join(rSym.outboxes, "s2"), kB, built({ "index.html": "for run 8" }), "8", "1");
    expect([rSym.pass("1").status, readdirSync(outside), readdirSync(join(outside, "kept")), lstatSync(join(rSym.entries, "7")).isSymbolicLink(), rSym.filed(), readdirSync(join(rSym.outboxes, "s1"))])
      .toEqual([0, ["kept"], ["a.js"], true, ["7", "8/", `8/${kB}`], [`judged-${kA}`]]);
  }, 60_000);
});
