import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertProductionDeployEnv, assertRefusedTarballs, findStep, initGitRepo, loadAction, loadWorkflow, sha256,
  verifyShellEndpoint, withTempDir, writeFiles,
} from "./ci-workflow.test-helpers.ts";
import { actionProblems, backgroundProblems, cacheProblems, DEPLOY_ACTIONS, type Job, root, runScript, scriptProblems, secretProblems, stepList } from "./shell-workflow-rules.ts";

const wf = () => loadWorkflow("release.yml", "SHELL_DEPLOY_WORKFLOW");
const build = (): Job => wf().jobs["shell-build"]!;
const deploy = (): Job => wf().jobs["shell-deploy"]!;
const attach = (): Job => wf().jobs["shell-attach"]!;
const deployIndex = (): number => deploy().steps!.findIndex((s) => s.run?.includes("pages deploy dist-shell") === true);
const SHA256_OUTPUT = "${{ needs.shell-build.outputs.sha256 }}";
const REVISION = "a".repeat(40);
const revisionBody = (revision: string): string => `${JSON.stringify({ revision })}\n`;

test("the shell builds after publish and deploys after the build, from main of devswha/ovis only, never on a tag push", () => {
  const guard = "github.repository == 'devswha/ovis' && github.ref == 'refs/heads/main'";
  expect([build().needs, build().if, deploy().needs, deploy().if, "push" in wf().on]).toEqual(["publish", guard, "shell-build", guard, false]);
});

test("no script interpolates an expression or writes $GITHUB_ENV or $GITHUB_PATH, and installs use no writable cache", () => {
  expect(scriptProblems(wf())).toEqual([]);
  expect(cacheProblems(wf())).toEqual([]);
  expect(findStep(build(), (s) => s.uses === "./.github/actions/setup-ci").with).toEqual({ cache: "none" });
});

test("the build holds no secret and no environment, and builds the release tag's checkout after the tag gate", () => {
  const job = build();
  expect(job.environment).toBeUndefined();
  expect(job.permissions).toEqual({ contents: "read" });
  expect(JSON.stringify(job)).not.toContain("secrets.");
  const checkout = findStep(job, (s) => s.uses?.startsWith("actions/checkout@") === true);
  expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
  expect(checkout.with).toEqual({ ref: "refs/tags/v${{ inputs.version }}", "persist-credentials": false } as unknown as Record<string, string>);
  const names = stepList(job);
  const gate = names.indexOf("Require the release tag's commit");
  expect(gate).toBeGreaterThan(0);
  expect(gate).toBeLessThan(names.indexOf("bun install --frozen-lockfile"));
  expect(names.indexOf("Require the built shell")).toBe(names.indexOf("Build the shell") + 1);
  expect(names.slice(-2)).toEqual(["Pack the shell", "actions/upload-artifact"]);
  expect(job.outputs).toEqual({ sha256: "${{ steps.pack.outputs.sha256 }}" });
  expect(findStep(job, "Pack the shell").id).toBe("pack");
  expect(findStep(job, (s) => s.uses?.startsWith("actions/upload-artifact@") === true).with?.["if-no-files-found"]).toBe("error");
});

test("the deploy job runs pinned steps in production, passes Cloudflare secrets only to deploy, and starts no background process", () => {
  const job = deploy();
  expect(actionProblems("shell-deploy", job, DEPLOY_ACTIONS)).toEqual([]);
  expect(stepList(job)).toEqual([
    "oven-sh/setup-bun", "actions/download-artifact", "Check and unpack the shell",
    "Install the pinned wrangler", "Check the Cloudflare secrets",
    "Deploy the shell to Cloudflare Pages", "Verify app.ovis.sh serves this revision",
  ]);
  const setupCi = loadAction<{ inputs: Record<string, { default: string }> }>("setup-ci");
  expect(job.steps![0]!.with).toEqual({ "bun-version": setupCi.inputs["bun-version"]!.default, "no-cache": true } as unknown as Record<string, string>);
  expect(job.steps![1]!.with?.name).toBe(findStep(build(), (s) => s.uses?.startsWith("actions/upload-artifact@") === true).with?.name);
  expect(findStep(job, "Check and unpack the shell").env).toEqual({ EXPECTED_SHA256: SHA256_OUTPUT });
  assertProductionDeployEnv(job);
  expect(deployIndex()).toBeGreaterThanOrEqual(0);
  expect(secretProblems(wf(), "shell-deploy", deployIndex())).toEqual([]);
  expect(job.steps![deployIndex()]!.env).toEqual({ CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}", CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}" });
  for (const name of ["shell-deploy", "shell-attach"]) expect(backgroundProblems(name, wf().jobs[name]!)).toEqual([]);
});

test("the deploy runs the pinned wrangler and skips with a notice without secrets, followed by verification", () => {
  const steps = deploy().steps!;
  const idx = deployIndex();
  const step = steps[idx]!;
  expect(step.run).toBe("deploy-tools/node_modules/.bin/wrangler pages deploy dist-shell --project-name ovis-app --branch main --no-bundle");
  expect(step["working-directory"]).toBe("${{ runner.temp }}");
  const install = findStep(deploy(), "Install the pinned wrangler").run!;
  for (const needle of ['"https://raw.githubusercontent.com/$GITHUB_REPOSITORY/$GITHUB_SHA/.github/deploy-tools/$file"', "for file in package.json bun.lock; do", "bun install --frozen-lockfile --ignore-scripts"]) {
    expect(install).toContain(needle);
  }
  const manifest = JSON.parse(readFileSync(join(root, ".github/deploy-tools/package.json"), "utf8")) as { dependencies: Record<string, string> };
  expect(manifest.dependencies).toEqual({ wrangler: "4.156.0" });
  expect(readFileSync(join(root, ".github/deploy-tools/bun.lock"), "utf8")).toMatch(/"wrangler": \["wrangler@4\.156\.0", "", \{.*\}, "sha512-[A-Za-z0-9+/=]+"\]/);

  const guard = steps.findIndex((s) => s.env?.HAS_CLOUDFLARE_API_TOKEN !== undefined);
  const verify = steps.findIndex((s) => s.env?.SHELL_BUILD_URL !== undefined);
  expect(guard).toBeLessThan(idx);
  expect(verify).toBeGreaterThan(idx);
  const guardStep = steps[guard]!;
  expect(guardStep.env?.HAS_CLOUDFLARE_API_TOKEN).toBe("${{ secrets.CLOUDFLARE_API_TOKEN != '' }}");
  expect(guardStep.env?.HAS_CLOUDFLARE_ACCOUNT_ID).toBe("${{ secrets.CLOUDFLARE_ACCOUNT_ID != '' }}");
  expect(guardStep.run).toContain("::notice");
  expect(guardStep.run).toContain("ready=false");
  const ready = `steps.${guardStep.id}.outputs.ready == 'true'`;
  expect([step.if, steps[verify]!.if]).toEqual([ready, ready]);
  expect(steps[verify]!.env).toEqual({ SHELL_BUILD_URL: "https://app.ovis.sh/build.json", EXPECTED_REVISION: "${{ github.sha }}" });
});

test("only the attach job may write; it checks nothing out, holds no secret and attaches only after a deploy that did not fail", () => {
  const job = attach();
  expect([job.needs, job.if, job.permissions, job.environment]).toEqual([["shell-build", "shell-deploy"], undefined, { contents: "write" }, undefined]);
  expect(JSON.stringify(job)).not.toContain("secrets.");
  expect(actionProblems("shell-attach", job, [DEPLOY_ACTIONS[1]!])).toEqual([]);
  expect(stepList(job)).toEqual(["actions/download-artifact", "Attach the shell tarball and its SHA-256 to the release"]);
  const step = job.steps![1]!;
  expect([step.if, step.env?.EXPECTED_SHA256]).toEqual([undefined, SHA256_OUTPUT]);
  expect(step.run).toContain('echo "$EXPECTED_SHA256  dist-shell.tar.gz" | sha256sum --check --strict');
  expect(step.run).toContain('gh release upload "$RELEASE_TAG" dist-shell.tar.gz dist-shell.tar.gz.sha256');
  for (const [name, candidate] of Object.entries(wf().jobs)) {
    if (name.startsWith("shell-") && name !== "shell-attach") expect(candidate.permissions).toEqual({ contents: "read" });
  }
});

const withTagRepo = (body: (dir: string, first: string, head: string) => Promise<void>) =>
  withTempDir("shell-deploy-", async (dir) => {
    const repo = initGitRepo(dir);
    const first = repo.commit("first");
    const head = repo.commit("second");
    repo.git("tag", "-a", "v1.2.3", "-m", "v1.2.3");
    repo.git("tag", "v1.0.0", first);
    await body(dir, first, head);
  });

const gate = (dir: string, tag: string, sha: string) =>
  runScript(findStep(build(), "Require the release tag's commit").run!, dir, { RELEASE_TAG: tag, RELEASE_SHA: sha });

test("the tag gate passes a release tag at HEAD and refuses malformed, missing, mismatched, or detached tags", async () => {
  await withTagRepo(async (dir, first, head) => {
    expect((await gate(dir, "v1.2.3", head)).code).toBe(0);
    for (const [tag, sha, message] of [
      ["v1.2", head, "is not a release tag"],
      ["v1.2.3;true", head, "is not a release tag"],
      ["v9.9.9", head, "is not a tag in this checkout"],
      ["v1.0.0", head, "points at"],
      ["v1.2.3", first, "points at"],
    ] as const) {
      const result = await gate(dir, tag, sha);
      expect([tag, result.code === 0, result.output.includes(message)]).toEqual([tag, false, true]);
    }
    Bun.spawnSync(["git", "checkout", "-q", first], { cwd: dir });
    const elsewhere = await gate(dir, "v1.2.3", head);
    expect(elsewhere.code).not.toBe(0);
    expect(elsewhere.output).toContain("The checkout is not");
  });
});

function pack(dir: string, files: Record<string, string>): string {
  writeFiles(join(dir, "src"), files);
  mkdirSync(join(dir, "shell"), { recursive: true });
  Bun.spawnSync(["tar", "-czf", join(dir, "shell/dist-shell.tar.gz"), "-C", join(dir, "src"), "."]);
  return sha256(readFileSync(join(dir, "shell/dist-shell.tar.gz")));
}

const unpack = (dir: string, expected: string) => runScript(findStep(deploy(), "Check and unpack the shell").run!, dir, { EXPECTED_SHA256: expected });

test("the deploy unpacks only the tarball whose SHA-256 the build passed, and only a complete shell", async () => {
  await withTempDir("shell-deploy-", async (dir) => {
    const digest = pack(dir, { "index.html": "<!doctype html>", "build.json": "{}\n" });
    expect((await unpack(dir, "")).code).not.toBe(0);
    expect((await unpack(dir, "0".repeat(64))).code).not.toBe(0);
    expect((await unpack(dir, digest)).code).toBe(0);
    expect(readFileSync(join(dir, "dist-shell/build.json"), "utf8")).toBe("{}\n");
  });
  await withTempDir("shell-deploy-", async (dir) => {
    const result = await unpack(dir, pack(dir, { "index.html": "<!doctype html>" }));
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("no build.json");
  });
});

test("the deploy refuses links, special files, paths outside the tarball and Pages server code before unpacking", async () => {
  await assertRefusedTarballs(findStep(deploy(), "Check and unpack the shell").run!);
}, 30_000);

test.each([
  ["passes on a 200 that names the tag's revision", [200], revisionBody(REVISION), true, null, null],
  ["retries a 503 and a 302 until a 2xx", [503, 302, 201], revisionBody(REVISION), true, 3, null],
  ["fails on a 302 after bounded retries and says the code", [302], revisionBody(REVISION), false, 12, "HTTP 302"],
  ["fails on a 200 that serves another revision", [200], revisionBody("b".repeat(40)), false, 12, "did not serve revision"],
  ["fails when only a nested revision matches the tag's", [200], JSON.stringify({ revision: "b".repeat(40), metadata: { revision: REVISION } }), false, 12, null],
  ["fails on a body that is not JSON, even if it contains the revision", [200], `<html>revision ${REVISION}</html>`, false, 12, null],
  ["fails when the top-level revision is not a string", [200], JSON.stringify({ revision: [REVISION] }), false, null, null],
] as [string, number[], string, boolean, number | null, string | null][])("verification %s", async (_name, statuses, body, ok, requests, needle) => {
  const stepRun = findStep(deploy(), (s) => s.env?.SHELL_BUILD_URL !== undefined).run!;
  const result = await verifyShellEndpoint(stepRun, statuses, body, REVISION);
  expect(result.code === 0).toBe(ok);
  if (requests !== null) expect(result.requests).toBe(requests);
  if (needle) expect(result.output).toContain(needle);
}, 30_000);
