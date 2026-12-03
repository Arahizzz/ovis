import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  findStep, loadAction, loadWorkflow, runWorkflowStep, tempTracker, withMockServer, writeStub,
} from "./ci-workflow.test-helpers.ts";
import { CI_JOBS, matrixJobs } from "./release-ci-reuse.ts";
import { DEPLOY_ACTIONS, type Job, root, scriptProblems, type Step, stepList } from "./shell-workflow-rules.ts";

type CallJob = Job & { name?: string; with?: Record<string, unknown>; "continue-on-error"?: boolean };
interface Input { description?: string; required?: boolean; default?: unknown; type?: string }
const wrapper = loadWorkflow("release-validate.yml");
const release = loadWorkflow("release.yml");
const ciYml = loadWorkflow("ci.yml");
const job = (wf: typeof wrapper, name: string): CallJob => wf.jobs[name]! as CallJob;
const [reuse, fast, ci, verdict, publish] = [job(wrapper, "reuse"), job(wrapper, "fast"), job(wrapper, "ci"), job(wrapper, "verdict"), job(release, "publish")];
const REVALIDATE: Input = { required: false, default: false, type: "boolean" };
const READS = { contents: "read", actions: "read" };
const STATUS_FUNCTION = /\b(?:always|cancelled|failure|success)\s*\(/;
const carrying = (wf: typeof wrapper): string[] => Object.entries(wf.jobs).flatMap(([id, c]) => [
  ...("continue-on-error" in c ? [id] : []),
  ...(c.steps ?? []).flatMap((e, i) => ("continue-on-error" in e ? [`${id}.steps[${i}]`] : [])),
]);

const tracker = tempTracker("release-validate-");
const scratch = tracker.temp();
afterAll(tracker.cleanup);
const runStep = (script: string, env: Record<string, string>) => runWorkflowStep(script, scratch, env);

describe("release-validate.yml", () => {
  test("triggers, permissions, and continue-on-error are scoped strictly", () => {
    expect(Object.keys(wrapper.on).sort()).toEqual(["workflow_call", "workflow_dispatch"]);
    const call = wrapper.on["workflow_call"] as { inputs: Record<string, Input>; outputs: Record<string, { value: string }> };
    const dispatch = wrapper.on["workflow_dispatch"] as { inputs: Record<string, Input> };
    expect([Object.keys(call.inputs), Object.keys(dispatch.inputs), Object.keys(call.outputs)]).toEqual([["revalidate"], ["revalidate"], ["validated_by"]]);
    expect(call.inputs["revalidate"]).toMatchObject(REVALIDATE);
    expect(dispatch.inputs["revalidate"]).toMatchObject(REVALIDATE);
    expect(call.outputs["validated_by"]!.value).toBe("${{ jobs.verdict.outputs.validated_by }}");

    expect(Object.keys(wrapper.jobs)).toEqual(["reuse", "fast", "ci", "verdict"]);
    expect([wrapper.permissions, reuse.permissions, fast.permissions, ci.permissions, verdict.permissions]).toEqual([{ contents: "read" }, READS, undefined, READS, {}]);
    expect(JSON.stringify(wrapper)).not.toContain("secrets.");
    expect(carrying(wrapper)).toEqual(["reuse", "fast"]);
    expect([reuse["continue-on-error"], fast["continue-on-error"]]).toEqual([true, true]);
    expect(JSON.stringify(verdict)).not.toContain("needs.fast.result");
    expect(carrying(release)).toEqual([]);
  });

  test("asks about main's run on a GitHub-hosted runner with enough timeout budget", () => {
    expect([reuse["runs-on"], reuse.needs, reuse.if, reuse["continue-on-error"]]).toEqual(["ubuntu-24.04", undefined, undefined, true]);
    expect(reuse.outputs).toEqual({ green: "${{ steps.decide.outputs.green }}", run: "${{ steps.decide.outputs.run }}" });
    expect(stepList(reuse)).toEqual(["actions/checkout", "oven-sh/setup-bun", "Ask whether main's CI already passed this commit"]);
    expect(reuse.steps![0]!.with).toEqual({ ref: "${{ github.sha }}", "persist-credentials": false } as unknown as Record<string, string>);
    const setupCi = loadAction<{ inputs: Record<string, { default: string }> }>("setup-ci");
    expect(reuse.steps![1]!.uses).toBe(DEPLOY_ACTIONS[0]!);
    expect(reuse.steps![1]!.with).toEqual({ "bun-version": setupCi.inputs["bun-version"]!.default, "no-cache": true } as unknown as Record<string, string>);
    const decide = reuse.steps![2]!;
    expect([decide.id, decide.if]).toEqual(["decide", undefined]);
    expect(decide.env).toEqual({ GH_TOKEN: "${{ github.token }}", REVALIDATE: "${{ inputs.revalidate }}", RELEASE_CI_WAIT_SECONDS: "2400" });
    expect(decide.run).toContain("$(bun scripts/release-ci-reuse.ts)");
    const wait = Number(decide.env!["RELEASE_CI_WAIT_SECONDS"]);
    expect(wait).toBeGreaterThan(0);
    expect(reuse["timeout-minutes"]).toBe(45);
    expect(reuse["timeout-minutes"]! * 60).toBeGreaterThanOrEqual(wait + 240);
  });

  test("runs Fast checks itself on GitHub's runner, matching ci.yml step for step", () => {
    expect([fast.name, fast.needs, fast.if, fast["runs-on"]]).toEqual(["Fast checks (GitHub-hosted)", undefined, "${{ !inputs.revalidate }}", "ubuntu-24.04"]);
    expect(fast.outputs).toEqual({ passed: "${{ steps.passed.outputs.passed }}" });
    const passed = findStep(fast, "passed");
    expect([passed.if, passed.run]).toEqual([undefined, 'echo "passed=true" >> "$GITHUB_OUTPUT"']);
    const ids = fast.steps!.map((c) => c.id ?? c.name ?? c.run ?? c.uses);
    expect(ids.indexOf("passed")).toBe(ids.indexOf("Release guards") + 1);
    expect(fast.steps!.slice(0, ids.indexOf("passed")).every((c) => c.if === undefined)).toBe(true);
    expect(fast.steps!.slice(ids.indexOf("passed") + 1).map((c) => c.if)).toEqual(["always()"]);

    const theirs = job(ciYml, "fast");
    const UPDATE = "release-validate.yml's `fast` job is ci.yml's Fast checks: make the same change to both";
    const uploads = (c: Step): boolean => c.uses?.startsWith("actions/upload-artifact@") === true;
    const HOSTED_ONLY_CACHE = "${{ inputs.hosted_only && 'none' || 'save' }}";
    expect(findStep(theirs, (c) => c.uses === "./.github/actions/setup-ci").with!["cache"]).toBe(HOSTED_ONLY_CACHE);
    expect(findStep(fast, (c) => c.uses === "./.github/actions/setup-ci").with!["cache"]).toBe("none");
    const withoutCache = (c: Step): Step => {
      if (c.uses !== "./.github/actions/setup-ci" || (c.with?.["cache"] !== HOSTED_ONLY_CACHE && c.with?.["cache"] !== "none")) return c;
      const { cache: _cache, ...inputs } = c.with;
      return { ...c, with: inputs };
    };
    const RATCHET_STEP = "Fetch the base the ratchets compare with";
    expect(stepList(theirs)).toContain(RATCHET_STEP);
    const { EVENT_BASE: _base, ...ciEnv } = theirs.env!;
    const checks = ({ name: _n, needs: _ne, if: _i, "runs-on": _r, "continue-on-error": _m, outputs: _o, env, ...rest }: CallJob): object =>
      ({ ...rest, env: env && (({ EVENT_BASE: _eb, ...kept }) => kept)(env), steps: rest.steps!.filter((c) => c.id !== "passed" && c.name !== RATCHET_STEP).map(withoutCache).map((c) => (uploads(c) ? { ...c, with: { ...c.with, name: "" } } : c)) });
    expect(checks(fast), UPDATE).toEqual(checks(theirs));
    expect(fast["timeout-minutes"], UPDATE).toBe(theirs["timeout-minutes"]!);
    expect(fast.env, UPDATE).toEqual(ciEnv);
    const fixtureStep = fast.steps!.findIndex((s) => s.id === "upgrade-fixtures");
    const fastCheck = fast.steps!.findIndex((s) => s.run === "bun run check fast");
    expect(fixtureStep).toBeGreaterThanOrEqual(0);
    expect(fixtureStep).toBeLessThan(fastCheck);
    expect(stepList({ ...fast, steps: fast.steps!.filter((s) => s.id !== "upgrade-fixtures") })).toEqual([
      "actions/checkout", "./.github/actions/setup-ci", "bun install --frozen-lockfile",
      "bun run check fast", "Release guards", "Say that Fast checks passed", "Preserve check report and verification logs",
    ]);
    expect(JSON.stringify(checks(theirs)), UPDATE).not.toMatch(/\b(?:needs|matrix|strategy)\./);
    expect([ciYml.env, (ciYml as { defaults?: unknown }).defaults], UPDATE).toEqual([wrapper.env, (wrapper as { defaults?: unknown }).defaults]);
    const uploadNames = (c: Job): string[] => (c.steps ?? []).filter(uploads).map((u) => u.with!["name"]!);
    expect(uploadNames(theirs)).toEqual(["check-fast-${{ github.run_id }}-${{ github.run_attempt }}"]);
    expect(uploadNames(fast)).toEqual(["check-fast-hosted-${{ github.run_id }}-${{ github.run_attempt }}"]);
    expect(Object.values(ciYml.jobs).flatMap(uploadNames)).not.toContain(uploadNames(fast)[0]!);
  });

  test("calls ci.yml with hosted_only, ends in an always() verdict, and has no script problems", () => {
    expect([ci.needs, ci.if, ci.uses, ci.with?.["hosted_only"]]).toEqual(["reuse", "${{ !cancelled() && (inputs.revalidate || needs.reuse.result != 'success' || needs.reuse.outputs.green != 'true') }}", "./.github/workflows/ci.yml", true]);
    expect([verdict.needs, verdict.if, verdict["runs-on"]]).toEqual([["reuse", "fast", "ci"], "${{ always() }}", "ubuntu-24.04"]);
    expect(verdict["timeout-minutes"]).toBeGreaterThan(0);
    expect(verdict.outputs).toEqual({ validated_by: "${{ steps.verdict.outputs.validated_by }}" });
    expect(verdict.steps).toHaveLength(1);
    expect([verdict.steps![0]!.id, verdict.steps![0]!.if]).toEqual(["verdict", undefined]);
    expect(verdict.steps![0]!.env).toEqual({
      CI_RESULT: "${{ needs.ci.result }}", FAST_PASSED: "${{ needs.fast.outputs.passed }}", REUSE_RESULT: "${{ needs.reuse.result }}",
      REUSE_GREEN: "${{ needs.reuse.outputs.green }}", REUSE_RUN: "${{ needs.reuse.outputs.run }}", REVALIDATE: "${{ inputs.revalidate }}",
    });
    expect(scriptProblems(wrapper)).toEqual([]);
    for (const c of Object.values(wrapper.jobs)) for (const { run } of c.steps ?? []) expect(run ?? "").not.toContain("${{");
  });
});

describe("release.yml", () => {
  const after = (name: string): string[] => {
    const found = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const [id, c] of Object.entries(release.jobs)) {
        if (!found.has(id) && [c.needs ?? []].flat().some((n) => n === name || found.has(n))) { found.add(id); grew = true; }
      }
    }
    return [...found];
  };

  test("validates through release-validate.yml and publishes only after validate, pty-sidecar and server binaries", () => {
    const validate = job(release, "validate");
    expect([validate.uses, validate.needs, validate.if, validate.with, validate.permissions]).toEqual(["./.github/workflows/release-validate.yml", "preflight", undefined, { revalidate: "${{ inputs.revalidate }}" }, READS]);
    expect((release.on["workflow_dispatch"] as { inputs: Record<string, Input> }).inputs["revalidate"]).toMatchObject(REVALIDATE);
    expect(Object.entries(release.jobs).filter(([, c]) => c.uses?.endsWith("/ci.yml")).map(([id]) => id)).toEqual([]);

    expect([publish.needs, publish.if, release.jobs["pty-sidecar"]!.if]).toEqual([["validate", "pty-sidecar", "server-binary-sign", "server-binary-attest"], undefined, undefined]);
    const guard = publish.steps![0]!;
    expect([guard.name, guard.if, guard.uses, guard.env]).toEqual(["Require a validated commit", undefined, undefined, { VALIDATED_BY: "${{ needs.validate.outputs.validated_by }}" }]);
    expect(stepList(publish).indexOf("Publish the validated commit")).toBeGreaterThan(0);
    expect(publish.steps!.filter((c) => c.run?.includes("gh release create")).map((c) => c.name)).toEqual(["Publish the validated commit"]);
    expect(publish.steps!.every((c) => c.if === undefined)).toBe(true);
  });

  test("gives a token that can tag only to publish and later jobs, none carrying a status function", () => {
    const writes = (c: Job, wf: Pick<typeof release, "permissions"> = release): string[] => {
      const granted: unknown = c.permissions ?? wf.permissions;
      if (granted === "read-all") return [];
      if (typeof granted !== "object" || granted === null) return [String(granted)];
      return Object.entries(granted).filter(([, a]) => a !== "read" && a !== "none").map(([scope]) => scope);
    };
    expect(release.permissions).toEqual({ contents: "read" });
    const later = after("publish");
    expect(later.sort()).toEqual(["desktop", "mac-dmg", "shell-attach", "shell-build", "shell-deploy", "windows-app"]);
    const published = ["publish", ...later];
    expect(Object.entries(release.jobs).filter(([id]) => !published.includes(id)).map(([id, c]) => [id, writes(c)] as const)).toEqual([
      ["preflight", []], ["validate", []], ["pty-sidecar", ["id-token", "attestations"]],
      ["server-binary", []], ["server-binary-sign", []], ["server-binary-attest", ["id-token", "attestations"]],
    ]);
    expect(release.jobs["pty-sidecar"]!.permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" });
    expect(writes(publish)).toEqual(["contents"]);
    expect(writes({ permissions: { contents: "write", actions: "read", packages: "none" } })).toEqual(["contents"]);
    expect(writes({}, { permissions: { contents: "write" } })).toEqual(["contents"]);
    expect(writes({ permissions: {} }, { permissions: { contents: "write" } })).toEqual([]);
    expect(writes({}, {})).toEqual(["undefined"]);
    expect([writes({ permissions: "write-all" as unknown as Record<string, string> }), writes({ permissions: "read-all" as unknown as Record<string, string> })]).toEqual([["write-all"], []]);
    expect(published.filter((id) => STATUS_FUNCTION.test(release.jobs[id]!.if ?? ""))).toEqual([]);
    expect([STATUS_FUNCTION.test("always() && x"), STATUS_FUNCTION.test("${{ !cancelled() }}"), STATUS_FUNCTION.test("github.repository == 'devswha/ovis' && github.ref == 'refs/heads/main'")]).toEqual([true, true, false]);
  });
});

describe.skipIf(process.platform === "win32")("the reuse job's answer", () => {
  const decide = findStep(reuse, "decide").run!;
  const NO = "green=false\nrun=\n";

  async function answer(stdout: string, exit = 0): Promise<{ code: number; output: string; called: string }> {
    const bin = tracker.temp("bin-");
    writeStub(bin, "bun", 'printf \'%s\\n\' "$*" > "$FAKE_CALLED"\nprintf \'%s\' "$FAKE_STDOUT"\nexit "$FAKE_EXIT"\n');
    const called = join(bin, "called");
    const result = await runStep(decide, { PATH: `${bin}:/usr/bin:/bin`, FAKE_STDOUT: stdout, FAKE_EXIT: String(exit), FAKE_CALLED: called });
    return { code: result.code, output: result.output, called: existsSync(called) ? readFileSync(called, "utf8") : "" };
  }

  test("passes on a yes with its run id, and writes a no for any failure, crash, malformed output, or missing bun", async () => {
    expect(await answer("green=true\nrun=42426987381\n")).toEqual({ code: 0, output: "green=true\nrun=42426987381\n", called: "scripts/release-ci-reuse.ts\n" });
    expect((await answer("green=true\nrun=7")).output).toBe("green=true\nrun=7\n");
    for (const [stdout, exit] of [
      ["green=false\nrun=\n", 0], ["green=false\nrun=42426987381\n", 0], ["", 0], ["", 1], ["", 127],
      ["green=true\nrun=42426987381\n", 1], ["green=true\nrun=42426987381\n", 139],
      ["green=true\n", 0], ["green=true\nrun=\n", 0], ["run=42426987381\n", 0], ["run=42426987381\ngreen=true\n", 0],
      ["green=true\nrun=0\n", 0], ["green=true\nrun=042\n", 0], ["green=true\nrun=42a\n", 0], ["green=true\nrun=-1\n", 0], ["green=true\nrun=4 2\n", 0],
      ["green=True\nrun=42\n", 0], ["green=true \nrun=42\n", 0], [" green=true\nrun=42\n", 0], ["green=true\r\nrun=42\r\n", 0],
      ["green=true\nrun=42\nvalidated_by=ci\n", 0], ["x=1\ngreen=true\nrun=42\n", 0], ["green=true\nrun=42\n\ngreen=true\n", 0], ["green<<EOF\ntrue\nEOF\nrun=42\n", 0],
      ["green=true\nrun=42\ngreen=false\n", 0],
    ] as const) {
      const result = await answer(stdout, exit);
      expect([stdout, exit, result.code, result.output]).toEqual([stdout, exit, 0, NO]);
    }
    const missing = await runStep(decide, { PATH: "/usr/bin:/bin" });
    expect([missing.code, missing.output]).toEqual([0, NO]);
  }, 60_000);

  test("with the script itself: a green run of main is a yes, a failed one and a GitHub that fails are a no", async () => {
    const REPO = "devswha/ovis";
    const SHA = "c99017754cb330143589afb2f74473828b86615e";
    const RUN = 42426987381;
    const listed = (conclusion: string) => ({
      total_count: 1,
      workflow_runs: [{ id: RUN, path: ".github/workflows/ci.yml", event: "push", head_branch: "main", head_sha: SHA, status: "completed", conclusion, run_attempt: 1, repository: { full_name: REPO }, head_repository: { full_name: REPO } }],
    });
    const names = [...CI_JOBS, ...matrixJobs(3)];
    const passed = { total_count: names.length, jobs: names.map((name) => ({ name, run_id: RUN, run_attempt: 1, head_sha: SHA, status: "completed", conclusion: "success" })) };
    const ask = (respond: (url: URL) => Response) => {
      const paths: string[] = [];
      return withMockServer(
        (request) => { const url = new URL(request.url); paths.push(url.pathname); return respond(url); },
        async (url) => {
          const result = await runWorkflowStep(decide, root, {
            HOME: scratch, RUNNER_TEMP: scratch, GITHUB_API_URL: url, GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA, GH_TOKEN: "t0ken", REVALIDATE: "false", RELEASE_CI_WAIT_SECONDS: "0",
          }, join(scratch, `ask-out-${Math.random()}`));
          return { ...result, paths };
        },
      );
    };
    const green = await ask((u) => Response.json(u.pathname.endsWith("/jobs") ? passed : listed("success")));
    expect([green.code, green.output]).toEqual([0, `green=true\nrun=${RUN}\n`]);
    expect(green.paths).toEqual([`/repos/${REPO}/actions/workflows/ci.yml/runs`, `/repos/${REPO}/actions/runs/${RUN}/jobs`]);
    expect(green.log).toContain(`::notice title=Release validation::main's CI run ${RUN} passed this commit`);
    const red = await ask((u) => Response.json(u.pathname.endsWith("/jobs") ? passed : listed("failure")));
    expect([red.code, red.output]).toEqual([0, NO]);
    expect(red.log).toContain(`::warning title=Release validation::Running CI in this run: main's run ${RUN} ended "failure".`);
    const down = await ask(() => new Response("down", { status: 503 }));
    expect([down.code, down.output]).toEqual([0, NO]);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("the verdict", () => {
  const script = verdict.steps![0]!.run!;
  const guard = publish.steps![0]!.run!;
  const RESULTS = ["success", "failure", "cancelled", "skipped", ""];
  const PASSED = ["true", "", "false", "TRUE", "success"];
  interface Case { ci: string; fast: string; reuse: string; green: string; run: string; revalidate: string }
  const decide = (c: Case) => runStep(script, { CI_RESULT: c.ci, FAST_PASSED: c.fast, REUSE_RESULT: c.reuse, REUSE_GREEN: c.green, REUSE_RUN: c.run, REVALIDATE: c.revalidate });
  const publishes = async (validatedBy: string): Promise<boolean> => (await runStep(guard, { VALIDATED_BY: validatedBy })).code === 0;
  const handed = (r: { code: number; output: string }): string => (r.code === 0 ? /^validated_by=(.*)\n$/.exec(r.output)?.[1] ?? "" : "");
  const yes: Case = { ci: "skipped", fast: "true", reuse: "success", green: "true", run: "42426987381", revalidate: "false" };
  const no: Case = { ...yes, green: "false", run: "" };

  test("names ci.yml when it passed, names main's run when verified, and explains missing fields on refusal", async () => {
    const cases: Case[] = RESULTS.flatMap((reuseResult) => PASSED.flatMap((fastResult) =>
      ([["true", "42426987381"], ["false", ""], ["", ""]] as const).flatMap(([green, run]) =>
        ["false", "true"].map((revalidate) => ({ ci: "success", fast: fastResult, reuse: reuseResult, green, run, revalidate })),
      ),
    ));
    for (const r of await Promise.all(cases.map(decide))) expect([r.code, r.output]).toEqual([0, "validated_by=ci\n"]);

    const ok = await decide(yes);
    expect([ok.code, ok.output]).toEqual([0, "validated_by=main-run-42426987381\n"]);
    expect(ok.log).toContain("Validated by main-run-42426987381");

    const missing = await decide({ ...yes, fast: "" });
    expect([missing.code, missing.output]).toEqual([1, ""]);
    expect(missing.log).toBe("::error::Not validated: ci.yml ended 'skipped' in this run, and main's own run was not verified with Fast checks passed here (revalidate 'false', its job 'success', green 'true', run '42426987381', Fast checks passed '').\n");
  }, 60_000);

  test.each([
    ["main's run verified, Fast checks passed here, ci.yml skipped", yes, "main-run-42426987381"],
    ["main's run verified, Fast checks wrote no answer", { ...yes, fast: "" }, ""],
    ["main's run verified, Fast checks' result where answer belongs", { ...yes, fast: "success" }, ""],
    ["main's run verified, Fast checks' answer in another spelling", { ...yes, fast: "TRUE" }, ""],
    ["no verified run, ci.yml passed", { ...no, ci: "success" }, "ci"],
    ["no verified run, ci.yml failed", { ...no, ci: "failure" }, ""],
    ["no verified run, cancelled while ci.yml ran", { ...no, ci: "cancelled" }, ""],
    ["no verified run, cancelled before ci.yml started", no, ""],
    ["reuse job failed, ci.yml passed", { ...no, ci: "success", reuse: "failure", green: "" }, "ci"],
    ["reuse job failed, ci.yml failed", { ...no, ci: "failure", reuse: "failure", green: "" }, ""],
    ["reuse job timed out, cancelled before ci.yml", { ...no, reuse: "cancelled", green: "" }, ""],
    ["Fast checks passed here without verified run", no, ""],
    ["no verified run, Fast checks failed, ci.yml passed", { ...no, ci: "success", fast: "" }, "ci"],
    ["ci.yml failed although main's run verified", { ...yes, ci: "failure" }, ""],
    ["ci.yml cancelled although main's run verified", { ...yes, ci: "cancelled" }, ""],
    ["ci.yml passed although Fast checks failed", { ...yes, ci: "success", fast: "" }, "ci"],
    ["yes from reuse job that did not succeed", { ...yes, reuse: "failure" }, ""],
    ["yes without run id", { ...yes, run: "" }, ""],
    ["run id without yes", { ...yes, green: "" }, ""],
    ["revalidate, and ci.yml passed", { ...no, ci: "success", revalidate: "true" }, "ci"],
    ["revalidate, and ci.yml failed", { ...no, ci: "failure", revalidate: "true" }, ""],
    ["revalidate, and ci.yml skipped despite verified run", { ...yes, revalidate: "true" }, ""],
    ["everything skipped", { ci: "skipped", fast: "", reuse: "skipped", green: "", run: "", revalidate: "false" }, ""],
    ["nothing known", { ci: "", fast: "", reuse: "", green: "", run: "", revalidate: "" }, ""],
  ] as [string, Case, string][])("%s", async (_name, c, validatedBy) => {
    const result = await decide(c);
    expect(handed(result)).toBe(validatedBy);
    expect(result.code === 0).toBe(validatedBy !== "");
    if (!validatedBy) { expect(result.output).toBe(""); expect(result.log).toContain("::error::Not validated:"); }
    expect(await publishes(handed(result))).toBe(validatedBy !== "");
  });

  test("writes validated_by in those two cases only, for every combination of results", async () => {
    const cases: Case[] = [];
    for (const ciResult of RESULTS) for (const fastResult of PASSED) for (const reuseResult of RESULTS) {
      for (const green of ["true", "false", "", "TRUE"]) for (const run of ["42426987381", "", "0", "42a", "4 2", "-1"]) {
        for (const revalidate of ["false", "true", ""]) cases.push({ ci: ciResult, fast: fastResult, reuse: reuseResult, green, run, revalidate });
      }
    }
    const results: Array<{ code: number; output: string }> = [];
    for (let at = 0; at < cases.length; at += 32) results.push(...await Promise.all(cases.slice(at, at + 32).map(decide)));
    const wrong: string[] = [];
    const named = { ci: 0, main: 0 };
    cases.forEach((c, i) => {
      const { code, output } = results[i]!;
      const verified = c.ci === "skipped" && c.fast === "true" && c.reuse === "success" && c.green === "true" && c.run === "42426987381" && c.revalidate === "false";
      const expected = c.ci === "success" ? "validated_by=ci\n" : verified ? "validated_by=main-run-42426987381\n" : "";
      if (output !== expected || (code === 0) !== (expected !== "")) wrong.push(`${JSON.stringify(c)}: exit ${code}, wrote ${JSON.stringify(output)}`);
      if (output === "validated_by=ci\n") named.ci += 1; else if (output !== "") named.main += 1;
    });
    expect(wrong).toEqual([]);
    expect(cases).toHaveLength(9000);
    expect(named).toEqual({ ci: 1800, main: 1 });
  }, 120_000);

  test("publish refuses every name but the verdict's two", async () => {
    for (const name of ["ci", "main-run-42426987381", "main-run-1"]) expect([name, await publishes(name)]).toEqual([name, true]);
    for (const name of ["", " ", "CI", "ci ", " ci", "ci\n", "cid", "success", "skipped", "true", "main-run-", "main-run", "main-run-x", "main-run-1a", "main-run--1", "main-run-1 ", "run-1", "ci|main-run-1", "main-run-1\nci", "x\nci"]) {
      const result = await runStep(guard, { VALIDATED_BY: name });
      expect([name, result.code]).toEqual([name, 1]);
      expect(result.log).toContain("::error::validate ended without naming what validated this commit; refusing to publish it.");
    }
  }, 60_000);
});
