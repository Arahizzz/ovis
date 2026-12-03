import { afterEach, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  findStep, HOSTED_ONLY_LIGHT, initGitRepo, loadWorkflow, MAC_PULL_REQUEST, runWorkflowStep, spawnText,
  tempTracker, withMockServer, withTempDir, writeStub,
} from "./ci-workflow.test-helpers.ts";
import {
  CI_JOBS, CI_MATRIX_JOB, CI_SHARD_COUNTS, CI_WORKFLOW, type Finding, type Get, jobsFinding, jobsPath, main,
  matrixJobs, namesProblem, outputLines, pushRun, type Run, reuse, runProblem, runsPath,
} from "./release-ci-reuse.ts";
import { root, runScript } from "./shell-workflow-rules.ts";
import { files, read } from "./source-scan.ts";

const REPO = "devswha/ovis";
const SHA = "c99017754cb330143589afb2f74473828b86615e";
const RUN = 42426987381;
const commit = { repository: REPO, sha: SHA };
const ONE_JOB = "Browser regression (other scripts)";
const split = (names: string[]): string[] => names.flatMap((n) => (n === ONE_JOB ? [1, 2, 3].map((p) => `${ONE_JOB.slice(0, -1)} ${p}/3)`) : [n]));
const SELF_HOSTED = split([
  "Detect changes", "herdr-core live contract", "Browser regression (ui-regression)", "Native macOS session identity",
  ONE_JOB, "Integration tests", "Native Windows install", "Fast checks", "Rust PTY host", "Integration and browser",
]);
const HOSTED = [...SELF_HOSTED.filter((n) => !n.startsWith("Browser regression (other scripts ")), ...[3, 4, 1, 2].map((s) => `Browser regression (other scripts ${s}/4)`)];

type Fields = Record<string, unknown>;
const listedRun = (over: Fields = {}): Fields => ({
  id: RUN, name: "CI", path: ".github/workflows/ci.yml", event: "push", head_branch: "main", head_sha: SHA,
  status: "completed", conclusion: "success", run_attempt: 1, repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...over,
});
const runs = (...list: unknown[]) => ({ total_count: list.length, workflow_runs: list });
const listedJob = (name: string, over: Fields = {}): Fields => ({ id: 128567271573, run_id: RUN, run_attempt: 1, head_sha: SHA, status: "completed", conclusion: "success", name, ...over });
const jobs = (list: unknown[]) => ({ total_count: list.length, jobs: list });
const passed = (names: string[], over: Fields = {}) => jobs(names.map((n) => listedJob(n, over)));
const withJob = (names: string[], changed: Record<string, Fields | null>) => jobs(names.flatMap((n) => (changed[n] === null ? [] : [listedJob(n, changed[n] ?? {})])));

const completed: Run = { id: RUN, status: "completed", conclusion: "success", attempt: 1 };
const running: Run = { id: RUN, status: "in_progress", conclusion: null, attempt: 1 };
const yes: Finding = { answer: "yes", run: RUN };
const why = (f: Finding): string => (f.answer === "yes" ? "yes" : f.why);

describe("the run GitHub lists and its state", () => {
  it("accepts the single push run on main, builds narrow query paths, and refuses invalid/truncated/mismatched lists", () => {
    expect(pushRun(runs(listedRun()), commit)).toEqual(completed);
    expect(pushRun(runs(listedRun({ status: "in_progress", conclusion: null, run_attempt: 2 })), commit)).toEqual({ id: RUN, status: "in_progress", conclusion: null, attempt: 2 });
    expect(runsPath(commit)).toBe(`/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${SHA}&event=push&branch=main&per_page=100`);
    expect(jobsPath(commit, RUN)).toBe(`/repos/${REPO}/actions/runs/${RUN}/jobs?filter=latest&per_page=100`);
    expect(pushRun(runs(), commit)).toBe("main has no push run of ci.yml for this commit");
    expect(pushRun(runs(listedRun(), listedRun({ id: RUN + 1 })), commit)).toBe("main has 2 push runs of ci.yml for this commit");

    for (const [field, value] of [
      ["path", ".github/workflows/pages.yml"], ["path", undefined], ["event", "workflow_dispatch"], ["event", "pull_request"], ["event", "schedule"],
      ["head_branch", "release"], ["head_branch", "refs/heads/main"], ["head_branch", null], ["head_sha", "b".repeat(40)], ["head_sha", SHA.slice(0, 12)],
      ["repository", { full_name: "someone/ovis" }], ["repository", null], ["head_repository", { full_name: "someone/ovis" }], ["head_repository", null], ["head_repository", { full_name: null }],
    ] as const) {
      const refused = pushRun(runs(listedRun({ [field]: value })), commit);
      expect(typeof refused).toBe("string");
      expect(refused as string).toStartWith(`run ${RUN}: ${field} is `);
    }
    expect(pushRun(runs(listedRun()), { repository: "someone/ovis", sha: SHA })).toBe(`run ${RUN}: repository is "${REPO}", not someone/ovis`);
    expect(pushRun(runs(listedRun()), { repository: REPO, sha: "b".repeat(40) })).toBe(`run ${RUN}: head_sha is "${SHA}", not ${"b".repeat(40)}`);
    for (const over of [{ id: undefined }, { id: String(RUN) }, { id: 0 }, { id: 1.5 }]) expect(pushRun(runs(listedRun(over)), commit)).toBe("the run GitHub listed has no id");
    for (const over of [{ status: undefined }, { status: 1 }, { conclusion: undefined }, { conclusion: true }, { run_attempt: undefined }, { run_attempt: "1" }, { run_attempt: -1 }]) {
      expect(pushRun(runs(listedRun(over)), commit)).toBe(`run ${RUN} has no status, conclusion or run_attempt`);
    }
    for (const ans of [null, undefined, "", [], [listedRun()], {}, { workflow_runs: [listedRun()] }, { total_count: "1", workflow_runs: [listedRun()] }, { total_count: 1, workflow_runs: {} }, { total_count: 1, workflow_runs: null }]) {
      expect(pushRun(ans, commit)).toBe("GitHub's list of runs is not { total_count, workflow_runs }");
    }
    expect(pushRun({ total_count: 2157, workflow_runs: Array.from({ length: 100 }, () => listedRun()) }, commit)).toBe("GitHub listed 100 of 2157 runs");
    expect(pushRun({ total_count: 2, workflow_runs: [listedRun()] }, commit)).toBe("GitHub listed 1 of 2 runs");
    expect(pushRun({ total_count: 0, workflow_runs: [listedRun()] }, commit)).toBe("GitHub listed 1 of 0 runs");
    for (const e of [null, "run", 7, [listedRun()]]) expect(pushRun(runs(e), commit)).toBe("the run GitHub listed has no id");
  });

  it("evaluates runProblem for completed, running, failed, non-passing, attempt>2, and non-waitable statuses", () => {
    for (const run of [completed, { ...completed, attempt: 2 }, running, { ...running, status: "queued" }]) expect(runProblem(run)).toBeNull();
    for (const c of ["failure", "timed_out", "startup_failure"]) expect(runProblem({ ...completed, conclusion: c })).toEqual({ answer: "no", why: `main's run ${RUN} ended ${JSON.stringify(c)}`, failed: true });
    for (const c of ["cancelled", "skipped", "action_required", "neutral", "stale", "", null]) expect(runProblem({ ...completed, conclusion: c })).toEqual({ answer: "no", why: `main's run ${RUN} ended ${JSON.stringify(c)}` });
    for (const attempt of [3, 4, 0]) for (const run of [completed, running]) expect(runProblem({ ...run, attempt })).toEqual({ answer: "no", why: `main's run ${RUN} is on attempt ${attempt}, and only a first or second attempt counts` });
    for (const status of ["pending", "waiting", "requested", "action_required", "", "COMPLETED"]) expect(runProblem({ ...running, status })).toEqual({ answer: "no", why: `main's run ${RUN} is ${JSON.stringify(status)}, which is not a run to wait for` });
  });
});

describe("the run's jobs and names", () => {
  it("validates jobsFinding across passing, non-passing, missing/extra/duplicate, mismatched, malformed, and running states", () => {
    expect(jobsFinding(passed(SELF_HOSTED), completed, commit)).toEqual(yes);
    expect(jobsFinding(passed(HOSTED), completed, commit)).toEqual(yes);
    expect(jobsFinding(passed(SELF_HOSTED, { run_attempt: 2 }), { ...completed, attempt: 2 }, commit)).toEqual(yes);

    for (const conclusion of ["skipped", "failure", "cancelled", "timed_out", "neutral", null]) {
      const failed = conclusion === "failure" || conclusion === "timed_out" ? { failed: true as const } : {};
      for (const name of SELF_HOSTED) {
        expect(jobsFinding(withJob(SELF_HOSTED, { [name]: { conclusion } }), completed, commit))
          .toEqual({ answer: "no", why: `${JSON.stringify(name)} ended ${JSON.stringify(conclusion)} in main's run ${RUN}`, ...failed });
      }
    }
    for (const name of SELF_HOSTED) {
      const f = jobsFinding(withJob(SELF_HOSTED, { [name]: null }), completed, commit);
      expect([f.answer, why(f).startsWith(`run ${RUN}: the jobs are not ci.yml's (`)]).toEqual(["no", true]);
    }
    expect(why(jobsFinding(withJob(SELF_HOSTED, { "Fast checks": null }), completed, commit))).toBe(`run ${RUN}: the jobs are not ci.yml's (missing "Fast checks")`);
    expect(why(jobsFinding(jobs([]), completed, commit))).toContain('missing "Detect changes"');
    expect(why(jobsFinding(passed([...SELF_HOSTED, "Deploy"]), completed, commit))).toBe(`run ${RUN}: the jobs are not ci.yml's (not ci.yml's, or there twice: "Deploy")`);
    expect(why(jobsFinding(passed([...SELF_HOSTED, "Fast checks"]), completed, commit))).toBe(`run ${RUN}: the jobs are not ci.yml's (not ci.yml's, or there twice: "Fast checks")`);
    expect(why(jobsFinding(passed(SELF_HOSTED.map((n) => (n === "Fast checks" ? "fast checks" : n))), completed, commit))).toBe(`run ${RUN}: the jobs are not ci.yml's (missing "Fast checks"; not ci.yml's, or there twice: "fast checks")`);
    expect(jobsFinding(passed(SELF_HOSTED.map((n) => `validate / ${n}`)), completed, commit).answer).toBe("no");

    for (const over of [{ run_id: RUN + 1 }, { run_id: String(RUN) }, { run_id: undefined }, { run_attempt: 2 }, { run_attempt: undefined }, { head_sha: "b".repeat(40) }, { head_sha: undefined }]) {
      expect(jobsFinding(withJob(SELF_HOSTED, { "Fast checks": over }), completed, commit)).toEqual({ answer: "no", why: `job "Fast checks" is not of attempt 1 of run ${RUN} for this commit` });
    }
    expect(jobsFinding(passed(SELF_HOSTED), { ...completed, attempt: 2 }, commit).answer).toBe("no");
    for (const ans of [null, undefined, [], {}, { jobs: [] }, { total_count: 10 }, { total_count: "0", jobs: [] }, { total_count: 0, jobs: {} }]) {
      expect(jobsFinding(ans, completed, commit)).toEqual({ answer: "no", why: `GitHub's list of the jobs of run ${RUN} is not { total_count, jobs }` });
    }
    expect(jobsFinding({ total_count: 104, jobs: passed(SELF_HOSTED).jobs }, completed, commit)).toEqual({ answer: "no", why: `GitHub listed 12 of the 104 jobs of run ${RUN}` });
    expect(jobsFinding({ total_count: 9, jobs: passed(SELF_HOSTED).jobs }, completed, commit).answer).toBe("no");
    for (const e of [null, "job", { ...listedJob("Fast checks"), name: undefined }, { ...listedJob("Fast checks"), status: undefined }, { ...listedJob("Fast checks"), conclusion: undefined }, { ...listedJob("Fast checks"), conclusion: 0 }]) {
      expect(jobsFinding(jobs([...passed(SELF_HOSTED).jobs.slice(1), e]), completed, commit)).toEqual({ answer: "no", why: `a job of run ${RUN} has no name, status or conclusion` });
    }
    expect(jobsFinding(withJob(SELF_HOSTED, { "Fast checks": { status: "in_progress", conclusion: null } }), completed, commit))
      .toEqual({ answer: "no", why: `"Fast checks" is "in_progress" although run ${RUN} is completed` });

    const wait: Finding = { answer: "wait", why: `main's run ${RUN} is in_progress and no job of it has failed` };
    expect(jobsFinding(jobs([]), running, commit)).toEqual(wait);
    expect(jobsFinding(withJob(SELF_HOSTED, { "Fast checks": { status: "in_progress", conclusion: null }, "Integration and browser": null }), running, commit)).toEqual(wait);
    expect(jobsFinding(withJob(SELF_HOSTED, { "Integration tests": { status: "queued", conclusion: null } }), running, commit)).toEqual(wait);
    expect(jobsFinding(passed(SELF_HOSTED), running, commit)).toEqual(wait);
    expect(jobsFinding(jobs([]), { ...running, status: "queued" }, commit)).toEqual({ answer: "wait", why: `main's run ${RUN} is queued and no job of it has failed` });
    for (const c of ["failure", "cancelled", "skipped"]) {
      expect(jobsFinding(withJob(SELF_HOSTED, { "Native macOS session identity": { conclusion: c }, "Integration tests": { status: "in_progress", conclusion: null } }), running, commit))
        .toEqual({ answer: "no", why: `"Native macOS session identity" ended "${c}" in main's run ${RUN}`, ...(c === "failure" ? { failed: true as const } : {}) });
    }
  });

  it("validates CI_JOBS, matrixJobs, and namesProblem for 3/4/5 shard sets and invalid shards", () => {
    const fixed = SELF_HOSTED.filter((n) => !n.startsWith("Browser regression (other scripts "));
    const shards = (...list: string[]) => [...fixed, ...list.map((s) => `Browser regression (other scripts${s})`)];
    expect([...CI_JOBS, ...matrixJobs(3)].sort()).toEqual([...SELF_HOSTED].sort());
    expect([...CI_JOBS, ...matrixJobs(4)].sort()).toEqual([...HOSTED].sort());
    expect(matrixJobs(1)).toEqual(["Browser regression (other scripts)"]);
    expect(matrixJobs(3)).toEqual([1, 2, 3].map((s) => `Browser regression (other scripts ${s}/3)`));
    expect(matrixJobs(4)).toEqual([1, 2, 3, 4].map((s) => `Browser regression (other scripts ${s}/4)`));
    for (const r of ["Fast checks", "Integration and browser", "Native Windows install"]) expect(CI_JOBS).toContain(r);

    for (const list of [[" 1/3", " 2/3", " 3/3"], [" 3/3", " 1/3", " 2/3"], [" 1/4", " 2/4", " 3/4", " 4/4"], [" 1/5", " 2/5", " 3/5", " 4/5", " 5/5"], [" 3/4", " 1/4", " 2/4", " 4/4"]]) {
      expect(namesProblem(shards(...list))).toBeNull();
    }
    const neither = `the jobs are not ci.yml's ("Browser regression (other scripts)" is neither all of 1/3 to 3/3 nor all of 1/4 to 4/4 nor all of 1/5 to 5/5)`;
    for (const list of [[], [" 1/4", " 2/4", " 3/4"], [" 2/4", " 3/4", " 4/4"], [" 1/3", " 2/3"], [" 1/3", " 2/3", " 3/3", " 1/4", " 2/4", " 3/4", " 4/4"], [" 3/3", " 1/4"]]) {
      expect(namesProblem(shards(...list))).toBe(neither);
    }
    for (const list of [[""], ["", " 1/3", " 2/3", " 3/3"], [" 1/3", " 2/3", " 3/3", " 3/3"], [" 1/4", " 2/4", " 3/4", " 4/4", " 4/4"], ["", ""], [" 1/2", " 2/2"], [" 1/4", " 2/4", " 3/4", " 4/4", " 5/4"], [" 0/4", " 1/4", " 2/4", " 3/4"], [" 1/1"], ["  1/4", " 2/4", " 3/4", " 4/4"]]) {
      expect(namesProblem(shards(...list))).toStartWith("the jobs are not ci.yml's (not ci.yml's, or there twice: ");
    }
  });
});

function clock() {
  let now = 1_700_000_000_000;
  const slept: number[] = [];
  const logged: string[] = [];
  return { now: () => now, sleep: async (ms: number) => { slept.push(ms); now += ms; }, log: (l: string) => { logged.push(l); }, slept, logged };
}

function github(answers: { runs: unknown[]; jobs?: unknown[] }) {
  const calls: string[] = [];
  const seen = { runs: 0, jobs: 0 };
  const read = async (path: string): Promise<unknown> => {
    calls.push(path);
    const kind = path === runsPath(commit) ? "runs" : path === jobsPath(commit, RUN) ? "jobs" : null;
    if (!kind) throw new Error(`unexpected path ${path}`);
    const list = answers[kind] ?? [];
    const ans = list[Math.min(seen[kind]++, list.length - 1)];
    if (ans instanceof Error) throw ans;
    return ans;
  };
  return { read, calls };
}

const WAIT = 2_400_000;
const going = runs(listedRun({ status: "in_progress", conclusion: null }));
const some = withJob(SELF_HOSTED, { "Integration tests": { status: "in_progress", conclusion: null }, "Integration and browser": null });

describe("waiting for main's run, environment, and $GITHUB_OUTPUT", () => {
  it("waits, polls, stops on failure or deadline, and retries transient GitHub errors", async () => {
    const t0 = clock(), a0 = github({ runs: [runs(listedRun())], jobs: [passed(SELF_HOSTED)] });
    expect(await reuse(commit, a0.read, WAIT, t0)).toEqual({ green: true, run: RUN, why: `main's CI run ${RUN} passed this commit` });
    expect([a0.calls, t0.slept]).toEqual([[runsPath(commit), jobsPath(commit, RUN)], []]);

    const t1 = clock(), a1 = github({ runs: [runs(listedRun({ status: "queued", conclusion: null })), going, going, runs(listedRun())], jobs: [jobs([]), some, passed(SELF_HOSTED)] });
    expect(await reuse(commit, a1.read, WAIT, t1)).toEqual({ green: true, run: RUN, why: `main's CI run ${RUN} passed this commit` });
    expect([t1.slept, t1.logged]).toEqual([[20_000, 20_000, 20_000], [`main's run ${RUN} is queued and no job of it has failed; asking again`, `main's run ${RUN} is in_progress and no job of it has failed; asking again`, `main's run ${RUN} is in_progress and no job of it has failed; asking again`]]);

    const tFail = clock();
    const failedJob = withJob(SELF_HOSTED, { "Browser regression (ui-regression)": { conclusion: "failure" }, "Integration and browser": null });
    expect(await reuse(commit, github({ runs: [going], jobs: [some, some, failedJob] }).read, WAIT, tFail)).toEqual({ green: false, run: null, why: `"Browser regression (ui-regression)" ended "failure" in main's run ${RUN}`, failed: true });
    expect(tFail.slept).toEqual([20_000, 20_000]);

    expect(await reuse(commit, github({ runs: [going, runs(listedRun({ conclusion: "cancelled" }))], jobs: [some] }).read, WAIT, clock())).toEqual({ green: false, run: null, why: `main's run ${RUN} ended "cancelled"` });
    expect(await reuse(commit, github({ runs: [going, runs(listedRun({ conclusion: "failure" }))], jobs: [some] }).read, WAIT, clock())).toEqual({ green: false, run: null, why: `main's run ${RUN} ended "failure"`, failed: true });

    const tMax = clock(), aMax = github({ runs: [going], jobs: [some] }), started = tMax.now();
    expect(await reuse(commit, aMax.read, WAIT, tMax)).toEqual({ green: false, run: null, why: `main's run ${RUN} is in_progress and no job of it has failed, 2400 s after this check began` });
    expect([tMax.now() - started, tMax.slept, aMax.calls.length]).toEqual([WAIT, Array.from({ length: 120 }, () => 20_000), 242]);
    const tShort = clock();
    await reuse(commit, github({ runs: [going], jobs: [some] }).read, 50_000, tShort);
    expect(tShort.slept).toEqual([20_000, 20_000, 10_000]);
    expect((await reuse(commit, github({ runs: [going, going, going, runs(listedRun())], jobs: [some, some, some, passed(SELF_HOSTED)] }).read, 50_000, clock())).green).toBe(true);

    const tZero = clock();
    expect(await reuse(commit, github({ runs: [going], jobs: [some] }).read, 0, tZero)).toEqual({ green: false, run: null, why: `main's run ${RUN} is in_progress and no job of it has failed, 0 s after this check began` });
    expect(tZero.slept).toEqual([]);
    expect((await reuse(commit, github({ runs: [runs(listedRun())], jobs: [passed(SELF_HOSTED)] }).read, 0, clock())).green).toBe(true);

    for (const [ans, reason] of [
      [runs(listedRun({ status: "pending", conclusion: null })), `main's run ${RUN} is "pending", which is not a run to wait for`],
      [runs(), "main has no push run of ci.yml for this commit"],
      [runs(listedRun({ status: "in_progress", conclusion: null, run_attempt: 3 })), `main's run ${RUN} is on attempt 3, and only a first or second attempt counts`],
      [runs(listedRun({ status: "in_progress", conclusion: null, event: "workflow_dispatch" })), `run ${RUN}: event is "workflow_dispatch", not push`],
    ] as const) {
      const api = github({ runs: [ans], jobs: [passed(SELF_HOSTED)] }), time = clock();
      expect(await reuse(commit, api.read, WAIT, time)).toEqual({ green: false, run: null, why: reason });
      expect([api.calls, time.slept]).toEqual([[runsPath(commit)], []]);
    }

    const down502 = new Error("GitHub answered 502"), tRetry = clock();
    expect((await reuse(commit, github({ runs: [down502, runs(listedRun())], jobs: [passed(SELF_HOSTED)] }).read, WAIT, tRetry)).green).toBe(true);
    expect([tRetry.slept, tRetry.logged]).toEqual([[5_000], ["GitHub could not be read (GitHub answered 502); asking again"]]);
    const tTwice = clock();
    expect((await reuse(commit, github({ runs: [runs(listedRun())], jobs: [down502, down502, passed(SELF_HOSTED)] }).read, WAIT, tTwice)).green).toBe(true);
    expect(tTwice.slept).toEqual([5_000, 5_000]);

    const t3 = clock(), a3 = github({ runs: [new Error("The operation timed out.")] });
    expect(await reuse(commit, a3.read, WAIT, t3)).toEqual({ green: false, run: null, why: "GitHub could not be read (The operation timed out.), 3 times in a row" });
    expect([a3.calls.length, t3.slept]).toEqual([3, [5_000, 5_000]]);
    expect((await reuse(commit, github({ runs: [runs(listedRun())], jobs: [new Error("The operation timed out.")] }).read, WAIT, clock())).why).toEndWith("3 times in a row");

    const tRow = clock(), down503 = new Error("GitHub answered 503");
    expect((await reuse(commit, github({ runs: [down503, going, down503, going, down503, going, down503, runs(listedRun())], jobs: [some, some, some, passed(SELF_HOSTED)] }).read, WAIT, tRow)).green).toBe(true);
    expect(tRow.slept).toEqual([5_000, 20_000, 5_000, 20_000, 5_000, 20_000, 5_000]);

    const tLine = clock();
    expect(await reuse(commit, github({ runs: [new Error("socket closed\n::error::forged\r\n  by a proxy")] }).read, WAIT, tLine)).toEqual({ green: false, run: null, why: "GitHub could not be read (socket closed ::error::forged by a proxy), 3 times in a row" });
    expect(tLine.logged).toEqual(["GitHub could not be read (socket closed ::error::forged by a proxy); asking again", "GitHub could not be read (socket closed ::error::forged by a proxy); asking again"]);

    const tCap = clock();
    expect(await reuse(commit, github({ runs: [new Error("GitHub answered 500")] }).read, 4_000, tCap)).toEqual({ green: false, run: null, why: "GitHub could not be read (GitHub answered 500), 4 s after this check began" });
    expect(tCap.slept).toEqual([4_000]);
  });

  it("reads env, handles HTTP/timeout/parse errors, wait budgets, and formats outputLines safely", async () => {
    const http = (answers: Record<string, Array<[number, string] | Error>>) => {
      const requests: Array<{ url: string; headers: Record<string, string> }> = [];
      const seen: Record<string, number> = {};
      const get: Get = async (url, init) => {
        requests.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()) });
        const list = answers[url];
        if (!list) return new Response("Not Found", { status: 404 });
        const ans = list[Math.min(seen[url] = (seen[url] ?? -1) + 1, list.length - 1)]!;
        if (ans instanceof Error) throw ans;
        return new Response(ans[1], { status: ans[0] });
      };
      return { get, requests };
    };
    const API = "https://api.github.com", RUNS_URL = `${API}${runsPath(commit)}`, JOBS_URL = `${API}${jobsPath(commit, RUN)}`;
    const ok = (body: unknown): [number, string] => [200, JSON.stringify(body)];
    const green = { [RUNS_URL]: [ok(runs(listedRun()))], [JOBS_URL]: [ok(passed(SELF_HOSTED))] };
    const ENV = { GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA, GH_TOKEN: "t0ken", REVALIDATE: "false", RELEASE_CI_WAIT_SECONDS: "2400" };

    const api = http(green);
    expect(await main(ENV, { ...clock(), get: api.get })).toEqual({ green: true, run: RUN, why: `main's CI run ${RUN} passed this commit` });
    expect(api.requests.map((r) => r.url)).toEqual([RUNS_URL, JOBS_URL]);
    for (const r of api.requests) expect([r.headers.authorization, r.headers.accept]).toEqual(["Bearer t0ken", "application/vnd.github+json"]);

    const ghe = http({ [`http://ghe.test/api/v3${runsPath(commit)}`]: [ok(runs(listedRun()))], [`http://ghe.test/api/v3${jobsPath(commit, RUN)}`]: [ok(passed(HOSTED))] });
    expect((await main({ ...ENV, GITHUB_API_URL: "http://ghe.test/api/v3", GH_TOKEN: "" }, { ...clock(), get: ghe.get })).green).toBe(true);
    expect(ghe.requests[0]!.headers.authorization).toBeUndefined();

    for (const REVALIDATE of ["true", "True", "1", "yes", " "]) {
      const a = http(green);
      expect(await main({ ...ENV, REVALIDATE }, { ...clock(), get: a.get })).toEqual({ green: false, run: null, why: "the revalidate input asks for the whole CI in this run" });
      expect(a.requests).toEqual([]);
    }
    for (const REVALIDATE of ["false", "", undefined]) expect((await main({ ...ENV, REVALIDATE }, { ...clock(), get: http(green).get })).green).toBe(true);

    for (const over of [{ GITHUB_SHA: undefined }, { GITHUB_SHA: SHA.slice(0, 7) }, { GITHUB_SHA: "main" }, { GITHUB_SHA: `${SHA}&event=pull_request` }, { GITHUB_REPOSITORY: undefined }, { GITHUB_REPOSITORY: "ovis" }, { GITHUB_REPOSITORY: `${REPO}/../x` }]) {
      const a = http(green);
      expect(await main({ ...ENV, ...over }, { ...clock(), get: a.get })).toEqual({ green: false, run: null, why: "GITHUB_REPOSITORY or GITHUB_SHA does not name a commit" });
      expect(a.requests).toEqual([]);
    }

    for (const [ans, reason] of [
      [[500, "{}"], "GitHub answered 500"], [[403, JSON.stringify({ message: "API rate limit exceeded" })], "GitHub answered 403"], [[404, "{}"], "GitHub answered 404"],
      [[200, "<html>Unicorn!</html>"], "GitHub's answer is not JSON"], [[200, ""], "GitHub's answer is not JSON"], [[200, JSON.stringify(runs(listedRun())).slice(0, 40)], "GitHub's answer is not JSON"],
      [new Error("fetch failed"), "fetch failed"],
    ] as const) {
      const a = http({ [RUNS_URL]: [ans as [number, string] | Error] });
      expect(await main(ENV, { ...clock(), get: a.get })).toEqual({ green: false, run: null, why: `GitHub could not be read (${reason}), 3 times in a row` });
      expect(a.requests).toHaveLength(3);
    }
    expect((await main(ENV, { ...clock(), get: http({ [RUNS_URL]: [[502, ""], ok(runs(listedRun()))], [JOBS_URL]: [[200, "{"], ok(passed(SELF_HOSTED))] }).get })).green).toBe(true);

    const asked: number[] = [], ended: Error[] = [];
    const hung: Get = (_u, init) => new Promise((_res, rej) => {
      const { signal } = init;
      if (!signal) { rej(new Error("the call carries no signal")); return; }
      const end = () => { ended.push(signal.reason as Error); rej(signal.reason); };
      if (signal.aborted) end(); else signal.addEventListener("abort", end, { once: true });
    });
    const timedOut = await main(ENV, { ...clock(), get: hung, timeout: (ms) => { asked.push(ms); return AbortSignal.timeout(5); } });
    expect([asked, ended.map((e) => e.name), timedOut]).toEqual([[20_000, 20_000, 20_000], ["TimeoutError", "TimeoutError", "TimeoutError"], { green: false, run: null, why: `GitHub could not be read (${ended[0]!.message}), 3 times in a row` }]);
    const signals: Array<AbortSignal | null | undefined> = [];
    expect((await main(ENV, { ...clock(), get: (u, init) => { signals.push(init.signal); return http(green).get(u, init); } })).green).toBe(true);
    expect(signals.map((s) => s instanceof AbortSignal && !s.aborted)).toEqual([true, true]);

    expect(await main(ENV, { ...clock(), sleep: async () => { throw new Error("no timer\n::error::forged"); }, get: http({ [RUNS_URL]: [ok(going)], [JOBS_URL]: [ok(some)] }).get }))
      .toEqual({ green: false, run: null, why: "the check itself failed (no timer ::error::forged)" });

    for (const body of ["null", "[]", "{}", JSON.stringify({ message: "Not Found" }), JSON.stringify({ total_count: 1 })]) {
      const a = http({ [RUNS_URL]: [[200, body]] });
      expect(await main(ENV, { ...clock(), get: a.get })).toEqual({ green: false, run: null, why: "GitHub's list of runs is not { total_count, workflow_runs }" });
      expect(a.requests).toHaveLength(1);
    }

    const still = { [RUNS_URL]: [ok(going)], [JOBS_URL]: [ok(some)] };
    for (const [seconds, waited] of [[undefined, 2_400_000], ["", 2_400_000], ["2400", 2_400_000], ["1200", 1_200_000], ["60", 60_000], ["0", 0], ["40m", 0], ["-5", 0], ["1e3", 0], ["999999", 0]] as const) {
      const t = clock();
      expect((await main({ ...ENV, RELEASE_CI_WAIT_SECONDS: seconds }, { ...t, get: http(still).get })).green).toBe(false);
      expect(t.slept.reduce((s, ms) => s + ms, 0)).toBe(waited);
    }
    expect((await main({ ...ENV, RELEASE_CI_WAIT_SECONDS: "40m" }, { ...clock(), get: http(green).get })).green).toBe(true);

    expect(outputLines({ green: true, run: RUN, why: "" })).toBe(`green=true\nrun=${RUN}\n`);
    expect(outputLines({ green: false, run: null, why: "" })).toBe("green=false\nrun=\n");
    expect(outputLines({ green: false, run: RUN, why: "" })).toBe("green=false\nrun=\n");
    for (const r of [null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "42\ngreen=true" as unknown as number]) expect(outputLines({ green: true, run: r, why: "" })).toBe("green=false\nrun=\n");
    expect(outputLines({ green: "true" as unknown as boolean, run: RUN, why: "" })).toBe("green=false\nrun=\n");
  });
});

describe("the script as the reuse job runs it", () => {
  const tracker = tempTracker("release-ci-reuse-");
  afterEach(tracker.cleanup);
  const answers = (url: URL): Response => Response.json(url.pathname.endsWith("/jobs") ? passed(SELF_HOSTED) : runs(listedRun()));

  async function run(env: Record<string, string>, respond?: (url: URL, request: Request) => Response) {
    const dir = tracker.temp();
    const requests: Array<{ path: string; authorization: string | null }> = [];
    const exec = async (apiUrl: string) => {
      const res = await spawnText([process.execPath, join(root, "scripts/release-ci-reuse.ts")], {
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? "", HOME: dir, GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA, GH_TOKEN: "t0ken", GITHUB_SERVER_URL: "https://github.com",
          GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_API_URL: apiUrl, RELEASE_CI_WAIT_SECONDS: "0", ...env,
        },
      });
      let summary = "";
      try { summary = readFileSync(join(dir, "summary.md"), "utf8"); } catch { /* none */ }
      return { ...res, summary, requests, dir };
    };
    return respond
      ? withMockServer((req) => { const u = new URL(req.url); requests.push({ path: u.pathname + u.search, authorization: req.headers.get("authorization") }); return respond(u, req); }, exec)
      : exec("http://127.0.0.1:1");
  }

  it("handles green, failed, unreachable, unwritable summary, retries/waits, workflow-command escaping, and revalidate", async () => {
    const okRes = await run({}, answers);
    expect([okRes.stdout, okRes.code, okRes.requests]).toEqual([`green=true\nrun=${RUN}\n`, 0, [{ path: runsPath(commit), authorization: "Bearer t0ken" }, { path: jobsPath(commit, RUN), authorization: "Bearer t0ken" }]]);
    expect(okRes.stderr).toBe(`::notice title=Release validation::main's CI run ${RUN} passed this commit: this run does not run CI again.\n`);
    expect(okRes.summary).toBe(`### Release validation\n\nmain's CI run ${RUN} passed this commit: this run does not run CI again.\n\nhttps://github.com/${REPO}/actions/runs/${RUN}\n`);

    const failRes = await run({}, (u) => Response.json(u.pathname.endsWith("/jobs") ? passed(SELF_HOSTED) : runs(listedRun({ conclusion: "failure" }))));
    expect([failRes.stdout, failRes.code, failRes.stderr, failRes.summary]).toEqual([
      "green=false\nrun=\n", 0, `::warning title=Release validation::Running CI in this run: main's run ${RUN} ended "failure".\n`, `### Release validation\n\nRunning CI in this run: main's run ${RUN} ended "failure".\n`,
    ]);

    const down = await run({}, () => new Response("down", { status: 500 }));
    expect([down.stdout, down.code, down.stderr.includes("::notice title=Release validation::Running CI in this run: GitHub could not be read (GitHub answered 500)")]).toEqual(["green=false\nrun=\n", 0, true]);
    const unreach = await run({});
    expect([unreach.stdout, unreach.code, unreach.stderr.includes("GitHub could not be read (")]).toEqual(["green=false\nrun=\n", 0, true]);
    const sumDir = tracker.temp("summary-");
    mkdirSync(join(sumDir, "summary.md"));
    const unwritable = await run({ GITHUB_STEP_SUMMARY: join(sumDir, "summary.md") }, answers);
    expect([unwritable.stdout, unwritable.code]).toEqual([`green=true\nrun=${RUN}\n`, 0]);

    let failed = false, looks = 0;
    const [retried, waited] = await Promise.all([
      run({ RELEASE_CI_WAIT_SECONDS: "1" }, (u) => (failed ? answers(u) : ((failed = true), new Response("Bad Gateway", { status: 502 })))),
      run({ RELEASE_CI_WAIT_SECONDS: "1" }, (u) => { const listing = !u.pathname.endsWith("/jobs"); if (listing) looks++; return looks > 1 ? answers(u) : Response.json(listing ? going : some); }),
    ]);
    const taken = `::notice title=Release validation::main's CI run ${RUN} passed this commit: this run does not run CI again.\n`;
    expect([retried.requests.map((r) => r.path), retried.stderr, retried.stdout, retried.code]).toEqual([[runsPath(commit), runsPath(commit), jobsPath(commit, RUN)], `GitHub could not be read (GitHub answered 502); asking again\n${taken}`, `green=true\nrun=${RUN}\n`, 0]);
    expect([waited.requests.map((r) => r.path), waited.stderr, waited.stdout, waited.code]).toEqual([[runsPath(commit), jobsPath(commit, RUN), runsPath(commit), jobsPath(commit, RUN)], `main's run ${RUN} is in_progress and no job of it has failed; asking again\n${taken}`, `green=true\nrun=${RUN}\n`, 0]);

    const forged = "\n::error title=Release validation::forged\r\n::set-output name=green::true";
    const shown = String.raw`\n::error title=Release validation::forged\r\n::set-output name=green::true`;
    const branch = await run({}, (u) => Response.json(u.pathname.endsWith("/jobs") ? passed(SELF_HOSTED) : runs(listedRun({ head_branch: `main${forged}` }))));
    const named = await run({}, (u) => Response.json(u.pathname.endsWith("/jobs") ? withJob(SELF_HOSTED, { "Fast checks": { name: `Fast checks${forged}`, conclusion: "failure" } }) : runs(listedRun())));
    for (const [res, level, msg] of [
      [branch, "notice", `Running CI in this run: run ${RUN}: head_branch is "main${shown}", not main.`],
      [named, "warning", `Running CI in this run: "Fast checks${shown}" ended "failure" in main's run ${RUN}.`],
    ] as const) {
      expect([res.stdout, res.code, res.stderr, res.summary]).toEqual(["green=false\nrun=\n", 0, `::${level} title=Release validation::${msg}\n`, `### Release validation\n\n${msg}\n`]);
      expect(msg).not.toMatch(/[\r\n]/);
      expect([res.stderr.match(/^\s*::/gm), res.summary.match(/^\s*::/gm)]).toEqual([["::"], null]);
    }

    const forced = await run({ REVALIDATE: "true" }, answers);
    expect([forced.stdout, forced.code, forced.requests, forced.stderr]).toEqual(["green=false\nrun=\n", 0, [], "::notice title=Release validation::Running CI in this run: the revalidate input asks for the whole CI in this run.\n"]);
    const unnamed = await run({ GITHUB_SHA: "" }, answers);
    expect([unnamed.stdout, unnamed.code, unnamed.requests]).toEqual(["green=false\nrun=\n", 0, []]);
  }, 60_000);
});

describe("runs of devswha/ovis", () => {
  const real = (id: number, sha: string, status: string, conclusion: string | null, attempt: number, listed: Array<[string, string]>) => {
    const at = { repository: REPO, sha };
    const run = pushRun(runs(listedRun({ id, head_sha: sha, status, conclusion, run_attempt: attempt })), at) as Run;
    const ans = jobs(listed.map(([name, ended]) => listedJob(name, { run_id: id, run_attempt: attempt, head_sha: sha, conclusion: ended })));
    return runProblem(run) ?? jobsFinding(ans, run, at);
  };
  const all = (names: string[], changed: Record<string, string> = {}): Array<[string, string]> => names.map((n) => [n, changed[n] ?? "success"]);
  const order2 = split(["Browser regression (ui-regression)", "Detect changes", "Integration tests", "Rust PTY host", ONE_JOB, "Native macOS session identity", "herdr-core live contract", "Fast checks", "Native Windows install", "Integration and browser"]);
  const order3 = split(["Detect changes", "Native Windows install", "Native macOS session identity", "Integration tests", ONE_JOB, "Fast checks", "Rust PTY host", "herdr-core live contract", "Browser regression (ui-regression)", "Integration and browser"]);

  it.each([
    ["42426987381 green attempt 1", RUN, SHA, "completed", "success", 1, all(SELF_HOSTED), yes],
    ["42754144490 green attempt 2", 42754144490, "6cb6f6c787e6d02b55dfed36173cf9db5c7599c5", "completed", "success", 2, all(order2), { answer: "yes", run: 42754144490 }],
    ["42747049603 cancelled early", 42747049603, "6fa11f403f396adeccbdc95553e54b3cbcb1df9d", "completed", "cancelled", 1, [], { answer: "no", why: 'main\'s run 42747049603 ended "cancelled"' }],
    ["42632441834 failed run", 42632441834, "2d6f32a1a29dc712815be26a7a0f4fb8ae9d6ea3", "completed", "failure", 1, all(order3, { "Native macOS session identity": "cancelled" }), { answer: "no", why: 'main\'s run 42632441834 ended "failure"', failed: true }],
    ["42632441834 cancelled macOS job", 42632441834, "2d6f32a1a29dc712815be26a7a0f4fb8ae9d6ea3", "completed", "success", 1, all(order3, { "Native macOS session identity": "cancelled" }), { answer: "no", why: '"Native macOS session identity" ended "cancelled" in main\'s run 42632441834' }],
    ["42762912773 pending", 42762912773, "4bb57ec21622336d57deb4e428b4902838dc7cc7", "pending", null, 1, [], { answer: "no", why: 'main\'s run 42762912773 is "pending", which is not a run to wait for' }],
  ] as [string, number, string, string, string | null, number, Array<[string, string]>, Finding][])("%s", (_l, id, sha, st, conc, att, list, expected) => {
    expect(real(id, sha, st, conc, att, list)).toEqual(expected);
  });
});

describe("ci.yml", () => {
  interface CiStep { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> }
  interface CiJob { name?: string; if?: string; uses?: string; "runs-on"?: string; outputs?: Record<string, string>; strategy?: { matrix?: Record<string, unknown> }; steps?: CiStep[] }
  const ci = Bun.YAML.parse(readFileSync(join(root, CI_WORKFLOW), "utf8")) as { on: Record<string, unknown>; jobs: Record<string, CiJob> };
  const UPDATE = "Update CI_JOBS, CI_MATRIX_JOB or CI_SHARD_COUNTS in scripts/release-ci-reuse.ts to ci.yml's jobs";

  const HOSTED_ONLY_READS = [
    "${{ inputs.hosted_only && 'ubuntu-24.04' || fromJSON(needs.changes.outputs.fast) }}",
    "${{ inputs.hosted_only && 'ubuntu-24.04' || fromJSON(needs.changes.outputs.linux) }}",
    "${{ inputs.hosted_only && 'ubuntu-24.04' || fromJSON(needs.changes.outputs.integration) }}",
    "${{ inputs.hosted_only && 'ubuntu-24.04' || fromJSON(needs.changes.outputs.rust) }}",
    "${{ inputs.hosted_only && 'windows-latest' || fromJSON(needs.changes.outputs.windows) }}",
    "${{ inputs.hosted_only && 'none' || 'save' }}", "${{ inputs.hosted_only && 'none' || 'restore' }}",
    "needs.changes.outputs.draft != 'true' && !inputs.hosted_only",
    "needs.changes.outputs.draft != 'true' && runner.environment != 'self-hosted' && !inputs.hosted_only",
    "${{ inputs.hosted_only }}",
  ];
  const EVENT_READS: Record<string, string> = {
    "concurrency.group": "validation-${{ github.workflow }}-${{ github.ref }}${{ github.event_name == 'workflow_dispatch' && '-manual' || '' }}",
    "concurrency.cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    "jobs.changes.runs-on": HOSTED_ONLY_LIGHT,
    "jobs.herdr-core-live.runs-on": "${{ inputs.hosted_only && 'ubuntu-24.04' || github.event.pull_request && github.event.pull_request.head.repo.full_name != github.repository && 'ubuntu-24.04' || fromJSON(vars.CI_HC_LIVE_LABELS || '\"ubuntu-24.04\"') }}",
    "jobs.integration-browser.runs-on": HOSTED_ONLY_LIGHT,
    "jobs.macos-session.runs-on": "${{ inputs.hosted_only && 'macos-15' || github.event.pull_request && github.event.pull_request.head.repo.full_name != github.repository && 'macos-15' || fromJSON(github.workflow == 'CI' && vars.CI_MAC_LABELS || '\"macos-15\"') }}",
    "jobs.changes.steps.route.env.EVENT_NAME": "${{ github.event_name }}",
    "jobs.changes.steps.route.env.HEAD_REPO": "${{ github.event.pull_request.head.repo.full_name }}",
    "jobs.changes.steps.route.env.PR_DRAFT": "${{ github.event.pull_request.draft }}",
    "jobs.changes.steps.route.env.REQUESTED_LABELS": "${{ inputs.self_hosted_labels }}",
    "jobs.changes.steps.filter.env.EVENT_NAME": "${{ github.event_name }}",
    "jobs.changes.steps.filter.env.PR_DRAFT": "${{ github.event.pull_request.draft }}",
    "jobs.changes.steps.filter.env.BASE_SHA": "${{ github.event.pull_request.base.sha }}",
    "jobs.changes.steps.filter.env.HEAD_SHA": "${{ github.event.pull_request.head.sha }}",
    "jobs.changes.steps.filter.env.HEAD_REPO": "${{ github.event.pull_request.head.repo.full_name }}",
    "jobs.fast.steps.Release guards.env.BASE_SHA": "${{ github.event.pull_request.base.sha || github.event.before }}",
    "jobs.fast.env.EVENT_BASE": "${{ github.event.pull_request.base.sha || github.event.before }}",
    "jobs.changes.steps.ratchet.env.EVENT_NAME": "${{ github.event_name }}",
  };
  const EVENT_VARIABLE_READS = [
    "scripts/build-cache.ts", "scripts/check-report.ts", "scripts/check.ts", "scripts/self-hosted-runner/job-started.sh",
    "scripts/build-cache.test.ts", "scripts/check-report.test.ts", "scripts/check.test.ts", "scripts/pr-title.test.ts",
    "scripts/self-hosted-runner.test.ts", "scripts/self-hosted-runner/hook-test-harness.sh",
  ];

  it("matches CI_JOBS, matrix shards, job conditions, hosted_only call, ratchet fetch, Mac labels, and event/env reads", () => {
    expect((ci.on["push"] as { branches?: string[] }).branches).toEqual(["main"]);
    const names = Object.entries(ci.jobs).map(([id, j]) => j.name ?? id);
    expect([...names].sort(), UPDATE).toEqual([...CI_JOBS, CI_MATRIX_JOB].sort());
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => n.includes("${{")), UPDATE).toEqual([CI_MATRIX_JOB]);

    const matrix = Object.values(ci.jobs).filter((j) => j.strategy !== undefined);
    expect([matrix.map((j) => j.name), Object.keys(matrix[0]!.strategy!.matrix!)], UPDATE).toEqual([[CI_MATRIX_JOB], ["shard"]]);
    const shard = matrix[0]!.strategy!.matrix!["shard"] as string;
    const lists = [...shard.matchAll(/'(\[[\d,\s]*\])'/g)].map((m) => JSON.parse(m[1]!) as number[]);
    for (const l of lists) expect(l).toEqual(Array.from({ length: l.length }, (_, i) => i + 1));
    expect(lists.map((l) => l.length).sort(), UPDATE).toEqual([...CI_SHARD_COUNTS].sort());
    expect(shard.replace(/'\[[\d,\s]*\]'/g, "'[]'")).toBe("${{ fromJSON(contains(needs.changes.outputs.linux, 'ovis-vm') && '[]' || contains(needs.changes.outputs.linux, 'self-hosted') && '[]' || '[]') }}");
    expect(Object.entries(ci.jobs).filter(([, j]) => j.uses !== undefined).map(([id]) => id), UPDATE).toEqual([]);

    const met = [undefined, "needs.changes.outputs.code == 'true'", "needs.changes.outputs.code == 'true' && needs.changes.outputs.browser != 'false'", "needs.changes.outputs.code == 'true' && needs.changes.outputs.server != 'false'", "always()"];
    expect(Object.entries(ci.jobs).filter(([, j]) => !met.includes(j.if)).map(([id, j]) => `${id}: ${j.if}`)).toEqual([]);
    expect(ci.jobs["changes"]!.if).toBeUndefined();
    expect(ci.jobs["changes"]!.outputs).toMatchObject({ code: "${{ steps.filter.outputs.code }}", browser: "${{ steps.filter.outputs.browser }}", draft: "${{ steps.filter.outputs.draft }}" });

    const validate = loadWorkflow<{ jobs: Record<string, { uses?: string; with?: Record<string, unknown> }> }>("release-validate.yml");
    const calls = Object.values(validate.jobs).filter((j) => j.uses === "./.github/workflows/ci.yml");
    expect([calls.length, calls[0]!.with?.["hosted_only"]]).toEqual([1, true]);

    const steps = ci.jobs["fast"]!.steps!;
    const fetchBase = steps.findIndex((s) => s.name === "Fetch the base the ratchets compare with");
    const checkFast = steps.findIndex((s) => s.run?.trim() === "bun run check fast");
    expect(fetchBase).toBeGreaterThanOrEqual(0);
    expect(fetchBase).toBeLessThan(checkFast);
    expect([undefined, "always()", "success()"]).toContain(steps[fetchBase]!.if);
    expect(Object.entries(ci.jobs).flatMap(([id, j]) => (j.steps ?? []).filter((s) => /\b(?:github|inputs)\./.test(s.if ?? "") && !HOSTED_ONLY_READS.includes(s.if!)).map((s) => `${id}: ${s.if}`))).toEqual([]);

    const wfDir = join(root, ".github/workflows");
    const macReads = readdirSync(wfDir).filter((n) => n.endsWith(".yml"))
      .flatMap((n) => readFileSync(join(wfDir, n), "utf8").split("\n").filter((l) => l.includes("CI_MAC_LABELS") && !l.trimStart().startsWith("#")).map((l) => `${n}: ${l.trim()}`)).sort();
    expect(macReads).toEqual([
      `ci.yml: runs-on: ${String(ci.jobs["macos-session"]!["runs-on"])}`,
      `pty-sidecar.yml: runs-on: ${MAC_PULL_REQUEST}`,
      `remote-bundles-platforms.yml: runs-on: ${MAC_PULL_REQUEST}`,
      `remote-bundles.yml: runs-on: ${MAC_PULL_REQUEST}`,
    ]);
    expect(macReads[0]).toContain("inputs.hosted_only && 'macos-15' || ");
    expect(macReads[0]).toContain("fromJSON(github.workflow == 'CI' && vars.CI_MAC_LABELS || '\"macos-15\"')");

    const EVENT = /\bgithub\.event\w*|\bgithub\s*\[|\(\s*github\s*\)|\binputs\b/;
    const exprs = (k: string, v: string) => (k === "if" ? v : [...v.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]).join("\n"));
    const found: Record<string, string> = {};
    const scan = (val: unknown, path: string[]): void => {
      if (typeof val === "string") { if (EVENT.test(exprs(path.at(-1)!, val)) && !HOSTED_ONLY_READS.includes(val)) found[path.join(".")] = val; }
      else if (Array.isArray(val)) val.forEach((e: CiStep | null, i) => scan(e, [...path, e?.id ?? e?.name ?? String(i)]));
      else if (typeof val === "object" && val !== null) for (const [k, v] of Object.entries(val)) scan(v, [...path, k]);
    };
    for (const [k, v] of Object.entries(ci)) if (k !== "on") scan(v, [k]);
    expect(found).toEqual(EVENT_READS);
    for (const [k, v, r] of [
      ["if", "github.event_name == 'push'", true], ["if", "needs.changes.outputs.draft != 'true'", false], ["if", "inputs.self_hosted_labels != ''", true],
      ["run", 'echo "${{ github.event.before }}"', true], ["run", "# where github.event_name is the caller's event\necho inputs.x", false],
      ["env", "${{ github.event_path }}", true], ["env", "${{ github['event_name'] }}", true], ["env", "${{ toJSON(github) }}", true],
      ["env", "${{ github.sha }}-${{ github.run_id }}", false], ["if", "toJSON(inputs.hosted_only) == 'false'", true],
    ] as const) expect([k, v, EVENT.test(exprs(k, v)) && !HOSTED_ONLY_READS.includes(v)]).toEqual([k, v, r]);

    const reading = files("{src,shared,server,scripts,telemetry,push-relay,relay,integrations,tui}/**/*.{ts,tsx,js,mjs,cjs,sh}")
      .filter((f) => f !== "scripts/release-ci-reuse.test.ts" && /\bGITHUB_EVENT_(?:NAME|PATH)\b/.test(read(f)));
    expect(reading).toEqual([...EVENT_VARIABLE_READS].sort());
    expect(read(".github/actions/setup-ci/action.yml")).not.toMatch(/\bgithub\.event|\bGITHUB_EVENT_/);
  });

  it.skipIf(process.platform === "win32")("runs CI for pushes/fixtures and skips heavy checks for docs-only PRs", async () => {
    const filter = findStep(ci.jobs["changes"]!, "filter");
    expect(filter.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}", PR_DRAFT: "${{ github.event.pull_request.draft }}", BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}", HEAD_REPO: "${{ github.event.pull_request.head.repo.full_name }}", REPOSITORY: "${{ github.repository }}",
    });
    await withTempDir("release-ci-reuse-filter-", async (dir) => {
      const repo = initGitRepo(dir);
      const base = repo.commit("code");
      mkdirSync(join(dir, "scripts"));
      for (const s of ["scripts/ci-browser-reach.sh", "scripts/ci-server-reach.sh"]) copyFileSync(join(root, s), join(dir, s));
      const decided = async (env: Record<string, string>): Promise<string> => {
        const res = await runWorkflowStep(filter.run!, dir, env);
        expect(res.code).toBe(0);
        return res.output;
      };
      const addCommit = (msg: string, path: string, body: string): string => {
        repo.write({ [path]: body });
        repo.git("add", path);
        repo.git("commit", "-q", "-m", msg);
        return repo.git("rev-parse", "HEAD");
      };
      const docsCommit = addCommit("docs", "docs/guide.md", "# Guide\n");
      for (const event of ["push", "workflow_dispatch"]) expect(await decided({ EVENT_NAME: event, PR_DRAFT: "", BASE_SHA: "" })).toBe("draft=false\ncode=true\nbrowser=true\n");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: base })).toBe("draft=false\ncode=false\nbrowser=true\nserver=true\n");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "true", BASE_SHA: base })).toBe("draft=true\ncode=false\nbrowser=true\nserver=true\n");

      const fixtureCommit = addCommit("update prompt fixture", "server/fixtures/prompt.txt", "Continue?\n");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: docsCommit })).toBe("draft=false\ncode=true\nbrowser=true\nserver=true\n");
      repo.git("mv", "server/fixtures/prompt.txt", "docs/prompt.txt");
      repo.git("commit", "-q", "-m", "move prompt to docs");
      const moved = repo.git("rev-parse", "HEAD");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: fixtureCommit })).toBe("draft=false\ncode=true\nbrowser=true\nserver=true\n");

      const tested = addCommit("a unit test", "server/store.test.ts", "export {};\n");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: moved })).toBe("draft=false\ncode=true\nbrowser=false\nserver=true\n");
      const seen = addCommit("client code", "src/App.tsx", "export {};\n");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: tested })).toBe("draft=false\ncode=true\nbrowser=true\nserver=false\n");
      expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: moved })).toBe("draft=false\ncode=true\nbrowser=true\nserver=true\n");

      const merged = (branch: string, path: string, others: string) => {
        repo.git("switch", "-q", "-c", branch); addCommit("this pull request", path, "export {};\n");
        repo.git("switch", "-q", "-"); addCommit("another pull request", others, "export {};\n");
        repo.git("merge", "-q", "--no-ff", "-m", "the run's merge commit", branch);
      };
      for (const [b, p, o, expected] of [
        ["unit-test-only", "server/other.test.ts", "src/Other.tsx", "draft=false\ncode=true\nbrowser=false\nserver=true\n"],
        ["docs-only", "docs/other.md", "src/Another.tsx", "draft=false\ncode=false\nbrowser=true\nserver=true\n"],
        ["client-code", "src/Mine.tsx", "docs/theirs.md", "draft=false\ncode=true\nbrowser=true\nserver=false\n"],
      ] as const) {
        merged(b, p, o);
        expect(await decided({ EVENT_NAME: "pull_request", PR_DRAFT: "false", BASE_SHA: seen })).toBe(expected);
      }

      const before = repo.git("rev-parse", "HEAD");
      const pr = { EVENT_NAME: "pull_request", PR_DRAFT: "false", HEAD_SHA: "0123abc", REPOSITORY: "devswha/ovis" };
      expect(await decided({ ...pr, BASE_SHA: seen, HEAD_REPO: "devswha/ovis" })).not.toContain("installer=");
      addCommit("the installer", "install.ps1", "# the installer\n");
      expect(await decided({ ...pr, BASE_SHA: before, HEAD_REPO: "devswha/ovis" })).toMatch(/^draft=false\ncode=true\nbrowser=(true|false)\ninstaller=0123abc\nserver=(true|false)\n$/);
      expect(await decided({ ...pr, BASE_SHA: before, HEAD_REPO: "someone/ovis" })).not.toContain("installer=");
      for (const event of ["push", "workflow_dispatch"]) expect(await decided({ EVENT_NAME: event, PR_DRAFT: "", BASE_SHA: "", HEAD_SHA: "", HEAD_REPO: "", REPOSITORY: "devswha/ovis" })).not.toContain("installer=");
    });
  }, 30_000);

  it.skipIf(process.platform === "win32")("gives a push to main the latest passed push run in its history as ratchets' base", async () => {
    const ratchet = findStep(ci.jobs["changes"]!, "ratchet");
    const fetchBase = findStep(ci.jobs["fast"]!, "Fetch the base the ratchets compare with");
    await withTempDir("release-ci-reuse-ratchet-", async (dir) => {
      const repo = initGitRepo(dir, undefined, undefined, "main");
      const [a, b] = [repo.commit("a"), repo.commit("b")];
      repo.git("checkout", "-q", "-b", "side", a);
      const side = repo.commit("side");
      repo.git("checkout", "-q", "main");
      repo.git("merge", "-q", "--no-ff", "-m", "head", "side");
      const head = repo.git("rev-parse", "HEAD");
      expect(repo.git("rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([b, side]);
      repo.git("checkout", "-q", "--orphan", "elsewhere");
      const elsewhere = repo.commit("not in main's history");
      repo.git("checkout", "-q", "main");

      const bin = join(dir, "bin");
      writeStub(bin, "gh", `echo call >> "$CALLS"\n[ -n "$DOWN" ] && exit 1
asked() {
  [ "$#" -eq 18 ] || return 1
  [ "$1" = run ] && [ "$2" = list ] && [ "$3" = --repo ] && [ "$4" = o/r ] && [ "$5" = --workflow ] && [ "$6" = ci.yml ] &&
  [ "$7" = --branch ] && [ "$8" = main ] && [ "$9" = --event ] && [ "\${10}" = push ] && [ "\${11}" = --status ] && [ "\${12}" = success ] &&
  [ "\${13}" = --limit ] && [ "\${14}" = 100 ] && [ "\${15}" = --json ] && [ "\${16}" = headSha ] && [ "\${17}" = --jq ] && [ "\${18}" = '.[].headSha' ]
}
if asked "$@"; then printf '%s\\n' $PASSED; else printf '%s\\n' $ANY; fi
`);
      writeStub(bin, "sleep", "exit 0\n");

      const found = async (env: Record<string, string>) => {
        const calls = join(dir, "calls"); writeFileSync(calls, "");
        const res = await runWorkflowStep(ratchet.run!, dir, { PATH: `${bin}:${process.env.PATH ?? ""}`, EVENT_NAME: "push", REF: "refs/heads/main", REPOSITORY: "o/r", CALLS: calls, ANY: head, ...env });
        expect(res.code).toBe(0);
        return { base: res.output.trim(), calls: readFileSync(calls, "utf8").split("\n").filter(Boolean).length };
      };
      expect((await found({ PASSED: `${a} ${b}` })).base).toBe(`base=${b}`);
      expect((await found({ PASSED: `${b} ${a}` })).base).toBe(`base=${b}`);
      expect((await found({ PASSED: `${elsewhere} ${a}` })).base).toBe(`base=${a}`);
      expect(await found({ PASSED: elsewhere })).toEqual({ base: "", calls: 1 });
      expect(await found({ PASSED: "" })).toEqual({ base: "", calls: 1 });
      for (const env of [{ EVENT_NAME: "pull_request" }, { REF: "refs/heads/feature" }] as Record<string, string>[]) expect(await found({ PASSED: b, ...env })).toEqual({ base: "", calls: 0 });
      expect(await found({ PASSED: b, DOWN: "1" })).toEqual({ base: "", calls: 3 });

      const failed = await runScript(fetchBase.run!, dir, { GITHUB_EVENT_NAME: "push", EVENT_BASE: a, LAST_GREEN: "", GITHUB_ENV: join(dir, "env") });
      expect([failed.code, failed.output.includes("No passed main commit")]).toEqual([1, true]);

      repo.git("config", "uploadpack.allowAnySHA1InWant", "true");
      const shallow = join(dir, "shallow");
      expect(Bun.spawnSync(["git", "clone", "-q", "--depth", "1", `file://${dir}`, shallow], { env: { PATH: process.env.PATH ?? "", HOME: dir } }).exitCode).toBe(0);
      const handed = async (env: Record<string, string>) => {
        const file = join(dir, "env"); writeFileSync(file, "");
        expect((await runScript(fetchBase.run!, shallow, { GITHUB_ENV: file, ...env })).code).toBe(0);
        return readFileSync(file, "utf8").trim();
      };
      const has = (sha: string) => Bun.spawnSync(["git", "cat-file", "-e", `${sha}^{commit}`], { cwd: shallow }).exitCode === 0;
      expect(await handed({ GITHUB_EVENT_NAME: "push", EVENT_BASE: b, LAST_GREEN: a })).toBe(`RATCHET_BASE=${a}`);
      expect([has(a), has(b)]).toEqual([true, false]);
      expect(await handed({ GITHUB_EVENT_NAME: "pull_request", EVENT_BASE: a, LAST_GREEN: "" })).toBe(`RATCHET_BASE=${b}`);
      expect(has(b)).toBe(true);
      expect([ci.jobs["changes"]!.outputs?.["ratchet_base"], fetchBase.env?.["LAST_GREEN"]]).toEqual(["${{ steps.ratchet.outputs.base }}", "${{ needs.changes.outputs.ratchet_base }}"]);
    });
  }, 30_000);
});
