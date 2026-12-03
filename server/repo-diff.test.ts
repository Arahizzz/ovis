import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parsePatchFiles } from "@pierre/diffs";

import type { ApiError, RepoBranchComparison, RepoDiffFileList, RepoDiffFilePatch, RepoDiffRefs } from "../shared/protocol.ts";
import { DeviceStore } from "./devices.ts";
import { createServer } from "./index.ts";
import { REPO_DIFF_CONTEXT_LINES, REPO_DIFF_MAX_FILES, REPO_DIFF_MAX_LIST_BYTES, REPO_DIFF_MAX_PATCH_BYTES, REPO_DIFF_MAX_REFS, repoDiffFile, repoDiffFiles, repoDiffRefs } from "./repo-diff.ts";
import { tempTracker, withEnv, writeFiles } from "./server-test-helpers.ts";

process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
process.env["GIT_CONFIG_NOSYSTEM"] = "1";

const tracker = tempTracker("herdr-repo-diff-");
const scratch = realpathSync(tracker.make());
afterAll(() => tracker.cleanup());

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}
function updateRefs(cwd: string, commands: string[]): void {
  const result = Bun.spawnSync(["git", "-C", cwd, "update-ref", "--stdin"], { stdin: Buffer.from(`${commands.join("\n")}\n`), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git update-ref --stdin failed: ${result.stderr.toString()}`);
}
function repository(name: string, files?: Record<string, string | Uint8Array>): string {
  const root = join(scratch, name);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  if (files) commitFiles(root, "first", files);
  return root;
}
function commitFiles(cwd: string, msg: string, files: Record<string, string | Uint8Array>): string {
  writeFiles(cwd, files);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", msg);
  return git(cwd, "rev-parse", "HEAD").trim();
}
const query = (values: Record<string, string> = {}) => new URLSearchParams(values);
const lines = (count: number, prefix = "line") => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}\n`).join("");
const parsed = (patch: string | null) => parsePatchFiles(patch ?? "", undefined, true).flatMap((entry) => entry.files);
const expectErr = (p: Promise<unknown>, code: string, status: number) => expect(p).rejects.toMatchObject({ code, status });
const writeScript = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
const UNICODE = "dir with space/ünï 文件.txt";

describe("workspace and staged changes", () => {
  let root: string;
  beforeAll(() => {
    root = repository("changes", {
      "keep.txt": "a\nb\nc\n", "gone.txt": "going\n", "moved-from.txt": lines(12),
      "pic.bin": new Uint8Array([0, 1, 2, 3, 0, 255]), [UNICODE]: "eins\n",
    });
    git(root, "mv", "moved-from.txt", "moved-to.txt");
    writeFiles(root, { "moved-to.txt": lines(12).replace("line 3\n", "line three\n"), "staged-new.txt": "fresh\n" });
    git(root, "add", "moved-to.txt", "staged-new.txt");
    rmSync(join(root, "gone.txt"));
    writeFiles(root, {
      "keep.txt": "a\nB\nc\nd\n", "pic.bin": new Uint8Array([9, 0, 9, 0]), [UNICODE]: "zwei\n",
      "new file.txt": "one\ntwo\n", "blob.bin": new Uint8Array([1, 0, 2, 0]),
    });
  });

  it("lists workspace, subdirectory, and staged changes and produces Pierre-parseable patches", async () => {
    const list = await repoDiffFiles(root, query());
    expect(list.repository).toEqual({ root, branch: "main", head: git(root, "rev-parse", "HEAD").trim(), detached: false, unborn: false });
    expect(list).toMatchObject({ scope: "workspace", base: null, head: null, total: 6, truncated: false, limits: { max_files: REPO_DIFF_MAX_FILES, max_list_bytes: REPO_DIFF_MAX_LIST_BYTES } });
    expect(list.files).toEqual([
      { path: "blob.bin", old_path: null, status: "untracked", additions: null, deletions: null, binary: null },
      { path: UNICODE, old_path: null, status: "modified", additions: 1, deletions: 1, binary: false },
      { path: "gone.txt", old_path: null, status: "deleted", additions: 0, deletions: 1, binary: false },
      { path: "keep.txt", old_path: null, status: "modified", additions: 2, deletions: 1, binary: false },
      { path: "new file.txt", old_path: null, status: "untracked", additions: null, deletions: null, binary: null },
      { path: "pic.bin", old_path: null, status: "modified", additions: null, deletions: null, binary: true },
    ]);

    const sub = await repoDiffFiles(join(root, "dir with space"), query());
    expect(sub.repository.root).toBe(root);
    expect(sub.files.map((f) => f.path)).toContain("keep.txt");

    expect((await repoDiffFiles(root, query({ scope: "staged" }))).files).toEqual([
      { path: "moved-to.txt", old_path: "moved-from.txt", status: "renamed", additions: 1, deletions: 1, binary: false },
      { path: "staged-new.txt", old_path: null, status: "added", additions: 1, deletions: 0, binary: false },
    ]);

    const edit = await repoDiffFile(root, query({ path: "keep.txt" }));
    expect(edit).toMatchObject({ unavailable: null, truncated: false, file: { path: "keep.txt", status: "modified", additions: 2, deletions: 1 }, limits: { max_patch_bytes: REPO_DIFF_MAX_PATCH_BYTES, context_lines: REPO_DIFF_CONTEXT_LINES } });
    expect(edit.patch).toStartWith("diff --git a/keep.txt b/keep.txt\n");
    expect(parsed(edit.patch).map((f) => [f.name, f.type, f.hunks.length])).toEqual([["keep.txt", "change", 1]]);
    expect(parsed((await repoDiffFile(root, query({ path: "gone.txt" }))).patch).map((f) => [f.name, f.type])).toEqual([["gone.txt", "deleted"]]);

    const untracked = await repoDiffFile(root, query({ path: "new file.txt" }));
    expect(untracked.file).toEqual({ path: "new file.txt", old_path: null, status: "untracked", additions: null, deletions: null, binary: false });
    expect(parsed(untracked.patch).map((f) => [f.name, f.type, f.additionLines])).toEqual([["new file.txt", "new", ["one\n", "two\n"]]]);
    expect(parsed((await repoDiffFile(root, query({ scope: "staged", path: "staged-new.txt" }))).patch).map((f) => [f.name, f.type])).toEqual([["staged-new.txt", "new"]]);

    const renamed = await repoDiffFile(root, query({ scope: "staged", path: "moved-to.txt", old_path: "moved-from.txt" }));
    expect(renamed.file).toMatchObject({ status: "renamed", old_path: "moved-from.txt" });
    expect(parsed(renamed.patch).map((f) => [f.name, f.prevName, f.type])).toEqual([["moved-to.txt", "moved-from.txt", "rename-changed"]]);

    const uni = await repoDiffFile(root, query({ path: UNICODE }));
    expect(uni.file.path).toBe(UNICODE);
    expect(uni.patch).toStartWith(`diff --git a/${UNICODE} b/${UNICODE}\n`);
    expect(parsed(uni.patch).map((f) => [f.name, f.deletionLines, f.additionLines])).toEqual([[UNICODE, ["eins\n"], ["zwei\n"]]]);

    for (const path of ["pic.bin", "blob.bin"]) {
      expect(await repoDiffFile(root, query({ path }))).toMatchObject({ patch: null, unavailable: "binary", truncated: false, file: { path, binary: true } });
    }
  });

  it("rejects invalid paths, scopes, revisions, unrelated old_path, and reused rename paths", async () => {
    for (const path of ["", "../outside.txt", "/etc/hosts", "a//b", "dir/../keep.txt", "./keep.txt", "keep.txt\0"]) {
      await expectErr(repoDiffFile(root, query({ path })), "invalid_path", 400);
    }
    await expectErr(repoDiffFile(root, query({ path: "keep.txt", old_path: "../x" })), "invalid_path", 400);
    await expectErr(repoDiffFile(root, query({ path: "keep.txt", old_path: UNICODE })), "invalid_path", 400);
    for (const path of ["staged-new.txt", "*.txt", ":(glob)**", ":/keep.txt"]) {
      await expectErr(repoDiffFile(root, query({ path })), "not_found", 404);
    }
    await expectErr(repoDiffFiles(root, query({ scope: "everything" })), "invalid_scope", 400);
    await expectErr(repoDiffFiles(root, query({ scope: "staged", base: "HEAD" })), "invalid_revision", 400);

    const reused = repository("reused-rename-path", { "old.txt": lines(12) });
    git(reused, "mv", "old.txt", "new.txt");
    writeFileSync(join(reused, "old.txt"), "replacement\n");
    git(reused, "add", ".");
    await expectErr(repoDiffFile(reused, query({ scope: "staged", path: "new.txt", old_path: "old.txt" })), "invalid_path", 400);
    expect(parsed((await repoDiffFile(reused, query({ scope: "staged", path: "new.txt" }))).patch).map((f) => f.name)).toEqual(["new.txt"]);
  });
});

describe("comparing two commits", () => {
  let root: string, first: string, second: string;
  beforeAll(() => {
    root = repository("commits");
    first = commitFiles(root, "first", { "a.txt": "one\n" });
    second = commitFiles(root, "second", { "a.txt": "one\ntwo\n", "b.txt": "new\n" });
    git(root, "tag", "v1", first);
    writeFileSync(join(root, "a.txt"), "dirty\n");
  });

  it("lists/patches commit diffs by hash/ref and rejects bad or missing revisions", async () => {
    for (const revisions of [{ base: "HEAD~1" }, { base: "v1", head: "main" }, { base: first, head: second }] as Record<string, string>[]) {
      const list = await repoDiffFiles(root, query({ scope: "commit", ...revisions }));
      expect(list).toMatchObject({ scope: "commit", base: first, head: second, total: 2, truncated: false });
      expect(list.files.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([["a.txt", "modified", 1, 0], ["b.txt", "added", 1, 0]]);
    }
    const answer = await repoDiffFile(root, query({ scope: "commit", base: first, head: second, path: "a.txt" }));
    expect(answer).toMatchObject({ base: first, head: second, unavailable: null });
    expect(parsed(answer.patch).map((f) => [f.name, f.additionLines.includes("two\n"), f.additionLines.includes("dirty\n")])).toEqual([["a.txt", true, false]]);
    expect((await repoDiffFiles(root, query({ scope: "commit", base: second, head: second }))).files).toEqual([]);

    const marker = join(scratch, "option-ran");
    for (const base of [`--output=${marker}`, "-p", "HEAD..main", "HEAD:a.txt", "HEAD main", "", "x".repeat(201)]) {
      await expectErr(repoDiffFiles(root, query({ scope: "commit", base })), "invalid_revision", 400);
    }
    expect(existsSync(marker)).toBeFalse();
    await expectErr(repoDiffFiles(root, query({ scope: "commit" })), "invalid_revision", 400);
    await expectErr(repoDiffFiles(root, query({ scope: "commit", base: "no-such-branch" })), "revision_not_found", 404);
    await expectErr(repoDiffFile(root, query({ scope: "commit", base: first, head: "deadbeef", path: "a.txt" })), "revision_not_found", 404);
  });
});

describe("a branch against a base", () => {
  let root: string, fork: string, baseTip: string, head: string;
  const branchQuery = (values: Record<string, string> = {}) => query({ scope: "branch", base: "main", ...values });
  const pinned = (list: RepoDiffFileList, values: Record<string, string> = {}) => query({ scope: "branch", comparison: JSON.stringify(list.comparison), ...values });
  beforeAll(() => {
    root = repository("branch");
    fork = commitFiles(root, "fork point", { "shared.txt": lines(6), "base-only.txt": "base\n", "moved-from.txt": lines(12), "gone.txt": "going\n" });
    git(root, "checkout", "-q", "-b", "feature");
    head = commitFiles(root, "branch work", { "feature.txt": "committed on the branch\n" });
    git(root, "checkout", "-q", "main");
    baseTip = commitFiles(root, "base moves on", { "base-only.txt": "base moved on\n", "shared.txt": lines(6).replace("line 1\n", "base edit\n") });
    git(root, "checkout", "-q", "feature");
    git(root, "mv", "moved-from.txt", "moved-to.txt");
    writeFileSync(join(root, "moved-to.txt"), lines(12).replace("line 3\n", "line three\n"));
    git(root, "add", "moved-to.txt");
    rmSync(join(root, "gone.txt"));
    writeFiles(root, { "shared.txt": lines(6).replace("line 6\n", "branch edit\n"), "untracked.txt": "never added\n", "untracked.bin": new Uint8Array([0, 1, 2, 0]) });
  });

  it("compares merge-base including untracked and works on detached HEAD", async () => {
    const list = await repoDiffFiles(root, branchQuery());
    expect(list.repository).toEqual({ root, branch: "feature", head, detached: false, unborn: false });
    expect(list).toMatchObject({ scope: "branch", base: baseTip, head, total: 6, truncated: false });
    expect(list.comparison).toEqual({ repository_root: root, head_oid: head, base_oid: baseTip, merge_base_oid: fork });
    expect(list.files).toEqual([
      { path: "feature.txt", old_path: null, status: "added", additions: 1, deletions: 0, binary: false },
      { path: "gone.txt", old_path: null, status: "deleted", additions: 0, deletions: 1, binary: false },
      { path: "moved-to.txt", old_path: "moved-from.txt", status: "renamed", additions: 1, deletions: 1, binary: false },
      { path: "shared.txt", old_path: null, status: "modified", additions: 1, deletions: 1, binary: false },
      { path: "untracked.bin", old_path: null, status: "untracked", additions: null, deletions: null, binary: null },
      { path: "untracked.txt", old_path: null, status: "untracked", additions: null, deletions: null, binary: null },
    ]);
    for (const base of ["refs/heads/main", baseTip]) expect((await repoDiffFiles(root, branchQuery({ base }))).comparison).toEqual(list.comparison);

    const shared = await repoDiffFile(root, pinned(list, { path: "shared.txt" }));
    expect(shared).toMatchObject({ scope: "branch", base: baseTip, head, comparison: list.comparison, unavailable: null });
    expect(parsed(shared.patch).map((f) => [f.name, f.deletionLines.includes("line 6\n"), f.additionLines.includes("branch edit\n"), f.deletionLines.includes("base edit\n"), f.additionLines.includes("base edit\n")])).toEqual([["shared.txt", true, true, false, false]]);
    expect(parsed((await repoDiffFile(root, pinned(list, { path: "feature.txt" }))).patch).map((f) => [f.name, f.type])).toEqual([["feature.txt", "new"]]);
    expect(parsed((await repoDiffFile(root, pinned(list, { path: "moved-to.txt", old_path: "moved-from.txt" }))).patch).map((f) => [f.name, f.prevName, f.type])).toEqual([["moved-to.txt", "moved-from.txt", "rename-changed"]]);
    const untracked = await repoDiffFile(root, pinned(list, { path: "untracked.txt" }));
    expect(untracked.file).toMatchObject({ status: "untracked", binary: false });
    expect(parsed(untracked.patch).map((f) => [f.name, f.type, f.additionLines])).toEqual([["untracked.txt", "new", ["never added\n"]]]);
    expect(await repoDiffFile(root, pinned(list, { path: "untracked.bin" }))).toMatchObject({ patch: null, unavailable: "binary", file: { binary: true } });
    expect(await repoDiffFile(root, pinned(list, { path: "untracked.txt" }), { maxPatchBytes: 16 })).toMatchObject({ patch: null, unavailable: "too_large", truncated: true });
    await expectErr(repoDiffFile(root, pinned(list, { path: "base-only.txt" })), "not_found", 404);

    git(root, "checkout", "-q", "--detach");
    try {
      const det = await repoDiffFiles(root, branchQuery());
      expect(det.repository).toMatchObject({ branch: null, head, detached: true, unborn: false });
      expect(det.comparison).toEqual(list.comparison);
      expect(det.files.map((f) => f.path)).toEqual(["feature.txt", "gone.txt", "moved-to.txt", "shared.txt", "untracked.bin", "untracked.txt"]);
      expect(parsed((await repoDiffFile(root, pinned(det, { path: "feature.txt" }))).patch).map((f) => f.name)).toEqual(["feature.txt"]);
    } finally { git(root, "checkout", "-q", "feature"); }
  });

  it("handles unborn/orphan errors, pinned base/HEAD moves, and malformed comparisons", async () => {
    const unborn = repository("branch-unborn");
    await expectErr(repoDiffFiles(unborn, branchQuery()), "unborn_head", 409);
    await expectErr(repoDiffFiles(unborn, branchQuery({ base: "-p" })), "invalid_revision", 400);

    const orphan = repository("branch-orphan", { "a.txt": "one\n" });
    git(orphan, "checkout", "-q", "--orphan", "island");
    commitFiles(orphan, "island", { "b.txt": "two\n" });
    writeFileSync(join(orphan, "c.txt"), "not listed in the base's place\n");
    const log = git(orphan, "log", "--all", "--oneline");
    await expectErr(repoDiffFiles(orphan, branchQuery()), "no_common_ancestor", 409);
    expect([git(orphan, "log", "--all", "--oneline"), git(orphan, "status", "--porcelain")]).toEqual([log, "?? c.txt\n"]);

    const marker = join(scratch, "branch-option-ran");
    for (const base of [`--output=${marker}`, "-p", "main..feature", "HEAD:a.txt", "$(touch x)", "main; ls", "", "x".repeat(201)]) {
      await expectErr(repoDiffFiles(root, branchQuery({ base })), "invalid_revision", 400);
    }
    expect(existsSync(marker)).toBeFalse();
    await expectErr(repoDiffFiles(root, query({ scope: "branch" })), "invalid_revision", 400);
    await expectErr(repoDiffFiles(root, branchQuery({ base: "no-such-branch" })), "revision_not_found", 404);
    await expectErr(repoDiffFiles(root, branchQuery({ base: "refs/heads/no-such-branch" })), "revision_not_found", 404);
    await expectErr(repoDiffFiles(root, branchQuery({ head: "HEAD" })), "invalid_revision", 400);

    const list = await repoDiffFiles(root, branchQuery());
    const identity = list.comparison!;
    const movedTip = git(root, "commit-tree", git(root, "rev-parse", `${baseTip}^{tree}`).trim(), "-p", baseTip, "-m", "base moves again").trim();
    git(root, "update-ref", "refs/heads/main", movedTip);
    try {
      const answer = await repoDiffFile(root, pinned(list, { path: "shared.txt" }));
      expect(answer).toMatchObject({ comparison: identity, base: baseTip, head });
      expect(parsed(answer.patch).map((f) => [f.deletionLines.includes("line 6\n"), f.additionLines.includes("branch edit\n"), f.deletionLines.includes("base edit\n")])).toEqual([[true, true, false]]);
      expect((await repoDiffFiles(root, branchQuery())).comparison).toEqual({ ...identity, base_oid: movedTip });
    } finally { git(root, "update-ref", "refs/heads/main", baseTip); }

    const movedHead = git(root, "commit-tree", git(root, "rev-parse", `${head}^{tree}`).trim(), "-p", head, "-m", "more branch work").trim();
    git(root, "update-ref", "refs/heads/feature", movedHead);
    try {
      await expectErr(repoDiffFile(root, pinned(list, { path: "shared.txt" })), "comparison_changed", 409);
      expect((await repoDiffFiles(root, branchQuery())).comparison).toEqual({ ...identity, head_oid: movedHead });
    } finally { git(root, "update-ref", "refs/heads/feature", head); }

    const other = repository("branch-other", { "shared.txt": "elsewhere\n" });
    await expectErr(repoDiffFile(other, pinned(list, { path: "shared.txt" })), "comparison_changed", 409);
    const malformed = ["{", "[]", "null", JSON.stringify({ ...identity, extra: 1 }), JSON.stringify({ ...identity, merge_base_oid: "HEAD" }), JSON.stringify({ ...identity, repository_root: "" }), JSON.stringify({ head_oid: identity.head_oid }), "x".repeat(9_000),
      ...(["head_oid", "base_oid", "merge_base_oid"] as const).flatMap((k) => [39, 41, 63, 65].map((n) => JSON.stringify({ ...identity, [k]: "a".repeat(n) }))),
      JSON.stringify({ ...identity, merge_base_oid: baseTip })];
    for (const comparison of malformed) await expectErr(repoDiffFile(root, query({ scope: "branch", comparison, path: "shared.txt" })), "invalid_comparison", 400);
    await expectErr(repoDiffFile(root, query({ scope: "branch", comparison: JSON.stringify({ ...identity, base_oid: "f".repeat(40) }), path: "shared.txt" })), "revision_not_found", 404);
    await expectErr(repoDiffFile(root, branchQuery({ path: "shared.txt" })), "invalid_comparison", 400);
    await expectErr(repoDiffFiles(root, pinned(list)), "invalid_comparison", 400);
    await expectErr(repoDiffFiles(root, query({ scope: "workspace", comparison: JSON.stringify(identity) })), "invalid_comparison", 400);
  });

  it("lists bounded refs, compares offered full refnames, detects checkout races, and runs read-only git commands", async () => {
    const refs = await repoDiffRefs(root);
    expect(refs).toMatchObject({ repository: { root }, truncated: false, limits: { max_refs: REPO_DIFF_MAX_REFS, max_list_bytes: REPO_DIFF_MAX_LIST_BYTES }, refs: [{ name: "refs/heads/feature", oid: head }, { name: "refs/heads/main", oid: baseTip }] });
    git(root, "update-ref", "refs/remotes/origin/main", baseTip);
    git(root, "update-ref", "refs/remotes/origin/feature", head);
    git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(root, "tag", "v1", fork);
    expect((await repoDiffRefs(root)).refs).toEqual([
      { name: "refs/heads/feature", oid: head }, { name: "refs/heads/main", oid: baseTip },
      { name: "refs/remotes/origin/feature", oid: head }, { name: "refs/remotes/origin/main", oid: baseTip },
    ]);
    git(root, "tag", "main", fork);
    expect((await repoDiffFiles(root, branchQuery({ base: "refs/heads/main" }))).comparison?.base_oid).toBe(baseTip);
    expect((await repoDiffFiles(root, branchQuery({ base: "main" }))).comparison?.base_oid).toBe(fork);
    git(root, "tag", "-d", "main");

    const many = Array.from({ length: 210 }, (_, i) => `refs/heads/many/${String(i).padStart(3, "0")}`);
    updateRefs(root, many.map((n) => `create ${n} ${fork}`));
    try {
      const crowded = await repoDiffRefs(root);
      expect([crowded.refs.length, crowded.truncated, crowded.refs[0]]).toEqual([REPO_DIFF_MAX_REFS, true, { name: "refs/heads/feature", oid: head }]);
      expect(crowded.refs.every((r) => /^refs\/(?:heads|remotes)\//.test(r.name) && /^[0-9a-f]{40}$/.test(r.oid))).toBe(true);
      expect((await repoDiffFiles(root, branchQuery({ base: "refs/heads/many/209" }))).comparison?.base_oid).toBe(fork);
      const few = await repoDiffRefs(root, { maxRefs: 3 });
      expect([few.refs.map((r) => r.name), few.truncated, few.limits.max_refs]).toEqual([["refs/heads/feature", "refs/heads/main", "refs/heads/many/000"], true, 3]);
      const cut = await repoDiffRefs(root, { maxListBytes: 256 });
      expect(cut.truncated).toBe(true);
      expect(cut.refs.length).toBeGreaterThan(0);
      expect(cut.refs.every((r) => /^[0-9a-f]{40}$/.test(r.oid))).toBe(true);
    } finally { updateRefs(root, many.map((n) => `delete ${n}`)); }

    const offered = ["refs/heads/topic+base", "refs/heads/topic/한글", `refs/heads/topic/${"x".repeat(192)}`, "refs/remotes/origin/release+1"];
    updateRefs(root, offered.map((n) => `create ${n} ${fork}`));
    try {
      const listed = (await repoDiffRefs(root)).refs.map((r) => r.name);
      for (const name of offered) {
        expect(listed).toContain(name);
        const list = await repoDiffFiles(root, branchQuery({ base: name }));
        expect(list.comparison).toEqual({ repository_root: root, head_oid: head, base_oid: fork, merge_base_oid: fork });
        expect(parsed((await repoDiffFile(root, pinned(list, { path: "feature.txt" }))).patch).map((f) => f.name)).toEqual(["feature.txt"]);
      }
      expect(offered[2]!.length).toBe(209);
      const marker = join(scratch, "refname-option-ran");
      for (const base of ["refs/heads/topic+base..main", "refs/heads/topic+base@{1}", "refs/heads/topic+base^{tree}", "refs/heads/topic+base~1", "refs/heads/topic+base:feature.txt", "refs/heads/topic+base ", `refs/heads/topic+base --output=${marker}`, "refs/heads/topic+base.lock", "refs/heads/topic+base/", `refs/heads/topic+${"x".repeat(1_100)}`, "refs/tags/v1+x", "refs/heads/topic+base\0"]) {
        await expectErr(repoDiffFiles(root, branchQuery({ base })), "invalid_revision", 400);
      }
      await expectErr(repoDiffFiles(root, branchQuery({ base: "refs/heads/-p" })), "revision_not_found", 404);
      expect(existsSync(marker)).toBeFalse();
    } finally { updateRefs(root, offered.map((n) => `delete ${n}`)); }
  });

  it("detects checkout races and runs read-only git commands", async () => {
    const racy = repository("branch-race", { "a.txt": "base\n" });
    git(racy, "checkout", "-q", "-b", "other"); commitFiles(racy, "other", { "a.txt": "other-branch-content\n" });
    git(racy, "checkout", "-q", "-b", "feature", "main"); commitFiles(racy, "feature", { "a.txt": "feature-content\n" });
    const racyList = await repoDiffFiles(racy, query({ scope: "branch", base: "main" }));
    for (const [label, when, target] of [["patch", '*" diff "*-U3*', "other"], ["emptied patch", '*" diff "*-U3*', "main"], ["emptied listing", "*--name-status*", "main"]] as const) {
      const marker = join(scratch, `race-${target}-${label.length}`), racer = join(scratch, `racing-git-${label.length}`);
      writeScript(racer, `#!/bin/sh\ncase "$*" in ${when}) [ -f '${marker}' ] || { touch '${marker}'; git -C '${racy}' checkout -q ${target}; } ;; esac\nexec git "$@"\n`);
      try {
        await expectErr(repoDiffFile(racy, pinned(racyList, { path: "a.txt" }), { git: racer }), "comparison_changed", 409);
        expect(existsSync(marker)).toBeTrue();
        expect(git(racy, "rev-parse", "HEAD").trim()).not.toBe(racyList.comparison!.head_oid);
      } finally { git(racy, "checkout", "-q", "feature"); }
    }

    const log = join(scratch, "git-calls.log"), logging = join(scratch, "logging-git");
    writeScript(logging, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec git "$@"\n`);
    rmSync(log, { force: true });
    const logged = await repoDiffFiles(root, branchQuery(), { git: logging });
    await repoDiffFile(root, pinned(logged, { path: "shared.txt" }), { git: logging });
    await repoDiffRefs(root, { git: logging });
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls.length).toBeGreaterThan(5);
    expect(new Set(calls.map((c) => /-C \S+ (\S+)/.exec(c)?.[1] ?? c))).toEqual(new Set(["rev-parse", "symbolic-ref", "merge-base", "diff", "ls-files", "for-each-ref"]));
    expect(git(root, "status", "--porcelain")).toBe(" D gone.txt\nR  moved-from.txt -> moved-to.txt\n M shared.txt\n?? untracked.bin\n?? untracked.txt\n");
  });
});

describe("repositories in unusual states and bounds", () => {
  it("handles unborn, detached/clean, non-repo, and conflicted repositories", async () => {
    const unborn = repository("unborn");
    expect(await repoDiffFiles(unborn, query())).toMatchObject({ repository: { root: unborn, branch: "main", head: null, detached: false, unborn: true }, files: [], total: 0, truncated: false });
    writeFileSync(join(unborn, "first.txt"), "hello\n");
    expect((await repoDiffFiles(unborn, query())).files.map((f) => [f.path, f.status])).toEqual([["first.txt", "untracked"]]);
    git(unborn, "add", "first.txt");
    expect((await repoDiffFiles(unborn, query({ scope: "staged" }))).files).toEqual([{ path: "first.txt", old_path: null, status: "added", additions: 1, deletions: 0, binary: false }]);
    expect(parsed((await repoDiffFile(unborn, query({ scope: "staged", path: "first.txt" }))).patch).map((f) => [f.name, f.type])).toEqual([["first.txt", "new"]]);
    await expectErr(repoDiffFiles(unborn, query({ scope: "commit", base: "HEAD" })), "revision_not_found", 404);
    expect(await repoDiffRefs(unborn)).toMatchObject({ refs: [], truncated: false });

    const det = repository("detached");
    const detHead = commitFiles(det, "first", { "a.txt": "one\n" });
    git(det, "checkout", "-q", "--detach");
    expect(await repoDiffFiles(det, query())).toMatchObject({ repository: { root: det, branch: null, head: detHead, detached: true, unborn: false }, files: [], total: 0, truncated: false });

    const plain = join(scratch, "plain"); mkdirSync(plain);
    await expectErr(repoDiffFiles(plain, query()), "not_a_repository", 409);
    await expectErr(repoDiffFile(plain, query({ path: "a.txt" })), "not_a_repository", 409);
    await expectErr(repoDiffFiles(join(scratch, "missing"), query()), "not_a_repository", 409);

    const conflict = repository("conflict", { "c.txt": "base\n" });
    git(conflict, "checkout", "-q", "-b", "side"); commitFiles(conflict, "side", { "c.txt": "side\n" });
    git(conflict, "checkout", "-q", "main"); commitFiles(conflict, "main", { "c.txt": "main\n" });
    expect(Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", conflict, "merge", "side"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(1);
    expect((await repoDiffFiles(conflict, query())).files).toEqual([{ path: "c.txt", old_path: null, status: "unmerged", additions: null, deletions: null, binary: null }]);
    expect(await repoDiffFile(conflict, query({ path: "c.txt" }))).toMatchObject({ patch: null, unavailable: "unmerged", truncated: false });
  });

  it("enforces file/byte/patch caps, symlink safety, deadlines, disabled git hooks, and GIT_COMMON_DIR isolation", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`);
    const root = repository("bounds", { "big.txt": lines(400) });
    writeFiles(root, { "big.txt": lines(400, "changed"), ...Object.fromEntries(names.map((n) => [n, "x\n"])) });

    const byFiles = await repoDiffFiles(root, query(), { maxFiles: 5 });
    expect(byFiles).toMatchObject({ total: 31, truncated: true, limits: { max_files: 5 } });
    expect(byFiles.files.map((f) => f.path)).toEqual(["big.txt", ...names.slice(0, 4)]);

    const byBytes = await repoDiffFiles(root, query(), { maxListBytes: 64 });
    expect(byBytes).toMatchObject({ total: null, truncated: true, limits: { max_list_bytes: 64 } });
    expect(byBytes.files.length).toBeGreaterThan(0);
    expect(byBytes.files.length).toBeLessThan(31);
    for (const f of byBytes.files) expect(["big.txt", ...names]).toContain(f.path);

    expect(parsed((await repoDiffFile(root, query({ path: "big.txt" }))).patch).map((f) => [f.name, f.additionLines.length])).toEqual([["big.txt", 400]]);
    expect(await repoDiffFile(root, query({ path: "big.txt" }), { maxPatchBytes: 512 })).toMatchObject({ patch: null, unavailable: "too_large", truncated: true, file: { path: "big.txt", additions: 400, deletions: 400 }, limits: { max_patch_bytes: 512 } });
    writeFiles(root, { "f00.txt": lines(200), "f01.txt": "y\n".repeat(250) });
    for (const p of ["f00.txt", "f01.txt"]) expect(await repoDiffFile(root, query({ path: p }), { maxPatchBytes: 512 })).toMatchObject({ patch: null, unavailable: "too_large", truncated: true });

    const secret = join(scratch, "secret.txt"); writeFileSync(secret, "do not read\n");
    symlinkSync(secret, join(root, "link.txt"));
    expect(await repoDiffFile(root, query({ path: "link.txt" }))).toMatchObject({ patch: null, unavailable: "unsupported", truncated: false });

    const hung = join(scratch, "hung-git"); writeScript(hung, "#!/bin/sh\nexec sleep 30\n");
    await expectErr(repoDiffFiles(root, query(), { git: hung, deadlineMs: 50 }), "git_timeout", 504);
    await expectErr(repoDiffFiles(root, query(), { git: join(scratch, "no-git-here") }), "git_unavailable", 503);

    const hooked = repository("hooked", { ".gitattributes": "*.txt diff=marker\n", "a.txt": "one\n" });
    const marker = join(scratch, "program-ran"), program = join(scratch, "program.sh"), onPath = join(scratch, "on-path");
    writeScript(program, `#!/bin/sh\ntouch '${marker}'\n[ -f "$1" ] && cat "$1"\nexit 0\n`);
    writeFiles(hooked, { "a.txt": "two\n", "b.txt": "new\n" });
    for (const [k, v] of [["diff.external", program], ["diff.marker.textconv", program], ["core.fsmonitor", program]] as const) git(hooked, "config", k, v);
    mkdirSync(onPath); writeScript(join(onPath, "false"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    rmSync(marker, { force: true });
    const spawn = spyOn(Bun, "spawn");
    try {
      await withEnv({ PATH: `${onPath}${delimiter}${process.env["PATH"] ?? ""}` }, async () => {
        expect((await repoDiffFiles(hooked, query())).files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
        for (const p of ["a.txt", "b.txt"]) expect((await repoDiffFile(hooked, query({ path: p }))).patch).toStartWith(`diff --git a/${p} b/${p}\n`);
      });
      const argvs = (spawn.mock.calls as unknown as [string[]][]).map(([argv]) => argv).filter((a) => a[0] === "git");
      expect(argvs.length).toBeGreaterThan(0);
      for (const argv of argvs) { expect(argv[argv.indexOf("core.fsmonitor=") - 1]).toBe("-c"); expect(argv).not.toContain("core.fsmonitor=false"); }
    } finally { spawn.mockRestore(); }
    expect(existsSync(marker)).toBeFalse();

    const own = repository("own-common"), ownHead = commitFiles(own, "first", { "a.txt": "one\n" });
    writeFiles(own, { "a.txt": "two\n", "b.txt": "new\n" });
    const foreign = repository("foreign-common");
    writeFiles(foreign, { ".git/info/exclude": "b.txt\n" });
    await withEnv({ GIT_COMMON_DIR: join(foreign, ".git") }, async () => {
      const list = await repoDiffFiles(own, query());
      expect([list.repository.head, list.files.map((f) => f.path)]).toEqual([ownHead, ["a.txt", "b.txt"]]);
      expect((await repoDiffFile(own, query({ path: "a.txt" }))).patch).toContain("\n+two\n");
    });
  });
});

describe("GET /api/workspace/diff/*", () => {
  let root: string, server: ReturnType<typeof createServer>, base: string, watchCookie: string;
  const stateDir = tracker.make("herdr-repo-diff-state-");
  const owner = { authorization: "Bearer test-repo-diff" };
  beforeAll(() => {
    root = repository("http", { "a.txt": "one\n" });
    writeFileSync(join(root, "a.txt"), "two\n");
    const store = new DeviceStore(stateDir);
    const watchToken = store.pair(store.startPairing().code, "Watch", "watch")!.token;
    expect(store.match(watchToken)).not.toBeNull();
    watchCookie = `ovis_device=${watchToken}`;
    server = createServer({ port: 0, stateDir, token: "test-repo-diff", tailscaleOwner: null, machines: false });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop());

  const req = (path: string, search: string, headers: Record<string, string> = owner, method = "GET") => fetch(`${base}/api/${path}?${search}`, { method, headers });
  const directory = () => `directory=${encodeURIComponent(root)}`;

  it("serves files/file/refs/branch with no-store and enforces error envelope and access controls", async () => {
    const listed = await req("workspace/diff/files", directory());
    expect([listed.status, listed.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
    const list = await listed.json() as RepoDiffFileList;
    expect(list.repository.root).toBe(root);
    expect(list.files).toEqual([{ path: "a.txt", old_path: null, status: "modified", additions: 1, deletions: 1, binary: false }]);
    const fileRes = await req("workspace/diff/file", `${directory()}&path=a.txt`);
    expect(fileRes.status).toBe(200);
    expect(parsed(((await fileRes.json()) as RepoDiffFilePatch).patch).map((f) => [f.name, f.type])).toEqual([["a.txt", "change"]]);

    const refsRes = await req("workspace/diff/refs", directory());
    expect([refsRes.status, refsRes.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
    expect(((await refsRes.json()) as RepoDiffRefs).refs).toEqual([{ name: "refs/heads/main", oid: list.repository.head! }]);
    const branchRes = await req("workspace/diff/files", `${directory()}&scope=branch&base=refs%2Fheads%2Fmain`);
    expect(branchRes.status).toBe(200);
    const compared = await branchRes.json() as RepoDiffFileList;
    const identity: RepoBranchComparison = { repository_root: root, head_oid: list.repository.head!, base_oid: list.repository.head!, merge_base_oid: list.repository.head! };
    expect(compared).toMatchObject({ scope: "branch", comparison: identity });
    expect(compared.files.map((f) => f.path)).toEqual(["a.txt"]);
    const patchRes = await req("workspace/diff/file", `${directory()}&scope=branch&path=a.txt&comparison=${encodeURIComponent(JSON.stringify(identity))}`);
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as RepoDiffFilePatch).comparison).toEqual(identity);

    for (const [path, search, status, code, method = "GET", headers = owner] of [
      ["workspace/diff/files", `${directory()}&scope=branch`, 400, "invalid_revision"],
      ["workspace/diff/files", `${directory()}&scope=branch&base=nope`, 404, "revision_not_found"],
      ["workspace/diff/files", `${directory()}&scope=branch&base=main&comparison=%7B%7D`, 400, "invalid_comparison"],
      ["workspace/diff/file", `${directory()}&scope=branch&path=a.txt&comparison=${encodeURIComponent(JSON.stringify({ ...identity, head_oid: "0".repeat(40) }))}`, 409, "comparison_changed"],
      ["workspace/diff/files", "", 400, "missing_directory"],
      ["workspace/diff/files", "directory=relative%2Ffolder", 400, "invalid_cwd"],
      ["workspace/diff/files", `directory=${encodeURIComponent(join(scratch, "nowhere"))}`, 400, "invalid_cwd"],
      ["workspace/diff/files", `directory=${encodeURIComponent(scratch)}`, 409, "not_a_repository"],
      ["workspace/diff/files", `${directory()}&scope=all`, 400, "invalid_scope"],
      ["workspace/diff/files", `${directory()}&scope=commit&base=--output%3D%2Ftmp%2Fx`, 400, "invalid_revision"],
      ["workspace/diff/files", `${directory()}&scope=commit&base=nope`, 404, "revision_not_found"],
      ["workspace/diff/file", `${directory()}&path=..%2Fx`, 400, "invalid_path"],
      ["workspace/diff/file", `${directory()}&path=`, 400, "invalid_path"],
      ["workspace/diff/file", `${directory()}&path=absent.txt`, 404, "not_found"],
      ["workspace/diff/files", directory(), 400, "method_not_allowed", "POST", { ...owner, "x-herdr-machine": "1" }],
      ["workspace/diff/files", directory(), 403, "cross_site", "GET", { ...owner, "sec-fetch-site": "cross-site" }],
      ["workspace/diff/refs", directory(), 403, "cross_site", "GET", { ...owner, "sec-fetch-site": "cross-site" }],
    ] as [string, string, number, string, string?, Record<string, string>?][]) {
      const r = await req(path, search, headers, method);
      expect([path, search, r.status]).toEqual([path, search, status]);
      const body = await r.json() as ApiError;
      expect(body.error.code).toBe(code);
      expect(typeof body.error.message).toBe("string");
    }

    expect((await req("workspace/diff/files", directory(), {})).status).toBe(401);
    expect((await fetch(`${base}/api/session`, { headers: { cookie: watchCookie } })).status).not.toBe(401);
    for (const p of ["workspace/diff/files", "workspace/diff/file", "workspace/diff/refs", "machines/pc1/workspace/diff/files", "machines/pc1/workspace/diff/file", "machines/pc1/workspace/diff/refs", "machines/local/workspace/diff/file"]) {
      const r = await req(p, `${directory()}&path=a.txt`, { cookie: watchCookie });
      expect([p, r.status]).toEqual([p, 403]);
      expect(((await r.json()) as ApiError).error.code).toBe("read_only");
    }
  });
});
