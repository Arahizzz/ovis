import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertProductionDeployEnv, assertRefusedTarballs, findStep, loadWorkflow, verifyShellEndpoint, withTempDir, writeFiles,
} from "./ci-workflow.test-helpers.ts";
import { actionProblems, backgroundProblems, cacheProblems, DEPLOY_ACTIONS, type Job, runScript, scriptProblems, secretProblems, type Step, stepList } from "./shell-workflow-rules.ts";

const preview = () => loadWorkflow("shell-preview.yml", "SHELL_PREVIEW_WORKFLOW");
const build = (): Job => preview().jobs["shell-build"]!;
const deploy = (): Job => preview().jobs["shell-deploy"]!;
const deployIndex = (): number => deploy().steps!.findIndex((s) => s.run?.includes("pages deploy dist-shell") === true);
const deployStep = (): Step => deploy().steps![deployIndex()]!;
const flag = (cmd: string, name: string): string | undefined => cmd.match(new RegExp(`--${name} (\\S+)`))?.[1];
const REVISION = "a".repeat(40);

test("it runs only by hand, from main of devswha/ovis, as a build job and a deploy job after it", () => {
  const guard = "github.repository == 'devswha/ovis' && github.ref == 'refs/heads/main'";
  expect(Object.keys(preview().on)).toEqual(["workflow_dispatch"]);
  expect(Object.keys(preview().jobs)).toEqual(["shell-build", "shell-deploy"]);
  expect([build().if, deploy().if, deploy().needs]).toEqual([guard, guard, "shell-build"]);
});

test("no script interpolates an expression or writes $GITHUB_ENV or $GITHUB_PATH, in any job", () => {
  expect(scriptProblems(preview())).toEqual([]);
});

test("the build holds no secret and no environment, restores no cache and passes the tarball's SHA-256", () => {
  const job = build();
  expect(job.environment).toBeUndefined();
  expect([preview().permissions, job.permissions]).toEqual([{ contents: "read" }, { contents: "read" }]);
  expect(JSON.stringify(job)).not.toContain("secrets.");
  expect(cacheProblems(preview())).toEqual([]);
  expect(findStep(job, (s) => s.uses === "./.github/actions/setup-ci").with).toEqual({ cache: "none" });
  expect(findStep(job, (s) => s.uses?.startsWith("actions/checkout@") === true).with?.ref).toBe("${{ github.sha }}");
  for (const step of job.steps!) if (step.uses && !step.uses.startsWith("./")) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  expect(job.outputs).toEqual({ sha256: "${{ steps.pack.outputs.sha256 }}" });
  expect(stepList(job).slice(-2)).toEqual(["Pack the shell", "actions/upload-artifact"]);
});

test("the deploy job runs pinned steps in production with Cloudflare secrets on the deploy step only", () => {
  const job = deploy();
  expect(actionProblems("shell-deploy", job, DEPLOY_ACTIONS)).toEqual([]);
  expect(stepList(job)).toEqual([
    "oven-sh/setup-bun", "actions/download-artifact", "Check and unpack the shell",
    "Install the pinned wrangler", "Require the Cloudflare secrets",
    "Deploy the shell to the Pages preview branch", "Verify the preview serves this revision",
  ]);
  for (const step of job.steps!) expect(step.if).toBeUndefined();
  expect(findStep(job, "Check and unpack the shell").env).toEqual({ EXPECTED_SHA256: "${{ needs.shell-build.outputs.sha256 }}" });
  expect(backgroundProblems("shell-deploy", job)).toEqual([]);
  assertProductionDeployEnv(job);
  expect(deployIndex()).toBeGreaterThanOrEqual(0);
  expect(secretProblems(preview(), "shell-deploy", deployIndex())).toEqual([]);
  expect(deployStep().env).toEqual({ CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}", CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}" });
});

test("it deploys release.yml's pinned wrangler to the fixed preview branch of the same project, never to its production branch", () => {
  const release = loadWorkflow("release.yml").jobs["shell-deploy"]!;
  const prodRun = findStep(release, (s) => s.run?.includes("pages deploy dist-shell") === true).run!;
  const run = deployStep().run!;
  expect(flag(prodRun, "branch")).toBe("main");
  expect(run).toBe(prodRun.replace("--branch main", "--branch preview"));
  expect(deployStep()["working-directory"]).toBe("${{ runner.temp }}");
  const previewBranch = flag(run, "branch")!;
  expect(previewBranch).toBe("preview");
  expect(run.match(/--branch/g)).toHaveLength(1);
  const url = `https://${previewBranch}.${flag(run, "project-name")}.pages.dev`;
  expect(url).toBe("https://preview.ovis-app.pages.dev");
  const env = deploy().environment;
  expect(typeof env === "string" ? undefined : env?.url).toBe(`${url}/`);
  expect(findStep(deploy(), (s) => s.env?.SHELL_BUILD_URL !== undefined).env).toEqual({ SHELL_BUILD_URL: `${url}/build.json`, EXPECTED_REVISION: "${{ github.sha }}" });
  expect(findStep(deploy(), "Install the pinned wrangler").run).toBe(findStep(release, "Install the pinned wrangler").run);
});

test("a build without index.html or build.json fails before it is packed", async () => {
  const required = findStep(build(), "Require the built shell");
  await withTempDir("shell-preview-", async (dir) => {
    writeFiles(dir, { "dist-shell/index.html": "<!doctype html>" });
    const missing = await runScript(required.run!, dir, {});
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain("dist-shell/build.json");
    writeFileSync(join(dir, "dist-shell/build.json"), "{}\n");
    expect((await runScript(required.run!, dir, {})).code).toBe(0);
  });
});

test("unset Cloudflare secrets fail the run and are named", async () => {
  const check = findStep(deploy(), (s) => s.env?.HAS_CLOUDFLARE_API_TOKEN !== undefined);
  await withTempDir("shell-preview-", async (dir) => {
    const unset = await runScript(check.run!, dir, { HAS_CLOUDFLARE_API_TOKEN: "true", HAS_CLOUDFLARE_ACCOUNT_ID: "false" });
    expect(unset.code).not.toBe(0);
    expect(unset.output).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect((await runScript(check.run!, dir, { HAS_CLOUDFLARE_API_TOKEN: "true", HAS_CLOUDFLARE_ACCOUNT_ID: "true" })).code).toBe(0);
  });
});

test("the deploy refuses links, special files, paths outside the tarball and Pages server code before unpacking", async () => {
  await assertRefusedTarballs(findStep(deploy(), "Check and unpack the shell").run!);
}, 30_000);

test.each([
  ["passes once the preview serves this revision", REVISION, true, 1, null],
  ["fails after bounded retries while the preview serves another revision", "b".repeat(40), false, 12, "did not serve revision"],
] as const)("verification %s", async (_name, rev, ok, requests, needle) => {
  const stepRun = findStep(deploy(), (s) => s.env?.SHELL_BUILD_URL !== undefined).run!;
  const result = await verifyShellEndpoint(stepRun, [200], `${JSON.stringify({ revision: rev })}\n`, REVISION);
  expect(result.code === 0).toBe(ok);
  expect(result.requests).toBe(requests);
  if (needle) expect(result.output).toContain(needle);
}, 30_000);
