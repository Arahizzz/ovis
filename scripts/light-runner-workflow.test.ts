import { describe, expect, test } from "bun:test";
import {
  findStep, FORK_GUARD, HOSTED_ONLY_LIGHT, hostedOnly, LIGHT, loadAction, loadAllWorkflows, MAC, MAC_FORK_GUARD,
  MAC_PULL_REQUEST, workflowEventNames,
} from "./ci-workflow.test-helpers.ts";
import { GITHUB_HOSTED_LABELS, type Job } from "./shell-workflow-rules.ts";
import { evaluateValue, type Contexts, type Value } from "./workflow-expression.ts";

const ROUTED = "${{ fromJSON(needs.changes.outputs.linux) }}";
const ROUTED_FAST = "${{ fromJSON(needs.changes.outputs.fast) }}";
const ROUTED_INTEGRATION = "${{ fromJSON(needs.changes.outputs.integration) }}";
const HC_LIVE = `\${{ ${FORK_GUARD} || fromJSON(vars.CI_HC_LIVE_LABELS || '"ubuntu-24.04"') }}`;
const ROUTED_WINDOWS = "${{ fromJSON(needs.changes.outputs.windows) }}";
const ROUTED_RUST = "${{ fromJSON(needs.changes.outputs.rust) }}";
const HOSTED = /^(ubuntu|windows|macos)-[\w.-]+$/;

const workflows = loadAllWorkflows();
const ciWorkflow = workflows.find(({ name }) => name === "ci.yml")!.workflow;
const pullRequestWorkflows = new Set(
  workflows.filter(({ workflow }) => workflowEventNames(workflow.on).some((e) => e === "pull_request" || e === "pull_request_target")).map(({ name }) => name),
);
for (let grew = true; grew; ) {
  grew = false;
  for (const { workflow } of workflows.filter(({ name }) => pullRequestWorkflows.has(name))) {
    for (const job of Object.values(workflow.jobs)) {
      const called = /^\.\/\.github\/workflows\/(.+\.yml)$/.exec(job.uses ?? "")?.[1];
      if (called && !pullRequestWorkflows.has(called)) { pullRequestWorkflows.add(called); grew = true; }
    }
  }
}

const SAFE_FORMS: [string, string, string][] = [
  ["light", "ubuntu-24.04", LIGHT],
  ["mac", "macos-15", MAC],
  ["routed", "ubuntu-24.04", ROUTED],
  ["routed (fast)", "ubuntu-24.04", ROUTED_FAST],
  ["routed (integration)", "ubuntu-24.04", ROUTED_INTEGRATION],
  ["herdr-core live", "ubuntu-24.04", HC_LIVE],
  ["routed (Windows)", "windows-latest", ROUTED_WINDOWS],
  ["routed (rust)", "ubuntu-24.04", ROUTED_RUST],
];

function forkSafe(job: Job & { strategy?: { matrix?: { include?: { os?: unknown }[] } } }): string | null {
  const runsOn = job["runs-on"];
  if (typeof runsOn !== "string") return null;
  if (HOSTED.test(runsOn)) return "hosted";
  const matched = SAFE_FORMS.find(([, label, expr]) => runsOn === expr || runsOn === hostedOnly(label, expr));
  if (matched) return matched[0];
  if (runsOn === "${{ matrix.os }}" || runsOn === MAC_PULL_REQUEST) {
    const include = job.strategy?.matrix?.include ?? [];
    const hosted = include.length > 0 && include.every((entry) => typeof entry.os === "string" && HOSTED.test(entry.os));
    return hosted ? (runsOn === MAC_PULL_REQUEST ? "mac on this repository's pull requests" : "hosted matrix") : null;
  }
  const condition = job.if ?? "";
  return /^(.+ && )?github\.event_name != 'pull_request'( && .+)?$/.test(condition) && !condition.includes("||") ? "not on pull requests" : null;
}

describe("self-hosted runners and fork pull requests", () => {
  test("the light and Mac expressions guard forks before reading any variable", () => {
    expect(LIGHT.indexOf(FORK_GUARD)).toBe(4);
    expect(LIGHT.indexOf("vars.")).toBeGreaterThan(LIGHT.indexOf(FORK_GUARD));
    expect(ciWorkflow.jobs["macos-session"]!["runs-on"]).toBe(hostedOnly("macos-15", MAC));
    expect((ciWorkflow.jobs["macos-session"] as Job & { env?: Record<string, string> }).env?.["CLAUDE_CONFIG_DIR"]).toBe("");
    expect(MAC.indexOf(MAC_FORK_GUARD)).toBe(4);
    expect(MAC.indexOf("vars.")).toBeGreaterThan(MAC.indexOf(MAC_FORK_GUARD));
    expect(/'([^']+)'$/.exec(MAC_FORK_GUARD)![1]).toMatch(HOSTED);
    expect(JSON.parse(/vars\.CI_MAC_LABELS \|\| '([^']+)'\)/.exec(MAC)![1]!)).toMatch(HOSTED);
  });

  test("the matrix Mac form and herdr-core live guard forks and non-matching events", () => {
    const ctx = (event: string, head: string | null, vars: Record<string, string>, os?: string) => ({
      github: { event_name: event, repository: "devswha/ovis", event: head === null ? {} : { pull_request: { head: { repo: { full_name: head } } } } },
      vars, ...(os ? { matrix: { os } } : {}),
    }) as Contexts;
    const mac = { CI_MAC_LABELS: '["self-hosted","self-hosted-ovis-mac"]' };
    expect(evaluateValue(MAC_PULL_REQUEST, ctx("pull_request", "devswha/ovis", mac, "macos-15"))).toEqual(["self-hosted", "self-hosted-ovis-mac"]);
    expect(evaluateValue(MAC_PULL_REQUEST, ctx("pull_request", "someone/fork", mac, "macos-15"))).toBe("macos-15");
    expect(evaluateValue(MAC_PULL_REQUEST, ctx("pull_request", "devswha/ovis", {}, "macos-15"))).toBe("macos-15");
    for (const event of ["push", "workflow_dispatch", "workflow_run", "pull_request_target"]) expect(evaluateValue(MAC_PULL_REQUEST, ctx(event, null, mac, "macos-15"))).toBe("macos-15");
    for (const os of ["macos-15-intel", "ubuntu-24.04", "ubuntu-24.04-arm"]) expect(evaluateValue(MAC_PULL_REQUEST, ctx("pull_request", "devswha/ovis", mac, os))).toBe(os);

    expect(HC_LIVE.indexOf(FORK_GUARD)).toBe(4);
    const moved = { CI_HC_LIVE_LABELS: '["self-hosted","self-hosted-ovis"]' };
    expect(evaluateValue(HC_LIVE, ctx("pull_request", "devswha/ovis", {}))).toBe("ubuntu-24.04");
    expect(evaluateValue(HC_LIVE, ctx("push", null, {}))).toBe("ubuntu-24.04");
    expect(evaluateValue(HC_LIVE, ctx("pull_request", "devswha/ovis", moved))).toEqual(["self-hosted", "self-hosted-ovis"]);
    expect(evaluateValue(HC_LIVE, ctx("push", null, moved))).toEqual(["self-hosted", "self-hosted-ovis"]);
    expect(evaluateValue(HC_LIVE, ctx("pull_request", "someone/fork", moved))).toBe("ubuntu-24.04");
  });

  test("ci.yml's routed labels come from scripts/ci-runner-route.sh", () => {
    const changes = ciWorkflow.jobs.changes!;
    for (const key of ["linux", "fast", "integration", "windows", "rust"]) expect(changes.outputs?.[key]).toBe(`\${{ steps.route.outputs.${key} }}`);
    const route = findStep(changes, "route");
    expect(route.run).toBe('bash scripts/ci-runner-route.sh >> "$GITHUB_OUTPUT"');
    expect(route.env).toMatchObject({
      INTEGRATION_LABELS: "${{ vars.CI_INTEGRATION_SELF_HOSTED_LABELS }}",
      WINVM_READY: "${{ github.workflow == 'CI' && vars.CI_WINVM_READY || '' }}",
      PR_DRAFT: "${{ github.event.pull_request.draft }}",
      LINUX_LABELS: "${{ github.workflow == 'CI' && vars.CI_LINUX_SELF_HOSTED_LABELS || '' }}",
      VM_LABELS: "${{ github.workflow == 'CI' && vars.CI_VM_LABELS || '' }}",
      VM_SEEN: "${{ vars.CI_VM_RUNNER_SEEN }}",
    });
  });

  test("some job uses the light runner expression and pull requests run ci.yml", () => {
    const light = workflows.flatMap(({ workflow }) => Object.values(workflow.jobs).filter((job) => job["runs-on"] === LIGHT || job["runs-on"] === HOSTED_ONLY_LIGHT));
    expect(light.length).toBeGreaterThan(0);
    expect(pullRequestWorkflows.has("ci.yml")).toBe(true);
  });

  test.each(workflows.filter(({ name }) => pullRequestWorkflows.has(name)).map(({ name, workflow }) => [name, workflow] as const))(
    "%s: no pull request job can reach a self-hosted runner without the fork guard",
    (_name, workflow) => {
      const unsafe = Object.entries(workflow.jobs)
        .filter(([, job]) => job["runs-on"] !== undefined && forkSafe(job) === null)
        .map(([id, job]) => `${id}: ${String(job["runs-on"])}`);
      expect(unsafe).toEqual([]);
    },
  );
});

describe("ci.yml's hosted_only input", () => {
  type CiStep = { id?: string; name?: string; uses?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  type CiJob = Job & { steps?: CiStep[] };
  const ci = ciWorkflow as unknown as { on: Record<string, { inputs?: Record<string, { type?: string; default?: unknown }> } | null>; jobs: Record<string, CiJob> };
  const setupCi = loadAction<{ inputs: { cache: { default: string } } }>("setup-ci");
  const PREFIX = /^inputs\.hosted_only && '([^']+)' \|\| /;
  const labelSets = ['["self-hosted","self-hosted-ovis"]', '["self-hosted","self-hosted-ovis-main"]', '"ubuntu-24.04"'];
  const variables = (value: string | null): Value => (value === null ? {} : Object.fromEntries(["CI_MAIN_SELF_HOSTED_LABELS", "CI_LIGHT_LABELS", "CI_SELF_HOSTED_LABELS", "CI_MAC_LABELS", "CI_HC_LIVE_LABELS"].map((n) => [n, value])));
  const ownRuns: Contexts[] = [];
  for (const [workflow, event, ref, pullRequest] of [
    ["CI", "push", "refs/heads/main", null], ["CI", "push", "refs/heads/topic", null], ["CI", "workflow_dispatch", "refs/heads/main", null], ["CI", "workflow_dispatch", "refs/heads/topic", null],
    ["CI", "pull_request", "refs/pull/1/merge", "devswha/ovis"], ["CI", "pull_request", "refs/pull/1/merge", "someone/fork"],
    ["Release", "workflow_dispatch", "refs/heads/main", null], ["Relay deploy", "push", "refs/heads/main", null], ["Website", "workflow_run", "refs/heads/main", null],
  ] as const) {
    for (const vars of [null, ...labelSets]) {
      for (const [routedTo, windows] of labelSets.flatMap((set) => ['"windows-latest"', '["self-hosted","self-hosted-ovis-win"]'].map((label) => [set, label] as const))) {
        for (const inputs of [{}, { hosted_only: false }, { hosted_only: null }, { self_hosted_labels: "" }]) {
          for (const [environment, draft] of [["self-hosted", "false"], ["github-hosted", "false"], ["github-hosted", "true"]]) {
            const github = { workflow, event_name: event, ref, repository: "devswha/ovis", event: pullRequest === null ? {} : { pull_request: { draft: draft === "true", head: { repo: { full_name: pullRequest } } } } };
            const needs = { changes: { outputs: { linux: routedTo, fast: routedTo, integration: routedTo, rust: routedTo, windows, draft, code: "true" } } };
            ownRuns.push({ github, vars: variables(vars), inputs, needs, runner: { environment, os: "Linux" } } as Contexts);
          }
        }
      }
    }
  }
  const called = (context: Contexts): Contexts => ({ ...context, inputs: { hosted_only: true } });

  test("the evaluation reads ci.yml's runner expressions as GitHub does", () => {
    const push = { github: { workflow: "CI", event_name: "push", ref: "refs/heads/main", repository: "devswha/ovis", event: {} }, vars: { CI_MAIN_SELF_HOSTED_LABELS: '["self-hosted","self-hosted-ovis-main"]' }, inputs: {} };
    expect(evaluateValue(LIGHT, push)).toEqual(["self-hosted", "self-hosted-ovis-main"]);
    expect(evaluateValue(LIGHT, { ...push, vars: {} })).toEqual(["self-hosted", "self-hosted-ovis"]);
    expect(evaluateValue(LIGHT, { ...push, github: { ...push.github, event_name: "pull_request", ref: "refs/pull/1/merge", event: { pull_request: { head: { repo: { full_name: "someone/fork" } } } } } })).toBe("ubuntu-24.04");
    const topic = { ...push, github: { ...push.github, ref: "refs/heads/topic" }, vars: { CI_MAC_LABELS: '["self-hosted","self-hosted-ovis-mac"]' } };
    expect(evaluateValue(MAC, topic)).toEqual(["self-hosted", "self-hosted-ovis-mac"]);
    expect(evaluateValue(MAC, { ...topic, github: { ...topic.github, ref: "refs/heads/main" } })).toEqual(["self-hosted", "self-hosted-ovis-mac"]);
    expect(evaluateValue(MAC, { ...topic, github: { ...topic.github, workflow: "Release" } })).toBe("macos-15");
    expect(evaluateValue(ROUTED, { ...push, needs: { changes: { outputs: { linux: '"ubuntu-24.04"' } } } })).toBe("ubuntu-24.04");
  });

  test("every job runs where it ran before in ci.yml's own runs, and on its hosted label when called with hosted_only: true", () => {
    const allowedBefore = SAFE_FORMS.map(([, , expr]) => expr);
    for (const [id, job] of Object.entries(ci.jobs)) {
      const runsOn = job["runs-on"] as string;
      if (GITHUB_HOSTED_LABELS.includes(runsOn)) continue;
      const inner = /^\$\{\{ ([\s\S]*) \}\}$/.exec(runsOn)![1]!;
      const prefix = PREFIX.exec(inner);
      expect(prefix, `${id}: runs-on starts with the hosted_only prefix`).not.toBeNull();
      const label = prefix![1]!;
      const before = `\${{ ${inner.slice(prefix![0].length)} }}`;
      expect(allowedBefore, `${id}: behind the prefix, the expression it had`).toContain(before);
      expect(GITHUB_HOSTED_LABELS).toContain(label);
      for (const context of ownRuns) {
        expect([id, evaluateValue(runsOn, context)]).toEqual([id, evaluateValue(before, context)]);
        expect([id, evaluateValue(runsOn, called(context))]).toEqual([id, label]);
      }
    }
  });

  test("every job restores the caches it restored before in ci.yml's own runs, and none when called with hosted_only: true", () => {
    for (const [id, job] of Object.entries(ci.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses === "./.github/actions/setup-ci") {
          const mode = /^\$\{\{ inputs\.hosted_only && 'none' \|\| '(save|restore)' \}\}$/.exec(String(step.with?.cache));
          expect(mode, `${id}: setup-ci's cache`).not.toBeNull();
          expect([id, mode![1]]).toEqual([id, id === "herdr-core-live" ? "restore" : setupCi.inputs.cache.default]);
          for (const context of ownRuns) {
            expect(evaluateValue(step.with!.cache, context)).toBe(mode![1]!);
            expect(evaluateValue(step.with!.cache, called(context))).toBe("none");
          }
        }
        if (step.uses?.startsWith("actions/cache")) {
          const condition = /^(.+) && !inputs\.hosted_only$/.exec(step.if ?? "");
          expect(condition, `${id}: ${step.uses} skipped under hosted_only`).not.toBeNull();
          expect([id, condition![1]]).toEqual([id, id === "herdr-core-live" ? "needs.changes.outputs.draft != 'true'" : "needs.changes.outputs.draft != 'true' && runner.environment != 'self-hosted'"]);
          for (const context of ownRuns) {
            expect(evaluateValue(step.if, context, true)).toBe(evaluateValue(condition![1], context, true));
            expect(evaluateValue(step.if, called(context), true)).toBe(false);
          }
        }
      }
    }
  });

  test("is read exactly where reviewed and passed as true only by pages.yml and release-validate.yml", () => {
    const reads: string[] = [];
    const scan = (value: unknown, path: string[]): void => {
      if (typeof value === "string") { if (/hosted_only/.test(value)) reads.push(`${path.join(".")}: ${value}`); }
      else if (Array.isArray(value)) value.forEach((e: CiStep | null, i) => scan(e, [...path, e?.id ?? e?.name ?? e?.uses?.replace(/@.*/, "") ?? String(i)]));
      else if (typeof value === "object" && value !== null) for (const [k, v] of Object.entries(value)) scan(v, [...path, k]);
    };
    for (const [k, v] of Object.entries(ci)) if (k !== "on") scan(v, [k]);
    const runner = (id: string, label: string, expr: string) => `jobs.${id}.runs-on: ${hostedOnly(label, expr)}`;
    const cache = (id: string, mode: string) => `jobs.${id}.steps../.github/actions/setup-ci.with.cache: \${{ inputs.hosted_only && 'none' || '${mode}' }}`;
    const pw = (id: string) => `jobs.${id}.steps.Cache Playwright browser.if: needs.changes.outputs.draft != 'true' && runner.environment != 'self-hosted' && !inputs.hosted_only`;
    expect(reads.sort()).toEqual([
      runner("changes", "ubuntu-24.04", LIGHT), "jobs.changes.steps.route.env.HOSTED_ONLY: ${{ inputs.hosted_only }}",
      runner("windows-install", "windows-latest", ROUTED_WINDOWS), cache("windows-install", "save"),
      runner("macos-session", "macos-15", MAC), cache("macos-session", "save"),
      runner("rust-pty-host", "ubuntu-24.04", ROUTED_RUST), cache("rust-pty-host", "save"),
      runner("herdr-core-live", "ubuntu-24.04", HC_LIVE), cache("herdr-core-live", "restore"),
      "jobs.herdr-core-live.steps.hc-cache.if: needs.changes.outputs.draft != 'true' && !inputs.hosted_only",
      runner("fast", "ubuntu-24.04", ROUTED_FAST), cache("fast", "save"),
      runner("integration", "ubuntu-24.04", ROUTED_INTEGRATION), cache("integration", "save"),
      runner("browser-main", "ubuntu-24.04", ROUTED), cache("browser-main", "save"), pw("browser-main"),
      runner("browser-other", "ubuntu-24.04", ROUTED), cache("browser-other", "save"), pw("browser-other"),
      runner("integration-browser", "ubuntu-24.04", LIGHT),
    ].sort());

    expect(ci.on["workflow_call"]!.inputs!["hosted_only"]).toMatchObject({ type: "boolean", default: false });
    const passed = workflows.flatMap(({ name, workflow }) => Object.entries(workflow.jobs).filter(([, j]) => j.uses === "./.github/workflows/ci.yml").map(([id, j]) => [name, id, (j as { with?: Record<string, unknown> }).with?.["hosted_only"]]));
    expect(passed.sort()).toEqual([["pages.yml", "validate", true], ["relay-deploy.yml", "validate", undefined], ["release-validate.yml", "ci", true]]);
    expect(findStep(ci.jobs["changes"]!, "route").env?.["HOSTED_ONLY"]).toBe("${{ inputs.hosted_only }}");
  });
});
