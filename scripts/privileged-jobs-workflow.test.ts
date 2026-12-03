import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { LIGHT, loadAction, loadAllWorkflows, MAC_PULL_REQUEST, withTempDirSync, workflowEventNames, writeFiles } from "./ci-workflow.test-helpers.ts";
import { GITHUB_HOSTED_LABELS, root, topLevelTerms, unreadWorkflowFiles, workflowFileProblems, type Job, type Step } from "./shell-workflow-rules.ts";

const SECRET = /(?<![\w.-])secrets\b(?!\s*\.\s*GITHUB_TOKEN\b)(?:\s*\.\s*(?:\w+|\*)|\s*\[[^\]]*\])?/giu;
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const CACHE = "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const DOWNLOAD = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
const SETUP_BUN = "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6";
const SETUP_NODE = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1";
const DEPLOY_PAGES = "actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346";
const REVIEWED_ACTIONS: Record<string, { fetchesArtifact: boolean }> = {
  [CHECKOUT]: { fetchesArtifact: false },
  "./.github/actions/setup-ci": { fetchesArtifact: false },
  [CACHE]: { fetchesArtifact: false },
  "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9": { fetchesArtifact: false },
  "actions/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9": { fetchesArtifact: false },
  [DEPLOY_PAGES]: { fetchesArtifact: true },
  [DOWNLOAD]: { fetchesArtifact: true },
  "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8": { fetchesArtifact: false },
  [SETUP_BUN]: { fetchesArtifact: false },
  [SETUP_NODE]: { fetchesArtifact: false },
};
const reviewed = (uses: string): boolean => Object.hasOwn(REVIEWED_ACTIONS, uses);
const SETUP_CI_ACTIONS = [SETUP_BUN, SETUP_NODE, CACHE, "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9"];
const LABEL_FORM = /^\$\{\{ inputs\.hosted_only && '([^']+)' \|\| (?:(?!\$\{\{|\}\}).)+ \}\}$/s;
const NO_CACHE_FORM = /^\$\{\{ inputs\.hosted_only && 'none' \|\| (?:(?!\$\{\{|\}\}).)+ \}\}$/s;
const NOT_FOR_PULL_REQUESTS = [/^github\.event_name != 'pull_request'$/, /^startsWith\(github\.ref, 'refs\/tags\/[^']*'\)$/];

type Permissions = Record<string, string> | "read-all" | "write-all";
type Matrix = Record<string, unknown> & { include?: Record<string, unknown>[] };
type AnyStep = Omit<Step, "with"> & { with?: Record<string, unknown> };
type AnyJob = Omit<Job, "permissions" | "steps"> & { permissions?: Permissions; strategy?: { matrix?: Matrix | string }; secrets?: "inherit" | Record<string, string>; with?: Record<string, unknown>; steps?: AnyStep[] };
type AnyWorkflow = { name?: string; on: unknown; env?: Record<string, string>; permissions?: Permissions; jobs: Record<string, AnyJob> };
type Workflows = Record<string, AnyWorkflow>;

const calledFile = (job: AnyJob): string | undefined => /^\.\/\.github\/workflows\/(.+\.yml)$/.exec(job.uses ?? "")?.[1];
const action = (uses: string): string => {
  const path = uses.trim().replace(/@.*/, "");
  return `${path.startsWith("./") ? "./" : ""}${path.split(/[\\/]/).filter((p) => p !== "" && p !== ".").map((p) => p.toLowerCase()).join("/")}`;
};
const actionRepo = (uses: string): string => action(uses).split("/").slice(0, 2).join("/");
const PAGES_ACTIONS = ["actions/deploy-pages", "actions/upload-pages-artifact"];
const FETCHING = Object.entries(REVIEWED_ACTIONS).filter(([, { fetchesArtifact }]) => fetchesArtifact).map(([u]) => actionRepo(u));

const writes = (permissions: Permissions): string[] => {
  const value: unknown = permissions;
  if (value === "read-all") return [];
  if (value === "write-all") return ["write-all"];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [`permissions ${JSON.stringify(value)} (counted as write)`];
  return Object.entries(value)
    .filter(([, a]) => a !== "read" && a !== "none")
    .map(([scope, a]) => (a === "write" ? `${scope}: write` : `${scope}: ${JSON.stringify(a)} (counted as write)`));
};

function writeScopes(workflows: Workflows, file: string, job: AnyJob): string[] {
  const workflow = workflows[file]!;
  const own = job.permissions ?? workflow.permissions;
  if (own !== undefined) return writes(own);
  const scopes = new Set<string>();
  if (workflowEventNames(workflow.on).some((e) => e !== "workflow_call")) scopes.add("default permissions (counted as write)");
  for (const [callerFile, caller] of Object.entries(workflows)) {
    for (const callerJob of Object.values(caller.jobs).filter((c) => calledFile(c) === file)) {
      for (const s of writeScopes(workflows, callerFile, callerJob)) scopes.add(s);
    }
  }
  return [...scopes];
}

function secretReferences(value: unknown, key = ""): string[] {
  if (typeof value === "string") {
    const start = value.indexOf("${{"), end = value.lastIndexOf("}}");
    const span = start >= 0 ? value.slice(start + 3, end > start ? end : value.length) : key === "if" ? value : "";
    const folded = /[^\x00-\x7f]/.test(span) ? ["an expression with a character outside ASCII"] : [];
    return [...[...span.matchAll(SECRET)].map((m) => m[0].replace(/\s+/g, "")), ...folded];
  }
  if (Array.isArray(value)) return value.flatMap((e) => secretReferences(e));
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([k, v]) => [...secretReferences(k), ...secretReferences(v, k)]);
  return [];
}

const privileges = (workflows: Workflows, file: string, job: AnyJob): string[] => [
  ...writeScopes(workflows, file, job),
  ...(job.environment !== undefined ? ["environment"] : []),
  ...new Set([...secretReferences(workflows[file]!.env ?? {}), ...secretReferences(job)]),
];

function matrixValues(matrix: unknown, axis: string): unknown[] | null {
  const mapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const twins = (v: Record<string, unknown>) => new Set(Object.keys(v).map((k) => k.toLowerCase())).size !== Object.keys(v).length;
  const same = (k: string) => k.toLowerCase() === axis.toLowerCase();
  const nonAscii = (v: Record<string, unknown>) => Object.keys(v).some((k) => /[^\x00-\x7f]/.test(k));
  if (!mapping(matrix) || twins(matrix) || nonAscii(matrix)) return null;
  if (Object.keys(matrix).some((k) => ["include", "exclude"].includes(k.toLowerCase()) && k !== k.toLowerCase())) return null;
  const include = matrix.include ?? [];
  if (!Array.isArray(include) || !include.every((e) => mapping(e) && !nonAscii(e))) return null;
  const bases = Object.entries(matrix).filter(([k]) => k !== "include" && k !== "exclude" && same(k)).map(([, v]) => v);
  if (!bases.every((v) => Array.isArray(v))) return null;
  if (bases.length === 0 && include.some((e) => !Object.keys(e).some(same))) return null;
  return [...(bases as unknown[][]).flat(), ...include.flatMap((e) => Object.entries(e).filter(([k]) => same(k)).map(([, v]) => v))];
}

const hostedAxis = (job: AnyJob, axis: string): boolean => {
  const values = matrixValues(job.strategy?.matrix, axis);
  return values !== null && values.length > 0 && values.every((v) => typeof v === "string" && GITHUB_HOSTED_LABELS.includes(v));
};

function hostedLiteral(job: AnyJob): boolean {
  const runsOn = job["runs-on"];
  if (typeof runsOn !== "string") return false;
  if (GITHUB_HOSTED_LABELS.includes(runsOn)) return true;
  const axis = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(runsOn)?.[1];
  return axis !== undefined && hostedAxis(job, axis);
}

const privilegeProblems = (workflows: Workflows): string[] =>
  Object.entries(workflows).flatMap(([file, wf]) =>
    Object.entries(wf.jobs).flatMap(([id, job]) => {
      if (job.uses !== undefined) {
        const callee = calledFile(job);
        return callee !== undefined && workflows[callee] !== undefined ? [] : [`${file} ${id}: calls ${job.uses}, which this test cannot read: only a workflow in ./.github/workflows/<name>.yml of this repository`];
      }
      if (job["runs-on"] === undefined || hostedLiteral(job)) return [];
      const reasons = privileges(workflows, file, job);
      return reasons.length === 0 ? [] : [`${file} ${id}: runs-on ${JSON.stringify(job["runs-on"])} with ${reasons.join(", ")}`];
    }),
  );

function labelsOf(job: AnyJob): string[] {
  const runsOn = job["runs-on"];
  if (typeof runsOn !== "string") return [];
  if (!runsOn.includes("${{")) return [runsOn];
  const prefixed = LABEL_FORM.exec(runsOn);
  if (prefixed !== null) return [prefixed[1]!];
  const axis = runsOn === MAC_PULL_REQUEST ? "os" : /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(runsOn)?.[1];
  return ((axis === undefined ? null : matrixValues(job.strategy?.matrix, axis)) ?? []).filter((v): v is string => typeof v === "string");
}

const READ_KEYS = [
  "on", "jobs", "permissions", "actions", "attestations", "checks", "contents", "deployments", "discussions", "id-token", "issues", "models", "packages",
  "pages", "pull-requests", "repository-projects", "security-events", "statuses", "runs-on", "environment", "secrets", "uses", "with", "env", "if",
  "steps", "strategy", "matrix", "include", "exclude", "needs", "name", "run", "container", "services", "cache", "no-cache", "package-manager-cache",
  "hosted_only", "inputs", "outputs", "runs", "default", "type", "workflow_call", "id",
];
const READ_INPUTS = ["cache", "no-cache", "package-manager-cache", "hosted_only", "artifact-ids", "run-id", "github-token", "repository"];
const USER_NAME_PATHS = [
  ["jobs"], ["env"], ["jobs", "*", "env"], ["jobs", "*", "steps", "#", "env"], ["jobs", "*", "outputs"], ["jobs", "*", "secrets"], ["jobs", "*", "services"],
  ["jobs", "*", "services", "*", "env"], ["jobs", "*", "container", "env"], ["on", "*", "inputs"], ["on", "*", "secrets"], ["on", "*", "outputs"],
  ["jobs", "*", "strategy", "matrix", "include", "#"], ["jobs", "*", "strategy", "matrix", "exclude", "#"], ["inputs"], ["outputs"], ["runs", "steps", "#", "env"],
];
function readKeysAt(path: string[]): string[] {
  const shape = path.map((p) => (/^\d+$/.test(p) ? "#" : p));
  const at = (pat: string[]) => pat.length === shape.length && pat.every((p, i) => p === "*" || p === shape[i]);
  if (at(["jobs", "*", "with"]) || at(["jobs", "*", "steps", "#", "with"]) || at(["runs", "steps", "#", "with"])) return READ_INPUTS;
  if (at(["jobs", "*", "strategy", "matrix"])) return ["include", "exclude"];
  return USER_NAME_PATHS.some(at) ? [] : READ_KEYS;
}

const matrixAxes = new Map<string, string[]>();
function keyProblems(file: string, value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) return value.flatMap((e, i) => keyProblems(file, e, [...path, String(i)]));
  if (typeof value !== "object" || value === null) return [];
  const keys = Object.keys(value);
  const exact = readKeysAt(path);
  const where = (k: string) => `${file} ${[...path, k].join(".")}`;
  const problems: string[] = [];
  keys.forEach((key, index) => {
    if (/[^\x00-\x7f]/.test(key)) problems.push(`${where(key)}: a key with a character outside ASCII, which GitHub and these tests may fold differently`);
    const read = exact.find((c) => c !== key && c.toLowerCase() === key.toLowerCase());
    if (read !== undefined) problems.push(`${where(key)}: ${read} written in another case, which these tests read exactly`);
    const twin = keys.slice(0, index).find((o) => o.toLowerCase() === key.toLowerCase());
    if (twin !== undefined) problems.push(`${where(key)}: differs from its sibling ${twin} only in case`);
  });
  if (path.length === 6 && path[0] === "jobs" && path[2] === "strategy" && path[3] === "matrix" && path[4] === "include") {
    for (const key of keys) {
      const axis = matrixAxes.get(`${file} ${path.slice(0, 4).join(".")}`)?.find((c) => c !== key && c.toLowerCase() === key.toLowerCase());
      if (axis !== undefined) problems.push(`${where(key)}: names the matrix axis ${axis} in another case, which GitHub reads as that axis`);
    }
  }
  if (path.length === 4 && path[0] === "jobs" && path[2] === "strategy" && path[3] === "matrix") matrixAxes.set(`${file} ${path.join(".")}`, keys.filter((k) => k !== "include" && k !== "exclude"));
  return [...problems, ...Object.entries(value).flatMap(([k, v]) => keyProblems(file, v, [...path, k]))];
}

function runRoots(workflows: Workflows, file: string): string[] {
  const roots = workflowEventNames(workflows[file]!.on).some((e) => e !== "workflow_call") ? [file] : [];
  for (const [callerFile, caller] of Object.entries(workflows)) {
    if (Object.values(caller.jobs).some((j) => calledFile(j) === file)) roots.push(...runRoots(workflows, callerFile));
  }
  return [...new Set(roots)];
}

function runJobs(workflows: Workflows, rootFile: string): { file: string; id: string; job: AnyJob; hostedOnly: boolean }[] {
  const jobs: { file: string; id: string; job: AnyJob; hostedOnly: boolean }[] = [];
  const visit = (file: string, hostedOnly: boolean): void => {
    for (const [id, job] of Object.entries(workflows[file]!.jobs)) {
      const callee = calledFile(job);
      if (callee !== undefined && workflows[callee] !== undefined) visit(callee, job.with?.["hosted_only"] === true);
      else jobs.push({ file, id, job, hostedOnly });
    }
  };
  visit(rootFile, false);
  return jobs;
}

const mixedCondition = (c: string): boolean => /\$\{\{|\}\}/.test(c.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1"));
const MIXED = "mixes an expression with text, which GitHub reads as a string, always true";
const stepInputs = (step: AnyStep): Record<string, unknown> | null => {
  const entries = Object.entries(step.with ?? {}).map(([k, v]): [string, unknown] => [k.toLowerCase(), v]);
  return new Set(entries.map(([k]) => k)).size === entries.length ? Object.fromEntries(entries) : null;
};
const conditionProblems = (job: AnyJob): string[] => [
  ...(job.if !== undefined && mixedCondition(job.if) ? [`job if ${JSON.stringify(job.if)} ${MIXED}`] : []),
  ...(job.steps ?? []).flatMap((s, i) => (s.if !== undefined && mixedCondition(s.if) ? [`step ${s.name ?? s.id ?? s.uses ?? i} if ${JSON.stringify(s.if)} ${MIXED}`] : [])),
];

function cacheStepProblems(step: AnyStep, hostedOnly: boolean): string[] {
  const name = action(step.uses!);
  const inputs = stepInputs(step);
  if (inputs === null) return [`${name} has inputs that differ only in case`];
  const cache = inputs["cache"];
  if (name === "./.github/actions/setup-ci") {
    return cache === "none" || (hostedOnly && typeof cache === "string" && NO_CACHE_FORM.test(cache)) ? [] : [`setup-ci cache ${JSON.stringify(cache ?? "save (default)")} is neither none nor the hosted_only form under a call that passes hosted_only: true`];
  }
  if (name === "actions/cache" || name === "actions/cache/restore") {
    if (mixedCondition(step.if ?? "")) return [];
    return hostedOnly && topLevelTerms(step.if ?? "").includes("!inputs.hosted_only") ? [] : [`${name} if ${JSON.stringify(step.if ?? null)} has no top-level && !inputs.hosted_only term under a call that passes hosted_only: true`];
  }
  if (name === "oven-sh/setup-bun") return inputs["no-cache"] === true ? [] : ["oven-sh/setup-bun without no-cache: true"];
  if (name === "actions/setup-node") return inputs["package-manager-cache"] === false && cache === undefined ? [] : ["actions/setup-node without package-manager-cache: false, or with a cache input"];
  return cache === undefined ? [] : [`${name} has a cache input`];
}

const privilegedJobProblems = (workflows: Workflows): string[] =>
  Object.entries(workflows).flatMap(([file, wf]) =>
    Object.entries(wf.jobs)
      .filter(([, j]) => j.uses === undefined && privileges(workflows, file, j).length > 0)
      .flatMap(([id, j]) => [
        ...conditionProblems(j).map((p) => `${file} ${id}: ${p}`),
        ...(j.steps ?? []).filter((s) => s.uses !== undefined).flatMap((s) => [
          ...(reviewed(s.uses!) ? [] : [`${file} ${id}: uses ${s.uses}, which is not a reviewed action reference`]),
          ...cacheStepProblems(s, false).map((p) => `${file} ${id}: ${p}`),
        ]),
      ]),
  );

const pullRequestProblems = (workflows: Workflows, rootFile: string): string[] =>
  workflowEventNames(workflows[rootFile]!.on).some((e) => e.toLowerCase() === "pull_request")
    ? runJobs(workflows, rootFile)
        .filter(({ file, job }) => privileges(workflows, file, job).length > 0)
        .filter(({ job }) => job.if === undefined || mixedCondition(job.if) || !topLevelTerms(job.if).some((t) => NOT_FOR_PULL_REQUESTS.some((f) => f.test(t))))
        .map(({ file, id }) => `${file} ${id}`)
    : [];

function runProblems(workflows: Workflows, rootFile: string): string[] {
  const problems = new Set<string>();
  for (const { file, id, job, hostedOnly } of runJobs(workflows, rootFile)) {
    const where = `${rootFile}: ${file} ${id}`;
    const runsOn = job["runs-on"];
    const prefixed = typeof runsOn === "string" ? LABEL_FORM.exec(runsOn) : null;
    if (runsOn === MAC_PULL_REQUEST && hostedAxis(job, "os")) {
      for (const priv of pullRequestProblems(workflows, rootFile)) problems.add(`${where}: runs-on the pull-request Mac form in a run where a pull request can run the privileged job ${priv}`);
    } else if (!hostedLiteral(job) && !(hostedOnly && prefixed !== null && GITHUB_HOSTED_LABELS.includes(prefixed[1]!))) {
      problems.add(`${where}: runs-on ${JSON.stringify(runsOn)} is neither a listed hosted label nor the hosted_only form under a call that passes hosted_only: true`);
    }
    for (const p of conditionProblems(job)) problems.add(`${where}: ${p}`);
    for (const step of job.steps ?? []) {
      if (step.uses === undefined) continue;
      if (!reviewed(step.uses)) problems.add(`${where}: uses ${step.uses}, which is not a reviewed action reference`);
      for (const p of cacheStepProblems(step, hostedOnly)) problems.add(`${where}: ${p}`);
      if (action(step.uses) === "actions/download-artifact") {
        for (const input of ["artifact-ids", "run-id", "github-token", "repository"]) {
          if (stepInputs(step)?.[input] !== undefined) problems.add(`${where}: actions/download-artifact with ${input}, a form these runs do not use`);
        }
      }
    }
  }
  return [...problems];
}

const setupCiCacheProblems = (steps: AnyStep[]): string[] =>
  steps
    .filter((s) => s.uses !== undefined && action(s.uses).startsWith("actions/cache"))
    .filter((s) => mixedCondition(s.if ?? "") || !topLevelTerms(s.if ?? "").some((t) => t === "inputs.cache == 'save'" || t === "inputs.cache == 'restore'"))
    .map((s) => mixedCondition(s.if ?? "")
      ? `setup-ci ${s.name ?? s.uses}: if ${JSON.stringify(s.if)} ${MIXED}`
      : `setup-ci ${s.name ?? s.uses}: if ${JSON.stringify(s.if ?? null)} has no top-level && inputs.cache == 'save' or 'restore' term, so it can run under cache: none`);

const writesPages = (scopes: string[]) => scopes.some((s) => s.toLowerCase().startsWith("pages:") || s === "write-all" || s.startsWith("default permissions") || s.startsWith("permissions "));

function pagesRoots(workflows: Workflows): string[] {
  const envName = (j: AnyJob) => (typeof j.environment === "object" && j.environment !== null ? j.environment.name : j.environment);
  const deploys = (file: string, j: AnyJob) => {
    const scopes = writeScopes(workflows, file, j);
    const secret = secretReferences(workflows[file]!.env ?? {}).length + secretReferences(j).length > 0;
    const env = envName(j);
    return writesPages(scopes) || (typeof env === "string" && env.toLowerCase() === "github-pages") || (scopes.some((s) => s.toLowerCase().startsWith("id-token:")) && secret) || (j.steps ?? []).some((s) => s.uses !== undefined && PAGES_ACTIONS.includes(actionRepo(s.uses)));
  };
  return [...new Set(Object.entries(workflows).flatMap(([f, wf]) => (Object.values(wf.jobs).some((j) => deploys(f, j)) ? runRoots(workflows, f) : [])))].sort();
}

const consumerRoots = (workflows: Workflows): string[] =>
  [...new Set(Object.entries(workflows).flatMap(([f, wf]) =>
    Object.values(wf.jobs).some((j) => j.uses === undefined && privileges(workflows, f, j).length > 0 && (j.steps ?? []).some((s) => s.uses !== undefined && FETCHING.includes(actionRepo(s.uses)))) ? runRoots(workflows, f) : [],
  ))].sort();

const wholeRunRoots = (workflows: Workflows): string[] => [...new Set([...pagesRoots(workflows), ...consumerRoots(workflows)])].sort();
const wholeRunProblems = (workflows: Workflows, deploying: string[] = []): string[] => [
  ...deploying.filter((f) => !Object.values(workflows[f]?.jobs ?? {}).some((j) => (j.steps ?? []).some((s) => s.uses !== undefined && actionRepo(s.uses) === "actions/deploy-pages")))
    .map((f) => `${f}: has no job that deploys Pages (actions/deploy-pages), so no run of it is checked as a whole`),
  ...wholeRunRoots(workflows).flatMap((r) => runProblems(workflows, r)),
];
const coveredLabels = (workflows: Workflows): string[] => {
  const privileged = Object.entries(workflows).flatMap(([f, wf]) => Object.values(wf.jobs).filter((j) => j.uses === undefined && privileges(workflows, f, j).length > 0));
  return [...new Set([...privileged, ...wholeRunRoots(workflows).flatMap((r) => runJobs(workflows, r).map(({ job }) => job))].flatMap(labelsOf))].sort();
};

const allWorkflows = loadAllWorkflows<AnyWorkflow>();
const repository: Workflows = Object.fromEntries(allWorkflows.map(({ name, workflow }) => [name, workflow]));
const setupCi = loadAction<{ inputs: { cache: { default: string } }; runs: { steps: AnyStep[] } }>("setup-ci");

const VARIABLE = "${{ vars.CI_SELF_HOSTED_LABELS && fromJSON(vars.CI_SELF_HOSTED_LABELS) || 'ubuntu-24.04' }}";
const HOSTED_ONLY = "${{ inputs.hosted_only && 'ubuntu-24.04' || fromJSON(vars.CI_SELF_HOSTED_LABELS) }}";
const WRITE = { contents: "write" };
const HOSTED_JOB: AnyJob = { "runs-on": "ubuntu-24.04", steps: [{ uses: CHECKOUT }] };
const DEPLOY: AnyJob = { "runs-on": "ubuntu-24.04", permissions: { pages: "write", "id-token": "write" }, environment: "github-pages", steps: [{ uses: DEPLOY_PAGES }] };
const PUBLISH: AnyJob = { "runs-on": "ubuntu-24.04", permissions: WRITE, steps: [{ uses: DOWNLOAD, with: { pattern: "bundle-*" } }] };
const GH_PAGES: AnyJob = { "runs-on": "ubuntu-24.04", permissions: WRITE, steps: [{ uses: DOWNLOAD, with: { name: "site" } }, { run: "git push origin HEAD:gh-pages" }] };
const one = (job: AnyJob, permissions: Permissions | null = { contents: "read" }, env?: Record<string, string>): Workflows =>
  ({ "x.yml": { on: { push: {} }, ...(permissions && { permissions }), ...(env && { env }), jobs: { job } } });
const called = (callerJob: AnyJob, calledJob: AnyJob): Workflows => ({
  "caller.yml": { on: { push: {} }, permissions: { contents: "read" }, jobs: { call: { uses: "./.github/workflows/called.yml", ...callerJob } } },
  "called.yml": { on: { workflow_call: {} }, jobs: { job: calledJob } },
});
const pages = (sibling: AnyJob, call: Record<string, unknown> | undefined, calledJob: AnyJob): Workflows => ({
  "site.yml": { on: { workflow_dispatch: {} }, permissions: { contents: "read" }, jobs: { validate: { uses: "./.github/workflows/checks.yml", ...(call && { with: call }) }, sibling, deploy: DEPLOY } },
  "checks.yml": { on: { push: {}, workflow_call: { inputs: { hosted_only: { type: "boolean", default: false } } } }, permissions: { contents: "read" }, jobs: { check: calledJob } },
});
const otherWf = (deploy: AnyJob): Workflows => ({ "other.yml": { on: { push: {} }, permissions: { contents: "read" }, jobs: { other: { "runs-on": "self-hosted" }, deploy } } });
const relWf = (build: AnyJob, publish: AnyJob = PUBLISH): Workflows => ({ "rel.yml": { on: { workflow_dispatch: {} }, permissions: { contents: "read" }, jobs: { build, publish } } });
const cacheIf = (condition: string): AnyJob => ({ "runs-on": HOSTED_ONLY, steps: [{ uses: CACHE, if: condition, with: { path: "x", key: "k" } }] });

describe("jobs that hold a write permission, an environment or a secret", () => {
  test("repository workflows and actions pass discovery, key-case, runner, condition, and action checks", () => {
    expect(workflowFileProblems()).toEqual([]);
    expect(unreadWorkflowFiles([
      ".github/workflows/safe.yml", ".github/workflows/unsafe.yaml", ".github/workflows/Upper.YML", ".github/workflows/README.md", ".github/workflows/old/x.yaml",
      ".github/actions/a/action.yml", ".github/actions/b/action.yaml", ".github/actions/c/Action.yml", ".github/actions/a/script.yaml",
    ])).toEqual([".github/workflows/unsafe.yaml", ".github/workflows/Upper.YML", ".github/actions/b/action.yaml", ".github/actions/c/Action.yml"]);

    const files = [...allWorkflows.map(({ name }) => `.github/workflows/${name}`), ".github/actions/setup-ci/action.yml"];
    expect(files.flatMap((f) => keyProblems(f, Bun.YAML.parse(readFileSync(join(root, f), "utf8"))))).toEqual([]);
    expect(privilegeProblems(repository)).toEqual([]);
    const conditions = [...Object.values(repository).flatMap((wf) => Object.values(wf.jobs).flatMap((j) => [j.if, ...(j.steps ?? []).map((s) => s.if)])), ...setupCi.runs.steps.map((s) => s.if)].filter((c): c is string => typeof c === "string");
    expect(conditions.length).toBeGreaterThan(100);
    expect(conditions.filter(mixedCondition)).toEqual([]);
    expect(privilegedJobProblems(repository)).toEqual([]);
    expect(GITHUB_HOSTED_LABELS.filter((l) => !coveredLabels(repository).includes(l))).toEqual([]);

    expect(privileges(repository, "pages.yml", repository["pages.yml"]!.jobs.deploy!)).toEqual(["pages: write", "id-token: write", "environment"]);
    expect(privileges(repository, "release.yml", repository["release.yml"]!.jobs.publish!)).toEqual(["contents: write"]);
    expect(repository["release.yml"]!.jobs["mac-dmg"]!).toMatchObject({ secrets: "inherit" });
    expect(privileges(repository, "mac-dmg.yml", repository["mac-dmg.yml"]!.jobs.gate!)).toEqual([
      "secrets.MAC_DEVELOPER_ID_P12", "secrets.MAC_DEVELOPER_ID_P12_PASSWORD", "secrets.MAC_NOTARY_KEY_P8", "secrets.MAC_NOTARY_KEY_ID", "secrets.MAC_NOTARY_ISSUER",
    ]);
  });

  test("discovery refuses symlinks, .yaml files, and case-colliding workflow/action paths", () => {
    withTempDirSync("privileged-jobs-", (base) => {
      mkdirSync(join(base, ".github/workflows/old"), { recursive: true });
      mkdirSync(join(base, ".github/actions/real"), { recursive: true });
      mkdirSync(join(base, "elsewhere/action"), { recursive: true });
      writeFiles(base, Object.fromEntries([
        ".github/workflows/safe.yml", ".github/workflows/unsafe.yaml", ".github/workflows/old/x.yaml",
        ".github/actions/real/action.yml", "elsewhere/action.yaml", "elsewhere/action/action.yml",
      ].map((f) => [f, "name: x\n"])));
      symlinkSync(join(base, "elsewhere/action.yaml"), join(base, ".github/workflows/linked.yml"));
      symlinkSync(join(base, "elsewhere/action.yaml"), join(base, ".github/actions/real/action.yaml"));
      symlinkSync(join(base, "elsewhere/action"), join(base, ".github/actions/linked"));
      expect(workflowFileProblems(base)).toEqual([
        ".github/actions/linked: a symlink, which the workflow tests do not follow",
        ".github/actions/real/action.yaml: a symlink, which the workflow tests do not follow",
        ".github/workflows/linked.yml: a symlink, which the workflow tests do not follow",
        ".github/workflows/unsafe.yaml: GitHub loads it, but it does not end in .yml, so the workflow tests would not read it",
      ]);
    });
    withTempDirSync("privileged-jobs-", (base) => {
      writeFiles(base, Object.fromEntries([
        ".github/workflows/pages.yml", ".github/workflows/Pages.yml", ".github/actions/setup/action.yml", ".github/actions/Setup/action.yml",
      ].map((f) => [f, "name: x\n"])));
      expect(workflowFileProblems(base)).toEqual([
        ".github/actions/setup/action.yml: differs from .github/actions/Setup/action.yml only in case, which a case-insensitive checkout merges",
        ".github/actions/setup: differs from .github/actions/Setup only in case, which a case-insensitive checkout merges",
        ".github/workflows/pages.yml: differs from .github/workflows/Pages.yml only in case, which a case-insensitive checkout merges",
      ]);
    });
  });

  const privErr = (runsOn: unknown, reason: string, where = "x.yml job") => `${where}: runs-on ${JSON.stringify(runsOn)} with ${reason}`;

  test.each([
    ["light runner for Pages", one({ "runs-on": LIGHT, permissions: { contents: "read", pages: "write", "id-token": "write" } }), 1],
    ["variable runner for write", one({ "runs-on": VARIABLE, permissions: WRITE }), 1],
    ["id-token: write alone", one({ "runs-on": VARIABLE, permissions: { "id-token": "write" } }), 1],
    ["write-all", one({ "runs-on": VARIABLE, permissions: "write-all" }), 1],
    ["self-hosted with environment", one({ "runs-on": ["self-hosted", "self-hosted-ovis"], environment: "production" }), 1],
    ["input runner with step secret", one({ "runs-on": "${{ inputs.runner }}", steps: [{ run: "x", env: { KEY: "${{ secrets.KEY }}" } }] }), 1],
    ["output runner checking secret", one({ "runs-on": "${{ fromJSON(needs.route.outputs.labels) }}", env: { HAS: "${{ secrets.KEY != '' }}" } }), 1],
    ["workflow env secret", one({ "runs-on": LIGHT }, { contents: "read" }, { KEY: "${{ secrets.KEY }}" }), 1],
    ["secret by index", one({ "runs-on": LIGHT, env: { KEY: "${{ secrets['KEY'] }}" } }), 1],
    ["toJSON(secrets)", one({ "runs-on": LIGHT, env: { ALL: "${{ toJSON(secrets) }}" } }), 1],
    ["hosted label in expression", one({ "runs-on": "${{ 'ubuntu-24.04' }}", permissions: WRITE }), 1],
    ["lookalike label", one({ "runs-on": "ubuntu-self-hosted", permissions: WRITE }), 1],
    ["unlisted hosted label", one({ "runs-on": "ubuntu-99.99", permissions: WRITE }), 1],
    ["matrix include variable", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { include: [{ os: "ubuntu-24.04" }, { os: "${{ vars.LABELS }}" }] } } }), 1],
    ["matrix unlisted label", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04", "windows-9999"] } } }), 1],
    ["matrix expression axis", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: "${{ fromJSON(vars.OSES) }}" } } }), 1],
    ["default permissions", one({ "runs-on": LIGHT }, null), 1],
    ["inherited workflow write", one({ "runs-on": LIGHT }, WRITE), 1],
    ["called inherits caller write", called({ permissions: WRITE }, { "runs-on": VARIABLE }), 1],
    ["called reads inherited secret", called({ secrets: "inherit" }, { "runs-on": VARIABLE, permissions: { contents: "read" }, env: { KEY: "${{ secrets.KEY }}" } }), 1],
    ["GITHUB_TOKEN with write", one({ "runs-on": LIGHT, permissions: WRITE, env: { TOKEN: "${{ secrets.GITHUB_TOKEN }}" } }), 1],
    ["hosted literal allowed", one({ "runs-on": "ubuntu-24.04-arm", permissions: { contents: "write", "id-token": "write" }, environment: "production", env: { KEY: "${{ secrets.KEY }}" } }), 0],
    ["hosted matrix allowed", one({ "runs-on": "${{ matrix.os }}", env: { KEY: "${{ secrets.KEY }}" }, strategy: { matrix: { os: ["windows-2025"], include: [{ os: "macos-15-intel" }, { os: "ubuntu-24.04" }] } } }), 0],
    ["read-only job allowed", one({ "runs-on": LIGHT, permissions: { contents: "read", actions: "read" }, env: { TOKEN: "${{ secrets.GITHUB_TOKEN }}", OUT: "${{ steps.secrets.outputs.x }}" } }), 0],
    ["job read overrides workflow write", one({ "runs-on": LIGHT, permissions: { contents: "read" } }, WRITE), 0],
    ["called read-only caller allowed", called({ permissions: { contents: "read" } }, { "runs-on": VARIABLE }), 0],
  ] as [string, Workflows, number][])("privilege count: %s", (_name, workflows, count) => {
    expect(privilegeProblems(workflows)).toHaveLength(count);
  });

  test.each([
    ["secrets.* filter", one({ "runs-on": LIGHT, env: { T: "${{ join(secrets.*, ',') }}" } }), [privErr(LIGHT, "secrets.*")]],
    ["action input secret", one({ "runs-on": LIGHT, steps: [{ uses: "x/y@v1", with: { token: "${{ secrets.T }}" } }] }), [privErr(LIGHT, "secrets.T")]],
    ["job if secret", one({ "runs-on": LIGHT, if: "secrets.T != ''" }), [privErr(LIGHT, "secrets.T")]],
    ["called named secret", called({ secrets: { T: "${{ secrets.T }}" } }, { "runs-on": VARIABLE, permissions: { contents: "read" }, env: { T: "${{ secrets.T }}" } }), [privErr(VARIABLE, "secrets.T", "called.yml job")]],
    ["step name prose ignored", one({ "runs-on": LIGHT, steps: [{ name: "Check the signing secrets", run: "echo the secrets are set" }] }), []],
    ["run expression secret", one({ "runs-on": LIGHT, steps: [{ run: 'echo "${{ secrets.T }}"' }] }), [privErr(LIGHT, "secrets.T")]],
    ["secret after quoted }}", one({ "runs-on": LIGHT, env: { T: "${{ '}}' && secrets.T }}" } }), [privErr(LIGHT, "secrets.T")]],
    ["secret in format after quoted }}", one({ "runs-on": LIGHT, env: { T: "${{ format('}}', secrets.X) }}" } }), [privErr(LIGHT, "secrets.X")]],
    ["step if secret", one({ "runs-on": LIGHT, steps: [{ if: "secrets.T != ''", run: "true" }] }), [privErr(LIGHT, "secrets.T")]],
    ["matrix include OS case", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04"], include: [{ OS: "self-hosted" }] } } }), [privErr("${{ matrix.os }}", "contents: write")]],
    ["matrix twin axes", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04"], OS: ["ubuntu-24.04"] } } }), [privErr("${{ matrix.os }}", "contents: write")]],
    ["matrix Include case", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04"], Include: [{ os: "self-hosted" }] } } as unknown as AnyJob["strategy"] }), [privErr("${{ matrix.os }}", "contents: write")]],
    ["MATRIX context case", one({ "runs-on": "${{ MATRIX.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04"] } } }), [privErr("${{ MATRIX.os }}", "contents: write")]],
    ["matrix include non-ASCII", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04"], include: [{ "o\u017f": "self-hosted" }] } } }), [privErr("${{ matrix.os }}", "contents: write")]],
    ["matrix key non-ASCII", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { os: ["ubuntu-24.04"], "o\u017f": ["self-hosted"] } } }), [privErr("${{ matrix.os }}", "contents: write")]],
    ["matrix include missing axis", one({ "runs-on": "${{ matrix.os }}", permissions: WRITE, strategy: { matrix: { include: [{ os: "ubuntu-24.04" }, { other: "x" }] } } }), [privErr("${{ matrix.os }}", "contents: write")]],
    ["U+017F secrets", one({ "runs-on": LIGHT, env: { T: "${{ \u017fecrets.T }}" } }), [privErr(LIGHT, "\u017fecrets.T, an expression with a character outside ASCII")]],
    ["non-ASCII prose ignored", one({ "runs-on": LIGHT, env: { NOTE: "caf\u00e9 \u2014 na\u00efve" } }), []],
    ["SECRETS caps", one({ "runs-on": LIGHT, env: { T: "${{ SECRETS.T }}" } }), [privErr(LIGHT, "SECRETS.T")]],
    ["Secrets index mixed case", one({ "runs-on": LIGHT, env: { T: "${{ Secrets['T'] }}" } }), [privErr(LIGHT, "Secrets['T']")]],
    ["TOJSON(secrets)", one({ "runs-on": LIGHT, env: { T: "${{ TOJSON(secrets) }}" } }), [privErr(LIGHT, "secrets")]],
    ["secret in env key", one({ "runs-on": LIGHT, env: { "${{ secrets.T }}": "x" } }), [privErr(LIGHT, "secrets.T")]],
    ["permission Write case", one({ "runs-on": LIGHT, permissions: { contents: "Write" } }), [privErr(LIGHT, 'contents: "Write" (counted as write)')]],
    ["permission expression", one({ "runs-on": LIGHT, permissions: { contents: "${{ inputs.access }}" } }), [privErr(LIGHT, 'contents: "${{ inputs.access }}" (counted as write)')]],
    ["WRITE-ALL scalar", one({ "runs-on": LIGHT, permissions: "WRITE-ALL" as Permissions }), [privErr(LIGHT, 'permissions "WRITE-ALL" (counted as write)')]],
    ["runs-on group mapping", one({ "runs-on": { group: "g", labels: ["ubuntu-24.04"] }, permissions: WRITE }), ['x.yml job: runs-on {"group":"g","labels":["ubuntu-24.04"]} with contents: write']],
    ["runs-on number", one({ "runs-on": 22.04, permissions: WRITE }), ["x.yml job: runs-on 22.04 with contents: write"]],
    ["YAML merge key", { "x.yml": Bun.YAML.parse("on: push\npermissions: { contents: read }\nx-base: &base\n  runs-on: [self-hosted]\n  permissions: { contents: write }\njobs:\n  job:\n    <<: *base\n    steps: [{ run: 'true' }]\n") as AnyWorkflow }, ['x.yml job: runs-on ["self-hosted"] with contents: write']],
    ...["owner/repo/.github/workflows/deploy.yml@main", "devswha/ovis/.github/workflows/ci.yml@main", "./.github/workflows/callee.yaml", "./.github/workflows/missing.yml"].map((u): [string, Workflows, string[]] =>
      [`unreadable workflow call ${u}`, one({ uses: u, permissions: WRITE }), [`x.yml job: calls ${u}, which this test cannot read: only a workflow in ./.github/workflows/<name>.yml of this repository`]]),
    ...["Ubuntu-24.04", "UBUNTU-LATEST", "Self-Hosted", "ubuntu\u201124.04", "ubuntu-24.04 ", "ubuntu-24.04\u200b", "ubuntu-\uff12\uff14.04"].map((label): [string, Workflows, string[]] =>
      [`exact label ${JSON.stringify(label)}`, one({ "runs-on": label, permissions: WRITE }), [privErr(label, "contents: write")]]),
  ] as [string, Workflows, string[]][])("privilege exact: %s", (_name, workflows, problems) => {
    expect(privilegeProblems(workflows)).toEqual(problems);
  });

  test.each([
    ["twin job ids", { jobs: { build: {}, Build: {} } }, ["x.yml jobs.Build: differs from its sibling build only in case"]],
    ["Runs-On", { jobs: { a: { "Runs-On": "ubuntu-24.04" } } }, ["x.yml jobs.a.Runs-On: runs-on written in another case, which these tests read exactly"]],
    ["permission scopes", { permissions: { Contents: "read", "ID-Token": "write" } }, ["x.yml permissions.Contents: contents written in another case, which these tests read exactly", "x.yml permissions.ID-Token: id-token written in another case, which these tests read exactly"]],
    ["job keys", { jobs: { a: { Permissions: {}, Environment: "e", Secrets: "inherit", Steps: [] } } }, ["x.yml jobs.a.Permissions: permissions written in another case, which these tests read exactly", "x.yml jobs.a.Environment: environment written in another case, which these tests read exactly", "x.yml jobs.a.Secrets: secrets written in another case, which these tests read exactly", "x.yml jobs.a.Steps: steps written in another case, which these tests read exactly"]],
    ["call input", { jobs: { v: { uses: "./.github/workflows/ci.yml", with: { Hosted_Only: true } } } }, ["x.yml jobs.v.with.Hosted_Only: hosted_only written in another case, which these tests read exactly"]],
    ["env twins", { env: { HOSTED_ONLY: "x", A: "1", a: "2" } }, ["x.yml env.a: differs from its sibling A only in case"]],
    ["job id env", { jobs: { env: { "runs-on": "x", Permissions: WRITE } } }, ["x.yml jobs.env.Permissions: permissions written in another case, which these tests read exactly"]],
    ["job id with", { jobs: { with: { "Runs-On": "x" } } }, ["x.yml jobs.with.Runs-On: runs-on written in another case, which these tests read exactly"]],
    ["real env maps allowed", { env: { Permissions: "1" }, jobs: { a: { env: { Steps: "1" }, steps: [{ env: { Uses: "1" } }] } } }, []],
    ["job ids Pages/Env allowed", { jobs: { Pages: {}, Env: {} } }, []],
    ["matrix include non-ASCII", { jobs: { a: { strategy: { matrix: { os: ["ubuntu-24.04"], include: [{ "o\u017f": "self-hosted" }] } } } } }, ["x.yml jobs.a.strategy.matrix.include.0.o\u017f: a key with a character outside ASCII, which GitHub and these tests may fold differently"]],
    ["matrix Include case", { jobs: { a: { strategy: { matrix: { os: ["x"], Include: [] } } } } }, ["x.yml jobs.a.strategy.matrix.Include: include written in another case, which these tests read exactly"]],
    ["matrix include OS axis", { jobs: { a: { strategy: { matrix: { os: ["ubuntu-24.04"], include: [{ OS: "self-hosted" }] } } } } }, ["x.yml jobs.a.strategy.matrix.include.0.OS: names the matrix axis os in another case, which GitHub reads as that axis"]],
  ] as [string, unknown, string[]][])("key check: %s", (_name, value, problems) => {
    expect(keyProblems("x.yml", value)).toEqual(problems);
  });

  test.each([
    ["mixed step if", one({ "runs-on": "ubuntu-24.04", environment: "release-signing", steps: [{ name: "Sign", run: "sign", if: "${{ success() }} && true" }] }), [`x.yml job: step Sign if "\${{ success() }} && true" ${MIXED}`]],
    ["mixed job if", one({ "runs-on": "ubuntu-24.04", permissions: WRITE, if: "always() && ${{ github.ref == 'refs/heads/main' }}" }), [`x.yml job: job if "always() && \${{ github.ref == 'refs/heads/main' }}" ${MIXED}`]],
    ["valid expressions allowed", one({ "runs-on": "ubuntu-24.04", permissions: WRITE, if: "${{ github.ref == 'refs/heads/main' }}", steps: [{ name: "Sign", run: "x", if: "success() && github.ref == 'refs/heads/main'" }] }), []],
    ["unpinned action tag", one({ "runs-on": "ubuntu-24.04", permissions: WRITE, steps: [{ uses: "actions/download-artifact@v4" }] }), ["x.yml job: uses actions/download-artifact@v4, which is not a reviewed action reference"]],
    ["unreviewed action", one({ "runs-on": "ubuntu-24.04", permissions: WRITE, steps: [{ uses: "someone/fetch-artifact@0123456789012345678901234567890123456789" }] }), ["x.yml job: uses someone/fetch-artifact@0123456789012345678901234567890123456789, which is not a reviewed action reference"]],
    ["setup-ci default cache", one({ "runs-on": "ubuntu-24.04", permissions: WRITE, steps: [{ uses: "./.github/actions/setup-ci" }] }), ['x.yml job: setup-ci cache "save (default)" is neither none nor the hosted_only form under a call that passes hosted_only: true']],
    ["setup-bun cache", one({ "runs-on": "ubuntu-24.04", env: { T: "${{ secrets.T }}" }, steps: [{ uses: SETUP_BUN, with: { "bun-version": "1.4.2" } }] }), ["x.yml job: oven-sh/setup-bun without no-cache: true"]],
    ["actions/cache step", one({ "runs-on": "ubuntu-24.04", permissions: WRITE, steps: [{ uses: CACHE, if: "!inputs.hosted_only", with: { path: "x", key: "k" } }] }), ['x.yml job: actions/cache if "!inputs.hosted_only" has no top-level && !inputs.hosted_only term under a call that passes hosted_only: true']],
    ["read-only job unchecked", one({ "runs-on": LIGHT, steps: [{ uses: "someone/anything@v1" }, { uses: "./.github/actions/setup-ci" }] }), []],
  ] as [string, Workflows, string[]][])("privileged job rule: %s", (_name, workflows, problems) => {
    expect(privilegedJobProblems(workflows)).toEqual(problems);
  });
});

describe("a whole-run run is GitHub-hosted and cacheless as a whole", () => {
  test("repository whole-run roots, pages.yml, setup-ci, topLevelTerms, and Mac PR workflows pass", () => {
    expect(wholeRunProblems(repository, ["pages.yml"])).toEqual([]);
    expect(pagesRoots(repository)).toEqual(["pages.yml"]);
    expect(repository["pages.yml"]!.jobs.validate).toMatchObject({ uses: "./.github/workflows/ci.yml", with: { hosted_only: true } });
    expect(wholeRunRoots(repository)).toEqual(["beta.yml", "desktop.yml", "pages.yml", "pty-sidecar-attach.yml", "pty-sidecar.yml", "release.yml", "remote-bundles.yml", "shell-preview.yml", "windows-app.yml"]);

    const steps = setupCi.runs.steps;
    expect(setupCi.inputs.cache.default).not.toBe("none");
    expect(steps.filter((s) => s.uses !== undefined && action(s.uses).startsWith("actions/cache")).length).toBeGreaterThan(0);
    expect(setupCiCacheProblems(steps)).toEqual([]);
    const bunSteps = steps.filter((s) => s.uses !== undefined && action(s.uses) === "oven-sh/setup-bun");
    expect(bunSteps.length).toBeGreaterThan(0);
    for (const s of bunSteps) expect(s.with?.["no-cache"]).toBe("${{ inputs.cache == 'none' }}");
    for (const s of steps.filter((c) => c.uses !== undefined)) {
      expect(SETUP_CI_ACTIONS).toContain(s.uses!);
      if (action(s.uses!) === "actions/setup-node") { expect(s.with).toMatchObject({ "package-manager-cache": false }); expect(s.with?.["cache"]).toBeUndefined(); }
    }

    const cStep = (cond?: string): AnyStep => ({ name: "Cache Bun dependencies", uses: CACHE, ...(cond !== undefined && { if: cond }) });
    const cMsg = (cond: string | null) => `setup-ci Cache Bun dependencies: if ${JSON.stringify(cond)} has no top-level && inputs.cache == 'save' or 'restore' term, so it can run under cache: none`;
    expect(setupCiCacheProblems([cStep("runner.environment != 'self-hosted' && inputs.cache == 'save'"), cStep("inputs.cache == 'restore'")])).toEqual([]);
    for (const cond of ["always() || runner.environment != 'self-hosted' && inputs.cache == 'save'", "runner.environment != 'self-hosted' && (always() || inputs.cache == 'save')", "runner.environment != 'self-hosted'"]) {
      expect(setupCiCacheProblems([cStep(cond)])).toEqual([cMsg(cond)]);
    }
    expect(setupCiCacheProblems([cStep()])).toEqual([cMsg(null)]);
    expect(setupCiCacheProblems([cStep("${{ always() }} && inputs.cache == 'save'")])).toEqual([`setup-ci Cache Bun dependencies: if "\${{ always() }} && inputs.cache == 'save'" ${MIXED}`]);

    expect(topLevelTerms("${{ needs.a.outputs.b != 'true' && !inputs.hosted_only }}")).toEqual(["needs.a.outputs.b != 'true'", "!inputs.hosted_only"]);
    expect(topLevelTerms("always() && (failure() || !inputs.hosted_only)")).toEqual(["always()", "(failure() || !inputs.hosted_only)"]);
    expect(topLevelTerms("!inputs.hosted_only || always()")).toEqual([]);
    expect(topLevelTerms("contains('a && b', x) && !inputs.hosted_only")).toEqual(["contains('a && b', x)", "!inputs.hosted_only"]);

    for (const [f, j] of [["remote-bundles.yml", "bundle"], ["remote-bundles-platforms.yml", "bundle"], ["pty-sidecar.yml", "build"]] as const) {
      expect(repository[f]!.jobs[j]!["runs-on"]).toBe(MAC_PULL_REQUEST);
      expect(pullRequestProblems(repository, f)).toEqual([]);
    }
    expect(Object.keys(repository["remote-bundles-platforms.yml"]!.on as object)).toEqual(["pull_request"]);
  });

  const SIB = "site.yml: site.yml sibling";
  const CHK = "site.yml: checks.yml check";
  const RUNS_ON = "is neither a listed hosted label nor the hosted_only form under a call that passes hosted_only: true";
  const NO_TERM = "has no top-level && !inputs.hosted_only term under a call that passes hosted_only: true";
  const UNREV = (uses: string) => `uses ${uses}, which is not a reviewed action reference`;
  const MAC_MATRIX = { include: [{ os: "ubuntu-24.04" }, { os: "macos-15" }, { os: "macos-15-intel" }] };
  const macBuild = (runsOn: string = MAC_PULL_REQUEST, matrix: Matrix = MAC_MATRIX): AnyJob => ({ "runs-on": runsOn, strategy: { matrix }, steps: [{ uses: CHECKOUT }] });
  const macRun = (on: unknown, publish: AnyJob, build: AnyJob = macBuild()): Workflows => ({ "rel.yml": { on, permissions: { contents: "read" }, jobs: { build, publish } } });
  const PULL_REQUEST = { pull_request: {}, push: { tags: ["v*"] } };
  const MAC_IN_PR = "rel.yml: rel.yml build: runs-on the pull-request Mac form in a run where a pull request can run the privileged job rel.yml publish";

  test.each([
    ["valid hosted cacheless run", pages(HOSTED_JOB, { hosted_only: true }, { "runs-on": HOSTED_ONLY, steps: [{ uses: "./.github/actions/setup-ci", with: { cache: "${{ inputs.hosted_only && 'none' || 'save' }}" } }, { uses: CACHE, if: "always() && !inputs.hosted_only" }] }), []],
    ["sibling light runner", pages({ ...HOSTED_JOB, "runs-on": LIGHT }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on ${JSON.stringify(LIGHT)} ${RUNS_ON}`]],
    ["workflow_run conditional runner", pages({ ...HOSTED_JOB, "runs-on": "${{ github.event.workflow_run.event == 'push' && fromJSON(vars.X) || 'ubuntu-24.04' }}" }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on "\${{ github.event.workflow_run.event == 'push' && fromJSON(vars.X) || 'ubuntu-24.04' }}" ${RUNS_ON}`]],
    ["var conditional runner", pages({ ...HOSTED_JOB, "runs-on": "${{ vars.X && 'ubuntu-24.04' || fromJSON('[\"self-hosted\"]') }}" }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on "\${{ vars.X && 'ubuntu-24.04' || fromJSON('[\\"self-hosted\\"]') }}" ${RUNS_ON}`]],
    ["unlisted hosted label", pages({ ...HOSTED_JOB, "runs-on": "ubuntu-99.99" }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on "ubuntu-99.99" ${RUNS_ON}`]],
    ["hosted_only outside call", pages({ ...HOSTED_JOB, "runs-on": HOSTED_ONLY }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on ${JSON.stringify(HOSTED_ONLY)} ${RUNS_ON}`]],
    ["call omits hosted_only", pages(HOSTED_JOB, undefined, { "runs-on": HOSTED_ONLY }), [`${CHK}: runs-on ${JSON.stringify(HOSTED_ONLY)} ${RUNS_ON}`]],
    ["matrix include OS in Pages", pages({ "runs-on": "${{ matrix.os }}", strategy: { matrix: { os: ["ubuntu-24.04"], include: [{ OS: "self-hosted" }] } } }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on ${JSON.stringify("${{ matrix.os }}")} ${RUNS_ON}`]],
    ["label wrong case in Pages", pages({ ...HOSTED_JOB, "runs-on": "Ubuntu-24.04" }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: runs-on "Ubuntu-24.04" ${RUNS_ON}`]],
    ["hosted_only wrong case", pages(HOSTED_JOB, { hosted_only: true }, { "runs-on": "${{ Inputs.Hosted_Only && 'ubuntu-24.04' || 'x' }}" }), [`${CHK}: runs-on "\${{ Inputs.Hosted_Only && 'ubuntu-24.04' || 'x' }}" ${RUNS_ON}`]],
    ["cache guard wrong case", pages(HOSTED_JOB, { hosted_only: true }, cacheIf("always() && !Inputs.hosted_only")), [`${CHK}: actions/cache if "always() && !Inputs.hosted_only" ${NO_TERM}`]],
    ["action ref wrong case", pages({ ...HOSTED_JOB, steps: [{ uses: "Actions/Checkout@3d3c42e5aac5ba805825da76410c181273ba90b1" }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: ${UNREV("Actions/Checkout@3d3c42e5aac5ba805825da76410c181273ba90b1")}`]],
    ["Pages deploy action wrong case", otherWf({ ...DEPLOY, steps: [{ uses: "Actions/Deploy-Pages@368f82528645a54fb793d4d04e342629a3f51346" }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`, `other.yml: other.yml deploy: ${UNREV("Actions/Deploy-Pages@368f82528645a54fb793d4d04e342629a3f51346")}`]],
    ["cache action wrong case", pages(HOSTED_JOB, { hosted_only: true }, { "runs-on": HOSTED_ONLY, steps: [{ uses: "ACTIONS/CACHE@55cc8345863c7cc4c66a329aec7e433d2d1c52a9", if: "always()" }] }), [`${CHK}: ${UNREV("ACTIONS/CACHE@55cc8345863c7cc4c66a329aec7e433d2d1c52a9")}`, `${CHK}: actions/cache if "always()" ${NO_TERM}`]],
    ["setup-ci wrong case", pages({ ...HOSTED_JOB, steps: [{ uses: "./.github/actions/Setup-CI", with: { cache: "none" } }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: ${UNREV("./.github/actions/Setup-CI")}`]],
    ...["actions//deploy-pages", "actions/deploy-pages/", "actions\\deploy-pages", "/actions/deploy-pages", "actions/deploy-pages/."].map((s): [string, Workflows, string[]] => {
      const u = `${s}@368f82528645a54fb793d4d04e342629a3f51346`;
      return [`Pages spelling ${s}`, otherWf({ "runs-on": "ubuntu-24.04", steps: [{ uses: u }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`, `other.yml: other.yml deploy: ${UNREV(u)}`]];
    }),
    ["local Pages wrapper", otherWf({ "runs-on": "ubuntu-24.04", permissions: { pages: "write" }, steps: [{ uses: "./.github/actions/deploy-site" }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`, `other.yml: other.yml deploy: ${UNREV("./.github/actions/deploy-site")}`]],
    ["Pages permission no action", otherWf({ "runs-on": "ubuntu-24.04", permissions: { pages: "write" }, steps: [{ run: "curl -X POST https://api.github.com/repos/o/r/pages/deployments" }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`]],
    ["github-pages env wrapper", otherWf({ "runs-on": "ubuntu-24.04", environment: { name: "GitHub-Pages" }, steps: [{ uses: "./.github/actions/deploy-site", with: { token: "${{ secrets.PAGES_TOKEN }}" } }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`, `other.yml: other.yml deploy: ${UNREV("./.github/actions/deploy-site")}`]],
    ["id-token write + secret", otherWf({ "runs-on": "ubuntu-24.04", permissions: { contents: "read", "id-token": "write" }, steps: [{ run: "curl -H 'Authorization: Bearer ${{ secrets.T }}' https://api.github.com/repos/o/r/pages/deployments" }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`]],
    ...["actions/deploy-pages/x/..@368f82528645a54fb793d4d04e342629a3f51346", "actions/upload-pages-artifact/x/..@fc324d3547104276b827a68afc52ff2a11cc49c9", " actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346 "].map((u): [string, Workflows, string[]] =>
      [`Pages action path ${u}`, otherWf({ "runs-on": "ubuntu-24.04", steps: [{ uses: u }] }), [`other.yml: other.yml other: runs-on "self-hosted" ${RUNS_ON}`, `other.yml: other.yml deploy: ${UNREV(u)}`]]),
    ["hosted_only + 2nd expr", pages(HOSTED_JOB, { hosted_only: true }, { "runs-on": "${{ inputs.hosted_only && 'ubuntu-24.04' || 'x' }}${{ '-evil' }}" }), [`${CHK}: runs-on "\${{ inputs.hosted_only && 'ubuntu-24.04' || 'x' }}\${{ '-evil' }}" ${RUNS_ON}`]],
    ["hosted_only + text", pages(HOSTED_JOB, { hosted_only: true }, { "runs-on": "${{ inputs.hosted_only && 'ubuntu-24.04' || 'x' }}-evil" }), [`${CHK}: runs-on "\${{ inputs.hosted_only && 'ubuntu-24.04' || 'x' }}-evil" ${RUNS_ON}`]],
    ["setup-ci hosted_only + expr", pages(HOSTED_JOB, { hosted_only: true }, { "runs-on": HOSTED_ONLY, steps: [{ uses: "./.github/actions/setup-ci", with: { cache: "${{ inputs.hosted_only && 'none' || 'save' }}${{ '' }}" } }] }), [`${CHK}: setup-ci cache "\${{ inputs.hosted_only && 'none' || 'save' }}\${{ '' }}" is neither none nor the hosted_only form under a call that passes hosted_only: true`]],
    ["hosted_only expression in call", pages(HOSTED_JOB, { hosted_only: "${{ github.ref == 'refs/heads/main' }}" }, { "runs-on": HOSTED_ONLY }), [`${CHK}: runs-on ${JSON.stringify(HOSTED_ONLY)} ${RUNS_ON}`]],
    ["setup-ci default cache", pages({ ...HOSTED_JOB, steps: [{ uses: "./.github/actions/setup-ci" }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: setup-ci cache "save (default)" is neither none nor the hosted_only form under a call that passes hosted_only: true`]],
    ["setup-ci variable cache", pages({ ...HOSTED_JOB, steps: [{ uses: "./.github/actions/setup-ci", with: { cache: "${{ vars.MODE }}" } }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: setup-ci cache "\${{ vars.MODE }}" is neither none nor the hosted_only form under a call that passes hosted_only: true`]],
    ["cache step no condition", pages({ ...HOSTED_JOB, steps: [{ uses: CACHE, with: { path: "x", key: "k" } }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: actions/cache if null ${NO_TERM}`]],
    ...["github.event.workflow_run.conclusion == 'success'", "vars.CACHE_MODE == 'enabled'", "failure()", "steps.x.outputs.y == 'true'", "inputs.missing == false", "!inputs.hosted_only || always()", "(always() && !inputs.hosted_only) || failure()"].map((c): [string, Workflows, string[]] =>
      [`cache if ${c}`, pages(HOSTED_JOB, { hosted_only: true }, cacheIf(c)), [`${CHK}: actions/cache if ${JSON.stringify(c)} ${NO_TERM}`]]),
    ["cache if outside hosted_only call", pages(HOSTED_JOB, undefined, { "runs-on": "ubuntu-24.04", steps: [{ uses: CACHE, if: "!inputs.hosted_only" }] }), [`${CHK}: actions/cache if "!inputs.hosted_only" ${NO_TERM}`]],
    ["checkout tag ref", pages({ ...HOSTED_JOB, steps: [{ uses: "actions/checkout@v7" }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: ${UNREV("actions/checkout@v7")}`]],
    ["unreviewed rust-cache", pages({ ...HOSTED_JOB, steps: [{ uses: "Swatinem/rust-cache@v2" }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: ${UNREV("Swatinem/rust-cache@v2")}`]],
    ["setup-node cache input", pages({ ...HOSTED_JOB, steps: [{ uses: SETUP_NODE, with: { cache: "npm" } }] }, { hosted_only: true }, HOSTED_JOB), [`${SIB}: actions/setup-node without package-manager-cache: false, or with a cache input`]],
    ["outer caller with self-hosted sibling", {
      ...pages(HOSTED_JOB, { hosted_only: true }, HOSTED_JOB),
      "site.yml": { ...pages(HOSTED_JOB, { hosted_only: true }, HOSTED_JOB)["site.yml"]!, on: { workflow_call: {} } },
      "outer.yml": { on: { push: {} }, permissions: { contents: "read" }, jobs: { light: { "runs-on": LIGHT }, site: { uses: "./.github/workflows/site.yml" } } },
    }, [`outer.yml: outer.yml light: runs-on ${JSON.stringify(LIGHT)} ${RUNS_ON}`]],
    ["consumer self-hosted build", relWf({ "runs-on": LIGHT }), [`rel.yml: rel.yml build: runs-on ${JSON.stringify(LIGHT)} ${RUNS_ON}`]],
    ["consumer hosted cacheless", relWf(HOSTED_JOB), []],
    ["consumer setup-bun cache", relWf({ ...HOSTED_JOB, steps: [{ uses: SETUP_BUN, with: { "bun-version": "1.4.2" } }] }), ["rel.yml: rel.yml build: oven-sh/setup-bun without no-cache: true"]],
    ["consumer setup-node cache", relWf({ ...HOSTED_JOB, steps: [{ uses: SETUP_NODE, with: { "node-version": "22" } }] }), ["rel.yml: rel.yml build: actions/setup-node without package-manager-cache: false, or with a cache input"]],
    ["download by artifact-ids/run-id", relWf(HOSTED_JOB, { ...PUBLISH, steps: [{ uses: DOWNLOAD, with: { "artifact-ids": "${{ needs.build.outputs.id }}", "run-id": "1" } }] }), ["rel.yml: rel.yml publish: actions/download-artifact with artifact-ids, a form these runs do not use", "rel.yml: rel.yml publish: actions/download-artifact with run-id, a form these runs do not use"]],
    ["download alternate spelling", relWf({ "runs-on": "self-hosted" }, { ...PUBLISH, steps: [{ uses: "actions//download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333" }] }), [`rel.yml: rel.yml build: runs-on "self-hosted" ${RUNS_ON}`, `rel.yml: rel.yml publish: ${UNREV("actions//download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333")}`]],
    ["gh-pages push consumer", relWf({ "runs-on": "self-hosted" }, GH_PAGES), [`rel.yml: rel.yml build: runs-on "self-hosted" ${RUNS_ON}`]],
    ["mixed cache if", pages(HOSTED_JOB, { hosted_only: true }, cacheIf("${{ github.ref == 'refs/heads/main' }} && !inputs.hosted_only")), [`${CHK}: step ${CACHE} if "\${{ github.ref == 'refs/heads/main' }} && !inputs.hosted_only" ${MIXED}`]],
    ["mixed publish job if", relWf(HOSTED_JOB, { ...PUBLISH, if: "${{ github.ref == 'refs/heads/main' }} && always()" }), [`rel.yml: rel.yml publish: job if "\${{ github.ref == 'refs/heads/main' }} && always()" ${MIXED}`]],
    ["download case-insensitive inputs", relWf(HOSTED_JOB, { ...PUBLISH, steps: [{ uses: DOWNLOAD, with: { "Run-Id": "1", "Github-Token": "${{ secrets.T }}" } }] }), ["rel.yml: rel.yml publish: actions/download-artifact with run-id, a form these runs do not use", "rel.yml: rel.yml publish: actions/download-artifact with github-token, a form these runs do not use"]],
    ["download token and repo", relWf(HOSTED_JOB, { ...PUBLISH, steps: [{ uses: DOWNLOAD, with: { name: "x", "github-token": "${{ secrets.T }}", repository: "o/r" } }] }), ["rel.yml: rel.yml publish: actions/download-artifact with github-token, a form these runs do not use", "rel.yml: rel.yml publish: actions/download-artifact with repository, a form these runs do not use"]],
    ["setup-bun No-Cache: true", relWf({ ...HOSTED_JOB, steps: [{ uses: SETUP_BUN, with: { "bun-version": "1.4.2", "No-Cache": true } }] }), []],
    ["setup-node Cache: npm", relWf({ ...HOSTED_JOB, steps: [{ uses: SETUP_NODE, with: { "node-version": "22", "package-manager-cache": false, Cache: "npm" } }] }), ["rel.yml: rel.yml build: actions/setup-node without package-manager-cache: false, or with a cache input"]],
    ["duplicate case inputs", relWf({ ...HOSTED_JOB, steps: [{ uses: SETUP_BUN, with: { "no-cache": true, "No-Cache": false } }] }), ["rel.yml: rel.yml build: oven-sh/setup-bun has inputs that differ only in case"]],
    ["Mac PR form: publish skips PR", macRun(PULL_REQUEST, { ...PUBLISH, if: "github.event_name != 'pull_request' && always()" }), []],
    ["Mac PR form: publish tags only", macRun(PULL_REQUEST, { ...PUBLISH, if: "startsWith(github.ref, 'refs/tags/remote-v')" }), []],
    ["Mac PR form: non-PR triggers", macRun({ workflow_dispatch: {}, pull_request_target: {} }, PUBLISH), []],
    ["Mac PR form: unguarded publish", macRun(PULL_REQUEST, PUBLISH), [MAC_IN_PR]],
    ["Mac PR form: PR guard in ||", macRun(PULL_REQUEST, { ...PUBLISH, if: "github.event_name != 'pull_request' || always()" }), [MAC_IN_PR]],
    ["Mac PR form: branch guard", macRun(PULL_REQUEST, { ...PUBLISH, if: "github.ref == 'refs/heads/main'" }), [MAC_IN_PR]],
    ["Mac PR form: mixed publish if", macRun(PULL_REQUEST, { ...PUBLISH, if: "${{ github.event_name != 'pull_request' }} && true" }), [MAC_IN_PR, `rel.yml: rel.yml publish: job if "\${{ github.event_name != 'pull_request' }} && true" ${MIXED}`]],
    ["Mac PR form: Pull_Request case", macRun({ Pull_Request: {} }, PUBLISH), [MAC_IN_PR]],
    ["Mac PR form: unhosted matrix", macRun(PULL_REQUEST, { ...PUBLISH, if: "github.event_name != 'pull_request'" }, macBuild(MAC_PULL_REQUEST, { include: [{ os: "macos-15" }, { os: "self-hosted" }] })), [`rel.yml: rel.yml build: runs-on ${JSON.stringify(MAC_PULL_REQUEST)} ${RUNS_ON}`]],
    ...[
      MAC_PULL_REQUEST.replace(" && github.event.pull_request.head.repo.full_name == github.repository", ""),
      MAC_PULL_REQUEST.replace("github.event_name == 'pull_request'", "github.event_name != 'workflow_call'"),
      `${MAC_PULL_REQUEST}-x`,
    ].map((r): [string, Workflows, string[]] => [`Mac PR form variant: ${r}`, macRun({ workflow_dispatch: {} }, PUBLISH, macBuild(r)), [`rel.yml: rel.yml build: runs-on ${JSON.stringify(r)} ${RUNS_ON}`]]),
  ] as [string, Workflows, string[]][])("whole-run check: %s", (_name, workflows, problems) => {
    expect(wholeRunProblems(workflows)).toEqual(problems);
  });

  test("pagesRoots detection, deploying assertion, and privileged-job Mac/gh-pages boundaries", () => {
    const withDeploy = (deploy: AnyJob, permissions: Permissions | null = { contents: "read" }): Workflows =>
      ({ "x.yml": { on: { push: {} }, ...(permissions && { permissions }), jobs: { other: { "runs-on": "self-hosted", permissions: { contents: "read" } }, deploy } } });
    for (const wf of [
      withDeploy({ "runs-on": "ubuntu-24.04", permissions: "write-all" }),
      withDeploy({ "runs-on": "ubuntu-24.04" }, null),
      withDeploy({ "runs-on": "ubuntu-24.04", permissions: "Read-All" as Permissions }),
      withDeploy({ "runs-on": "ubuntu-24.04", environment: "github-pages" }),
      withDeploy({ "runs-on": "ubuntu-24.04", environment: "GitHub-Pages" }),
    ]) expect(pagesRoots(wf)).toEqual(["x.yml"]);

    expect(pagesRoots(withDeploy({ "runs-on": "ubuntu-24.04", permissions: { "id-token": "write", attestations: "write" }, steps: [{ uses: "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8" }] }))).toEqual([]);
    const secretOnly = withDeploy({ "runs-on": LIGHT, env: { T: "${{ secrets.T }}" } });
    expect([pagesRoots(secretOnly), privilegeProblems(secretOnly)]).toEqual([[], [`x.yml deploy: runs-on ${JSON.stringify(LIGHT)} with secrets.T`]]);
    const contentsOnly: Workflows = { "x.yml": { on: { push: {} }, permissions: { contents: "read" }, jobs: { other: { "runs-on": "self-hosted" }, publish: { "runs-on": LIGHT, permissions: WRITE } } } };
    expect([pagesRoots(contentsOnly), privilegeProblems(contentsOnly)]).toEqual([[], [`x.yml publish: runs-on ${JSON.stringify(LIGHT)} with contents: write`]]);
    expect(pagesRoots(withDeploy({ "runs-on": "ubuntu-24.04", environment: null as unknown as AnyJob["environment"] }))).toEqual([]);

    const missingDeploy = pages(HOSTED_JOB, { hosted_only: true }, HOSTED_JOB);
    missingDeploy["site.yml"]!.jobs.deploy!.steps = [{ uses: CHECKOUT }];
    expect(wholeRunProblems(missingDeploy, ["site.yml"])).toEqual(["site.yml: has no job that deploys Pages (actions/deploy-pages), so no run of it is checked as a whole"]);
    expect(privilegeProblems(one({ ...macBuild(), permissions: WRITE, if: "github.event_name != 'pull_request'" }))).toEqual([`x.yml job: runs-on ${JSON.stringify(MAC_PULL_REQUEST)} with contents: write`]);
    expect(pagesRoots(relWf(HOSTED_JOB, GH_PAGES))).toEqual([]);
    expect(privilegeProblems(relWf(HOSTED_JOB, { ...GH_PAGES, "runs-on": LIGHT }))).toEqual([`rel.yml publish: runs-on ${JSON.stringify(LIGHT)} with contents: write`]);
  });
});
