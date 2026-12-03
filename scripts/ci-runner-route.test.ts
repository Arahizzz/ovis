import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkflow, tempTracker, writeStub } from "./ci-workflow.test-helpers.ts";

const script = fileURLToPath(new URL("./ci-runner-route.sh", import.meta.url));
const labels = '["self-hosted","linux","x64","herdr-ci"]';
const repo = "devswha/ovis";
const ovis = ["self-hosted", "self-hosted-ovis"];
const tracker = tempTracker("ci-runner-route-");
afterAll(tracker.cleanup);

const bin = tracker.temp();
writeStub(bin, "gh", `echo "$*" >> "$FAKE_GH/calls"
[ "$1" = api ] && [ "$2" = --paginate ] || exit 1
case "$3" in
  */jobs*) id=\${3#*/runs/}; f=jobs-\${id%%/*} ;;
  *status=in_progress*) f=in_progress ;;
  *status=queued*) f=queued ;;
  *) exit 1 ;;
esac
if [ -f "$FAKE_GH/refuse-$f" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
if [ -f "$FAKE_GH/fail-$f" ]; then rm "$FAKE_GH/fail-$f"; cat "$FAKE_GH/$f.json"; echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
cat "$FAKE_GH/$f.json"
`);

type Job = { status: string; labels: string[]; name?: string; created_at?: string; started_at?: string };
const ago = (s: number): string => new Date(Date.now() - s * 1000).toISOString().replace(/\.\d+Z$/, "Z");
const running = (n: number, l = ovis, startedAgo = 120): Job[] => Array.from({ length: n }, () => ({ status: "in_progress", labels: l, created_at: ago(startedAgo + 5), started_at: ago(startedAgo) }));
const waiting = (n: number, s: number, l = ovis): Job[] => Array.from({ length: n }, () => ({ status: "queued", labels: l, created_at: ago(s), started_at: ago(s) }));

function actions(state: { in_progress?: Record<number, Job[]>; queued?: Record<number, Job[]> }, updatedAgo = 30): string {
  const dir = tracker.temp();
  for (const status of ["in_progress", "queued"] as const) {
    const runs = state[status] ?? {};
    writeFileSync(join(dir, `${status}.json`), JSON.stringify({ workflow_runs: Object.keys(runs).map((id) => ({ id: Number(id), updated_at: ago(updatedAgo) })) }));
    for (const [id, jobs] of Object.entries(runs)) writeFileSync(join(dir, `jobs-${id}.json`), JSON.stringify({ jobs }));
  }
  return dir;
}

function route(env: Record<string, string>) {
  const result = spawnSync("bash", [script], {
    encoding: "utf8", timeout: 5_000,
    env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_GH: tracker.temp(), REPOSITORY: repo, ...env },
  });
  expect(result.error).toBeUndefined();
  return result;
}

function allOutputs(env: Record<string, string>): { linux: unknown; fast: unknown; rust: unknown; integration: unknown; windows: unknown } {
  const result = route(env);
  expect(result.status).toBe(0);
  const out = result.stdout.trimEnd().split("\n");
  expect(out.map((l) => l.slice(0, l.indexOf("=") + 1))).toEqual(["linux=", "fast=", "rust=", "integration=", "windows="]);
  const [linux, fast, rust, integration, windows] = out.map((l) => JSON.parse(l.slice(l.indexOf("=") + 1)) as unknown);
  return { linux, fast, rust, integration, windows };
}
const outputs = (env: Record<string, string>) => { const { linux, fast } = allOutputs(env); return { linux, fast }; };
const routed = (env: Record<string, string>) => allOutputs(env).linux;
const rust = (env: Record<string, string>) => allOutputs(env).rust;

describe.skipIf(process.platform === "win32")("CI runner route", () => {
  it("routes basic push, PR, fork, dispatch, main-only, and hosted-override events", () => {
    const main = '["self-hosted","self-hosted-ovis-main"]';
    const hosted = '"ubuntu-24.04"';
    const cases: [Record<string, string>, unknown][] = [
      [{ EVENT_NAME: "push" }, ovis],
      ...["workflow_dispatch", "workflow_run", "merge_group", "schedule", ""].map((e): [Record<string, string>, unknown] => [{ EVENT_NAME: e, HEAD_REPO: repo }, "ubuntu-24.04"]),
      [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork" }, "ubuntu-24.04"],
      [{ EVENT_NAME: "pull_request_target", HEAD_REPO: "someone/fork" }, "ubuntu-24.04"],
      [{ EVENT_NAME: "pull_request" }, "ubuntu-24.04"],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, CONFIGURED_LABELS: labels }, JSON.parse(labels)],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", CONFIGURED_LABELS: labels }, "ubuntu-24.04"],
      [{ EVENT_NAME: "pull_request_target", HEAD_REPO: "someone/fork", CONFIGURED_LABELS: labels }, "ubuntu-24.04"],
      [{ EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: '["self-hosted","other"]', CONFIGURED_LABELS: labels }, ["self-hosted", "other"]],
      [{ EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: labels }, JSON.parse(labels)],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", REQUESTED_LABELS: labels, CONFIGURED_LABELS: labels }, "ubuntu-24.04"],
      [{ EVENT_NAME: "push", CONFIGURED_LABELS: labels }, JSON.parse(labels)],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, CONFIGURED_LABELS: hosted }, "ubuntu-24.04"],
      [{ EVENT_NAME: "push", CONFIGURED_LABELS: hosted }, "ubuntu-24.04"],
      [{ EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: labels, CONFIGURED_LABELS: hosted }, JSON.parse(labels)],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: main }, JSON.parse(main)],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: main, CONFIGURED_LABELS: labels }, JSON.parse(main)],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: hosted }, "ubuntu-24.04"],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: hosted, CONFIGURED_LABELS: labels }, "ubuntu-24.04"],
      [{ EVENT_NAME: "push", REF: "refs/heads/main" }, ovis],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: " " }, ovis],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: " ", CONFIGURED_LABELS: labels }, JSON.parse(labels)],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, REF: "refs/pull/1/merge", MAIN_LABELS: main }, "ubuntu-24.04"],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, MAIN_LABELS: main, CONFIGURED_LABELS: labels }, JSON.parse(labels)],
      [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", MAIN_LABELS: main }, "ubuntu-24.04"],
      ...["refs/heads/other", "refs/tags/v1.0.0", ""].map((REF): [Record<string, string>, unknown] => [{ EVENT_NAME: "push", REF, MAIN_LABELS: main }, ovis]),
      [{ EVENT_NAME: "workflow_dispatch", REF: "refs/heads/main", MAIN_LABELS: main }, "ubuntu-24.04"],
      [{ EVENT_NAME: "workflow_dispatch", REF: "refs/heads/main", MAIN_LABELS: main, REQUESTED_LABELS: labels }, JSON.parse(labels)],
      [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: main, CONFIGURED_LABELS: hosted }, "ubuntu-24.04"],
    ];
    for (const [env, expected] of cases) expect(routed(env)).toEqual(expected);
  }, 30_000);

  it("refuses malformed or non-self-hosted label inputs", () => {
    for (const value of ['["self-hosted",', '["self-hosted-ovis-main"]', '"self-hosted"', "[]"]) {
      const r = route({ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: value });
      expect([r.status, r.stdout, r.stderr.includes("::error::repository variable CI_MAIN_SELF_HOSTED_LABELS")]).toEqual([1, "", true]);
    }
    for (const env of [
      { EVENT_NAME: "push", CONFIGURED_LABELS: '["self-hosted",' },
      ...['["linux","x64"]', '"self-hosted"', "[]", '["self-hosted", 1]'].map((v) => ({ EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: v })),
    ]) {
      const r = route(env);
      expect([r.status, r.stdout, r.stderr.includes("::error::")]).toEqual([1, "", true]);
    }
  }, 30_000);

  describe("a same-repository pull request without the variable", () => {
    const pr = { EVENT_NAME: "pull_request", HEAD_REPO: repo };

    it("checks queue wait times, label subsets, stale records, offline pool, pagination, retries, and API bypass", () => {
      expect(routed({ ...pr, FAKE_GH: actions({}) })).toEqual(ovis);
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(8) }, queued: { 2: waiting(6, 200) } }) })).toEqual(ovis);

      const waited = route({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(2) }, queued: { 2: [...waiting(1, 30), ...waiting(1, 300)] } }) });
      expect(waited.stdout).toStartWith('linux="ubuntu-24.04"\nfast="ubuntu-24.04"\nrust=');
      expect(waited.stderr).toMatch(/a self-hosted job has waited 30\ds for a runner/);
      expect(waited.stderr).not.toContain("::warning::");
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: [...running(2), { ...waiting(1, 300)[0]!, name: "Detect changes" }] } }) })).toBe("ubuntu-24.04");

      const others: Job[] = [
        ...waiting(3, 600, ["self-hosted", "self-hosted-ovis-main"]), ...waiting(3, 600, ["ubuntu-24.04"]),
        ...waiting(1, 600, ["self-hosted", "self-hosted-ovis-mac"]),
        { status: "completed", labels: ovis, created_at: ago(900), started_at: ago(600) },
        { status: "waiting", labels: ovis, created_at: ago(900), started_at: ago(900) },
        ...running(2),
      ];
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: others } }) })).toEqual(ovis);
      for (const l of [["Self-Hosted", "self-hosted-ovis"], ["self-hosted-ovis"], ["self-hosted"], ["self-hosted", "linux", "x64"]]) {
        expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: [...others, ...waiting(1, 300, l)] } }) })).toBe("ubuntu-24.04");
      }

      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(1) }, queued: { 2: waiting(1, 90_000) } }) })).toEqual(ovis);
      const stale = actions({ queued: { 7: waiting(1, 300) } }, 90_000);
      expect(routed({ ...pr, FAKE_GH: stale })).toEqual(ovis);
      expect(readFileSync(join(stale, "calls"), "utf8")).not.toContain("/runs/7/jobs");

      const offline = route({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 90) } }) });
      expect(offline.stdout).toStartWith('linux="ubuntu-24.04"\nfast="ubuntu-24.04"\nrust=');
      expect(offline.stderr).toContain("no runner looks online");
      expect(routed({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 30) } }) })).toEqual(ovis);
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(1) }, queued: { 2: waiting(1, 90) } }) })).toEqual(ovis);
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(1, ["self-hosted-ovis"]) }, queued: { 2: waiting(1, 90) } }) })).toEqual(ovis);
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(3, ovis, 2 * 86_400) }, queued: { 2: waiting(1, 90) } }) })).toBe("ubuntu-24.04");
      expect(routed({ ...pr, FAKE_GH: actions({ in_progress: { 1: [...running(1, ["self-hosted"]), ...running(1, ["self-hosted", "linux", "x64"])] }, queued: { 2: waiting(1, 90) } }) })).toBe("ubuntu-24.04");

      const paged = actions({ in_progress: { 1: running(1) } });
      writeFileSync(join(paged, "jobs-1.json"), `${JSON.stringify({ jobs: running(4) })}\n${JSON.stringify({ jobs: waiting(1, 300) })}\n`);
      writeFileSync(join(paged, "in_progress.json"), `{"workflow_runs":[]}\n{"workflow_runs":[{"id":1,"updated_at":"${ago(30)}"}]}\n`);
      const prPaged = route({ ...pr, FAKE_GH: paged });
      expect(prPaged.stdout).toStartWith('linux="ubuntu-24.04"\nfast="ubuntu-24.04"\nrust=');
      expect(prPaged.stderr).toMatch(/has waited 30\ds/);
      expect(prPaged.stderr).not.toContain("::warning::");

      const unreadable = route(pr);
      expect([unreadable.status, unreadable.stdout.startsWith('linux="ubuntu-24.04"\nfast="ubuntu-24.04"\nrust='), unreadable.stderr.includes("::warning::")]).toEqual([0, true, true]);
      const broken = actions({ in_progress: { 1: running(1) } });
      rmSync(join(broken, "jobs-1.json"));
      expect(routed({ ...pr, FAKE_GH: broken })).toBe("ubuntu-24.04");

      const flaky = actions({ in_progress: { 1: running(5) }, queued: { 2: waiting(5, 30) } });
      for (const f of ["in_progress", "jobs-1", "jobs-2"]) writeFileSync(join(flaky, `fail-${f}`), "");
      expect(routed({ ...pr, FAKE_GH: flaky })).toEqual(ovis);
      const late = actions({ in_progress: { 1: running(5) }, queued: { 2: waiting(1, 300) } });
      writeFileSync(join(late, "fail-jobs-2"), "");
      expect(routed({ ...pr, FAKE_GH: late })).toBe("ubuntu-24.04");

      const refused = actions({ in_progress: { 1: running(1) } });
      writeFileSync(join(refused, "refuse-jobs-1"), "");
      expect(routed({ ...pr, FAKE_GH: refused })).toBe("ubuntu-24.04");
      expect(readFileSync(join(refused, "calls"), "utf8").trim().split("\n").filter((c) => c.includes("/runs/1/jobs"))).toHaveLength(1);

      for (const env of [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork" }, { ...pr, CONFIGURED_LABELS: labels }, { ...pr, CONFIGURED_LABELS: '"ubuntu-24.04"' }]) {
        const state = actions({});
        route({ ...env, FAKE_GH: state });
        expect(existsSync(join(state, "calls"))).toBe(false);
      }
      expect(routed({ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", FAKE_GH: actions({}) })).toBe("ubuntu-24.04");
    }, 30_000);
  });

  it("handles CI_LINUX_SELF_HOSTED_LABELS, CI_VM_LABELS busy spill, and Fast checks", () => {
    const vm = '["self-hosted","ovis-vm"]';
    const vmLabels = ["self-hosted", "ovis-vm"];
    const pc = '["self-hosted","self-hosted-ovis"]';
    expect(routed({ EVENT_NAME: "push", REF: "refs/heads/topic", LINUX_LABELS: vm })).toEqual(vmLabels);
    expect(routed({ EVENT_NAME: "pull_request", HEAD_REPO: repo, LINUX_LABELS: vm })).toEqual(vmLabels);
    expect(route({ EVENT_NAME: "push", REF: "refs/heads/topic", LINUX_LABELS: vm }).stderr).toContain("from repository variable CI_LINUX_SELF_HOSTED_LABELS");
    expect(routed({ EVENT_NAME: "push", REF: "refs/tags/v1.2.3", LINUX_LABELS: vm })).toEqual(ovis);
    expect(routed({ EVENT_NAME: "workflow_dispatch", LINUX_LABELS: vm })).toBe("ubuntu-24.04");
    expect(routed({ EVENT_NAME: "workflow_dispatch", LINUX_LABELS: vm, CONFIGURED_LABELS: pc })).toEqual(ovis);
    expect(routed({ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", LINUX_LABELS: vm })).toBe("ubuntu-24.04");

    const now = Math.floor(Date.now() / 1000);
    const vmEnv = { VM_LABELS: vm, VM_SEEN: String(now - 30), ROUTE_NOW: String(now) };
    const prVm = { EVENT_NAME: "pull_request", HEAD_REPO: repo, ...vmEnv };
    for (const state of [{ in_progress: { 1: running(6) } }, { in_progress: { 1: running(1) }, queued: { 2: waiting(1, 90) } }]) {
      expect(route({ ...prVm, FAKE_GH: actions(state) }).stderr).toContain("the pool is busy");
      const { linux, fast, integration } = allOutputs({ ...prVm, FAKE_GH: actions(state) });
      expect([linux, fast, integration]).toEqual([vmLabels, ovis, ovis]);
    }
    const long = allOutputs({ ...prVm, FAKE_GH: actions({ in_progress: { 1: running(6) }, queued: { 2: waiting(1, 300) } }) });
    expect([long.linux, long.fast, long.integration]).toEqual([vmLabels, "ubuntu-24.04", "ubuntu-24.04"]);
    const p620 = '["self-hosted","self-hosted-ovis-p620"]';
    const pref = allOutputs({ ...prVm, FAST_LABELS: p620, INTEGRATION_LABELS: p620, FAKE_GH: actions({ in_progress: { 1: running(6) } }) });
    expect([pref.linux, pref.fast, pref.integration]).toEqual([vmLabels, JSON.parse(p620), JSON.parse(p620)]);
    expect(routed({ ...prVm, FAKE_GH: actions({ in_progress: { 1: running(5) }, queued: { 2: waiting(1, 50) } }) })).toEqual(ovis);

    const busy = { in_progress: { 1: running(6) }, queued: { 2: waiting(1, 300) } };
    for (const env of [{ VM_SEEN: "" }, { VM_SEEN: String(now - 400) }, { VM_SEEN: String(now + 400) }, { VM_LABELS: "" }, { VM_LABELS: '"ubuntu-24.04"' }]) {
      expect(routed({ ...prVm, ...env, FAKE_GH: actions(busy) })).toBe("ubuntu-24.04");
    }
    expect(routed({ ...prVm, FAKE_GH: actions({ in_progress: { 1: [...running(6), ...running(3, vmLabels)] }, queued: { 2: waiting(1, 150, vmLabels) } }) })).toEqual(ovis);
    expect(routed({ ...prVm, FAKE_GH: actions({ in_progress: { 1: running(6) }, queued: { 2: waiting(1, 90, vmLabels) } }) })).toEqual(ovis);
    expect(routed({ ...prVm, FAKE_GH: actions({ in_progress: { 1: [...running(6), ...running(8, vmLabels)] }, queued: { 2: waiting(1, 90, vmLabels) } }) })).toEqual(vmLabels);
    const s8 = actions({ in_progress: { 1: running(8) } });
    expect(routed({ ...prVm, HEAD_REPO: "someone/fork", FAKE_GH: s8 })).toBe("ubuntu-24.04");
    expect(routed({ ...vmEnv, EVENT_NAME: "push", REF: "refs/heads/topic", FAKE_GH: s8 })).toEqual(ovis);
    expect(routed({ ...vmEnv, EVENT_NAME: "workflow_dispatch", FAKE_GH: s8 })).toBe("ubuntu-24.04");

    expect(outputs({ EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: vm, FAST_LABELS: pc })).toEqual({ linux: vmLabels, fast: vmLabels });
    expect(outputs({ EVENT_NAME: "push", CONFIGURED_LABELS: vm })).toEqual({ linux: vmLabels, fast: vmLabels });
    expect(outputs({ EVENT_NAME: "pull_request", HEAD_REPO: repo, CONFIGURED_LABELS: vm, FAST_LABELS: pc })).toEqual({ linux: vmLabels, fast: ovis });
    expect(outputs({ EVENT_NAME: "push", CONFIGURED_LABELS: '"ubuntu-24.04"', FAST_LABELS: pc })).toEqual({ linux: "ubuntu-24.04", fast: "ubuntu-24.04" });
    expect(outputs({ EVENT_NAME: "workflow_dispatch", FAST_LABELS: pc })).toEqual({ linux: "ubuntu-24.04", fast: "ubuntu-24.04" });
    expect(outputs({ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", CONFIGURED_LABELS: vm, FAST_LABELS: pc })).toEqual({ linux: "ubuntu-24.04", fast: "ubuntu-24.04" });
    for (const bad of ['"ubuntu-24.04"', '["self-hosted-ovis"]', "[]", "not json"]) expect(outputs({ EVENT_NAME: "push", CONFIGURED_LABELS: vm, FAST_LABELS: bad }).fast).toEqual(vmLabels);
  }, 30_000);

  describe("the fastest machine's own labels for Fast checks and Integration tests", () => {
    const p620 = ["self-hosted", "self-hosted-ovis-p620"];
    const preferred = { FAST_LABELS: JSON.stringify(p620), INTEGRATION_LABELS: JSON.stringify(p620) };
    const pr = { EVENT_NAME: "pull_request", HEAD_REPO: repo, ...preferred };
    const push = { EVENT_NAME: "push", REF: "refs/heads/topic", ...preferred };
    const both = (env: Record<string, string>) => { const { fast, integration } = allOutputs(env); return { fast, integration }; };

    it("uses preferred labels while queue is short and falls back on wait, offline, error, or invalid config", () => {
      expect(both({ ...pr, FAKE_GH: actions({}) })).toEqual({ fast: p620, integration: p620 });
      expect(both({ ...push, FAKE_GH: actions({ in_progress: { 1: running(1, p620) }, queued: { 2: waiting(1, 100, p620) } }) })).toEqual({ fast: p620, integration: p620 });
      expect(allOutputs({ ...pr, FAKE_GH: actions({}) }).linux).toEqual(ovis);
      const one = allOutputs({ EVENT_NAME: "push", INTEGRATION_LABELS: JSON.stringify(p620), FAKE_GH: actions({}) });
      expect({ fast: one.fast, integration: one.integration }).toEqual({ fast: ovis, integration: p620 });
      expect(route({ ...pr, FAKE_GH: actions({}) }).stderr).toContain('Integration tests: self-hosted ["self-hosted","self-hosted-ovis-p620"] (from repository variable CI_INTEGRATION_SELF_HOSTED_LABELS, longest wait 0s)');

      const slow = route({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(1, p620) }, queued: { 2: waiting(1, 150, p620) } }) });
      expect([slow.stdout.split("\n")[1], slow.stdout.split("\n")[3]]).toEqual(['fast=["self-hosted","self-hosted-ovis"]', 'integration=["self-hosted","self-hosted-ovis"]']);
      expect(slow.stderr).toMatch(/Fast checks: self-hosted \["self-hosted","self-hosted-ovis"\] \(a job of CI_FAST_SELF_HOSTED_LABELS has waited 15\ds/);
      expect(both({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 90, p620) } }) })).toEqual({ fast: ovis, integration: ovis });
      expect(route({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 90, p620) } }) }).stderr).toContain("none of theirs is running");
      expect(both({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(1, p620, 2 * 3600) }, queued: { 2: waiting(1, 90, p620) } }) })).toEqual({ fast: ovis, integration: ovis });
      expect(both({ ...push, FAKE_GH: actions({ queued: { 1: waiting(3, 200) } }) })).toEqual({ fast: p620, integration: p620 });
      expect(both({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 180, ["self-hosted-ovis-p620"]) } }) })).toEqual({ fast: ovis, integration: ovis });

      const mixed = JSON.stringify([...ovis, "self-hosted-ovis-p620"]);
      expect(both({ ...pr, FAST_LABELS: mixed, INTEGRATION_LABELS: mixed, FAKE_GH: actions({ in_progress: { 1: running(1) }, queued: { 2: waiting(1, 90, JSON.parse(mixed)) } }) })).toEqual({ fast: ovis, integration: ovis });

      const past = actions({ queued: { 1: waiting(1, 300), 2: waiting(1, 150, p620) } });
      expect(both({ ...push, FAKE_GH: past })).toEqual({ fast: ovis, integration: ovis });
      expect(readFileSync(join(past, "calls"), "utf8")).toContain("/runs/2/jobs");

      const once = actions({ in_progress: { 1: running(2) }, queued: { 2: waiting(1, 30, p620) } });
      const now = Math.floor(Date.now() / 1000);
      route({ ...pr, FAKE_GH: once, RUST_SELF_HOSTED: "true", RUST_SEEN: String(now), WINVM_READY: String(now - 5) });
      const calls = readFileSync(join(once, "calls"), "utf8").trim().split("\n");
      for (const q of ["status=in_progress", "status=queued", "/runs/1/jobs", "/runs/2/jobs"]) expect(calls.filter((c) => c.includes(q))).toHaveLength(1);

      const err = route({ ...push, FAKE_GH: tracker.temp() });
      expect([err.status, err.stdout.split("\n").slice(0, 4)]).toEqual([0, ['linux=["self-hosted","self-hosted-ovis"]', 'fast=["self-hosted","self-hosted-ovis"]', 'rust="ubuntu-24.04"', 'integration=["self-hosted","self-hosted-ovis"]']]);
      expect(err.stderr).toContain("::warning::could not read the self-hosted runners' jobs; Fast checks follow the Linux jobs");

      for (const env of [{ ...pr, HEAD_REPO: "someone/fork" }, { ...pr, HOSTED_ONLY: "true" }, { ...push, CONFIGURED_LABELS: '"ubuntu-24.04"' }, { ...pr, EVENT_NAME: "workflow_dispatch" }, { ...pr, EVENT_NAME: "pull_request_target", HEAD_REPO: "someone/fork" }]) {
        const s = actions({});
        expect(both({ ...env, FAKE_GH: s })).toEqual({ fast: "ubuntu-24.04", integration: "ubuntu-24.04" });
        expect(existsSync(join(s, "calls"))).toBe(false);
      }
      for (const env of [
        { EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: '["self-hosted","self-hosted-ovis-main"]', FAST_LABELS: JSON.stringify(ovis) },
        { EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: '["self-hosted","self-hosted-ovis-main"]', ...preferred },
        { EVENT_NAME: "pull_request", HEAD_REPO: repo, CONFIGURED_LABELS: '["self-hosted","ovis-vm"]', INTEGRATION_LABELS: JSON.stringify(p620) },
      ]) {
        const s = actions({});
        const { linux, fast, integration } = allOutputs({ ...env, FAKE_GH: s });
        expect([{ fast, integration }, existsSync(join(s, "calls"))]).toEqual([{ fast: linux, integration: linux }, false]);
      }
      for (const v of [undefined, "", " ", JSON.stringify(ovis)]) {
        const s = actions({ queued: { 1: waiting(1, 150, p620) } });
        const env: Record<string, string> = { EVENT_NAME: "push", FAKE_GH: s, ...(v === undefined ? {} : { FAST_LABELS: v, INTEGRATION_LABELS: v }) };
        expect([both(env), existsSync(join(s, "calls"))]).toEqual([{ fast: ovis, integration: ovis }, false]);
      }
      for (const bad of ['"ubuntu-24.04"', '["self-hosted-ovis-p620"]', "[]", "not json", '["self-hosted","p620"]\n["self-hosted","other"]']) {
        const r = route({ EVENT_NAME: "push", INTEGRATION_LABELS: bad, FAKE_GH: actions({}) });
        expect(r.stdout.split("\n")[3]).toBe('integration=["self-hosted","self-hosted-ovis"]');
        expect(r.stderr).toContain("::warning::repository variable CI_INTEGRATION_SELF_HOSTED_LABELS must be a JSON array");
      }
    }, 30_000);
  });

  describe("hosted_only (pages.yml's call of ci.yml)", () => {
    const scenarios = (): Record<string, string>[] => [
      { EVENT_NAME: "push", FAKE_GH: actions({}) },
      { EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: '["self-hosted","self-hosted-ovis-main"]', FAKE_GH: actions({}) },
      { EVENT_NAME: "push", REF: "refs/heads/topic", LINUX_LABELS: '["self-hosted","ovis-vm"]', FAST_LABELS: '["self-hosted","self-hosted-ovis"]', FAKE_GH: actions({}) },
      { EVENT_NAME: "push", CONFIGURED_LABELS: '"ubuntu-24.04"' },
      { EVENT_NAME: "push", FAKE_GH: actions({ queued: { 1: waiting(1, 90, ["self-hosted", "self-hosted-ovis-rust"]) } }) },
      { EVENT_NAME: "pull_request", HEAD_REPO: repo, FAKE_GH: actions({}) },
      { EVENT_NAME: "pull_request", HEAD_REPO: repo, FAKE_GH: actions({ queued: { 1: waiting(1, 300) } }) },
      { EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", CONFIGURED_LABELS: labels },
      { EVENT_NAME: "workflow_dispatch" }, { EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: labels }, { EVENT_NAME: "workflow_dispatch", CONFIGURED_LABELS: labels },
    ];

    it("changes nothing when unset/false and forces hosted when true", () => {
      const strip = (s: string) => s.replace(/\d+s\b/g, "<n>s");
      for (const env of scenarios()) {
        const before = route(env);
        for (const value of ["", "false"]) {
          const after = route({ ...env, HOSTED_ONLY: value });
          expect([after.status, after.stdout, strip(after.stderr)]).toEqual([before.status, before.stdout, strip(before.stderr)]);
        }
        expect(outputs({ ...env, HOSTED_ONLY: "true" })).toEqual({ linux: "ubuntu-24.04", fast: "ubuntu-24.04" });
        expect(rust({ ...env, HOSTED_ONLY: "true", RUST_SELF_HOSTED: "true", RUST_SEEN: String(Math.floor(Date.now() / 1000)) })).toBe("ubuntu-24.04");
      }
      expect(outputs({ EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: '"self-hosted"', HOSTED_ONLY: "true" })).toEqual({ linux: "ubuntu-24.04", fast: "ubuntu-24.04" });
    }, 30_000);
  });

  describe("Native Windows install", () => {
    const winvm = ["self-hosted", "self-hosted-ovis-win"];
    const readyAgo = (s: number): string => String(Math.floor(Date.now() / 1000) - s);
    const windows = (env: Record<string, string>) => allOutputs({ FAKE_GH: actions({}), ...env }).windows;
    const pr = { EVENT_NAME: "pull_request", HEAD_REPO: repo };

    it("routes to winvm when fresh and free, and falls back on stale/busy/fork/draft/errors/recheck/ulimit", () => {
      const ready = readyAgo(5);
      for (const env of [pr, { EVENT_NAME: "push", REF: "refs/heads/main" }, { EVENT_NAME: "push", REF: "refs/heads/topic" }]) {
        expect([windows({ ...env, WINVM_READY: ready }), windows({ ...env, WINVM_READY: readyAgo(170) })]).toEqual([winvm, winvm]);
      }
      expect(route({ ...pr, FAKE_GH: actions({}), WINVM_READY: ready }).stderr).toMatch(/Windows: self-hosted .*said it was waiting \ds ago/);

      for (const bad of ["", " ", "0", readyAgo(200), readyAgo(86_400), readyAgo(-120), "soon", "1e9", "-5", "12345678901234"]) {
        expect(windows({ ...pr, WINVM_READY: bad })).toBe("windows-latest");
      }
      expect(route({ ...pr, FAKE_GH: actions({}), WINVM_READY: "0" }).stderr).toContain("Windows: windows-latest (winvm's runner is not waiting for a job (CI_WINVM_READY 0))");

      expect(windows({ ...pr, WINVM_READY: ready, FAKE_GH: actions({ queued: { 1: waiting(1, 10, winvm) } }) })).toBe("windows-latest");
      expect(windows({ ...pr, WINVM_READY: ready, FAKE_GH: actions({ in_progress: { 1: running(1, winvm) } }) })).toBe("windows-latest");
      expect(route({ ...pr, WINVM_READY: ready, FAKE_GH: actions({ in_progress: { 1: [...running(1, winvm), ...waiting(1, 10, winvm)] } }) }).stderr).toContain("Windows: windows-latest (2 job(s) of winvm's label already queued or running)");
      expect(windows({ ...pr, WINVM_READY: ready, FAKE_GH: tracker.temp() })).toBe("windows-latest");
      const free = [...running(1, winvm, 2 * 3600), ...running(2), ...waiting(1, 10, ["self-hosted", "self-hosted-ovis-mac"]), { status: "completed", labels: winvm, created_at: ago(600), started_at: ago(500) }];
      expect(windows({ ...pr, WINVM_READY: ready, FAKE_GH: actions({ in_progress: { 1: free } }) })).toEqual(winvm);

      for (const env of [
        { EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork" }, { EVENT_NAME: "pull_request" },
        { EVENT_NAME: "pull_request_target", HEAD_REPO: "someone/fork" }, { EVENT_NAME: "pull_request_target", HEAD_REPO: repo },
        { EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: labels }, { EVENT_NAME: "workflow_run" }, { EVENT_NAME: "" },
        { ...pr, HOSTED_ONLY: "true" }, { EVENT_NAME: "push", REF: "refs/heads/main", HOSTED_ONLY: "true" },
      ]) expect(windows({ ...env, WINVM_READY: ready })).toBe("windows-latest");

      expect(windows({ ...pr, WINVM_READY: ready, PR_DRAFT: "true" })).toBe("windows-latest");
      expect(route({ ...pr, FAKE_GH: actions({}), WINVM_READY: ready, PR_DRAFT: "true" }).stderr).toContain("Windows: windows-latest (a draft pull request, whose job runs no test)");
      for (const d of ["false", ""]) expect(windows({ ...pr, WINVM_READY: ready, PR_DRAFT: d })).toEqual(winvm);
      expect(windows({ EVENT_NAME: "push", REF: "refs/heads/main", WINVM_READY: ready, PR_DRAFT: "" })).toEqual(winvm);

      const once = actions({ in_progress: { 1: running(2) }, queued: { 2: waiting(1, 30, ["self-hosted", "self-hosted-ovis-rust"]) } });
      expect(allOutputs({ ...pr, FAKE_GH: once, WINVM_READY: ready, RUST_SELF_HOSTED: "true", RUST_SEEN: String(Math.floor(Date.now() / 1000)) }))
        .toEqual({ linux: ovis, fast: ovis, rust: ["self-hosted", "self-hosted-ovis-rust"], integration: ovis, windows: winvm });
      const calls = readFileSync(join(once, "calls"), "utf8").trim().split("\n");
      for (const q of ["status=in_progress", "status=queued", "/runs/1/jobs", "/runs/2/jobs"]) expect(calls.filter((c) => c.includes(q))).toHaveLength(1);

      expect(allOutputs({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 300), 2: waiting(1, 10, winvm) } }), WINVM_READY: ready })).toMatchObject({ linux: "ubuntu-24.04", windows: "windows-latest" });
      const earlyStop = actions({ queued: { 1: [...waiting(1, 300), ...waiting(1, 10, winvm)], 2: waiting(1, 10) } });
      expect(allOutputs({ ...pr, FAKE_GH: earlyStop, WINVM_READY: ready })).toMatchObject({ linux: "ubuntu-24.04", windows: "windows-latest" });
      expect(readFileSync(join(earlyStop, "calls"), "utf8")).not.toContain("/runs/2/jobs");

      const clock = tracker.temp();
      const base = Math.floor(Date.now() / 1000);
      writeStub(clock, "date", `n=$(cat "$FAKE_CLOCK/n" 2>/dev/null || echo 0)\necho $((n + 1)) > "$FAKE_CLOCK/n"\necho $((${base} + n * 100))\n`);
      const recheck = route({ ...pr, FAKE_GH: actions({}), WINVM_READY: String(base - 100), PATH: `${clock}:${bin}:${process.env.PATH ?? ""}`, FAKE_CLOCK: clock });
      expect(recheck.stdout.split("\n")[4]).toBe('windows="windows-latest"');
      expect(recheck.stderr).toMatch(/Windows: windows-latest \(winvm's runner last said it was waiting [2-9]00s ago\)/);

      const ulimitRes = spawnSync("bash", ["-c", 'trap \'\' XFSZ; ulimit -f 0; exec bash "$0"', script], {
        encoding: "utf8", timeout: 5_000,
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, REPOSITORY: repo, EVENT_NAME: "push", REF: "refs/heads/main", WINVM_READY: ready, FAKE_GH: actions({ queued: { 1: waiting(1, 10, winvm) } }) },
      });
      expect([ulimitRes.status, ulimitRes.stdout.split("\n")[4]]).toEqual([0, 'windows="windows-latest"']);

      expect(windows({ EVENT_NAME: "push", REF: "refs/heads/main", WINVM_READY: ready, FAKE_GH: actions({ queued: { 1: [{ status: "queued", labels: ["self-hosted", "self-hosted-ovis-mac"], created_at: null as unknown as string }] } }) })).toEqual(winvm);
      expect(windows({ ...pr, WINVM_READY: ready, FAKE_GH: actions({ in_progress: { 1: [{ status: "in_progress", labels: winvm, created_at: ago(30), started_at: null as unknown as string }] } }) })).toBe("windows-latest");
      expect(allOutputs({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 300) } }), WINVM_READY: ready })).toEqual({ linux: "ubuntu-24.04", fast: "ubuntu-24.04", rust: "ubuntu-24.04", integration: "ubuntu-24.04", windows: winvm });
      expect(allOutputs({ EVENT_NAME: "push", CONFIGURED_LABELS: labels })).toEqual({ linux: JSON.parse(labels), fast: JSON.parse(labels), rust: "ubuntu-24.04", integration: JSON.parse(labels), windows: "windows-latest" });
    }, 30_000);
  });

  describe("the Rust PTY host", () => {
    const ours = ["self-hosted", "self-hosted-ovis-rust"];
    const now = 2_000_000_000;
    const seen = (a: number) => ({ ROUTE_NOW: String(now), RUST_SEEN: String(now - a) });
    const pr = { EVENT_NAME: "pull_request", HEAD_REPO: repo, RUST_SELF_HOSTED: "true", ...seen(30) };
    const push = { EVENT_NAME: "push", REF: "refs/heads/main", RUST_SELF_HOSTED: "true", ...seen(30) };

    it("routes to Rust runners when opted in, fresh, and unqueued, and guards heartbeats, forks, errors, and opt-in", () => {
      expect(rust({ ...pr, FAKE_GH: actions({}) })).toEqual(ours);
      expect(rust({ ...push, FAKE_GH: actions({}) })).toEqual(ours);
      expect(rust({ ...push, MAIN_LABELS: '["self-hosted","self-hosted-ovis-main"]', FAKE_GH: actions({ queued: { 1: waiting(1, 30, ours) } }) })).toEqual(ours);

      const slow = route({ ...pr, FAKE_GH: actions({ in_progress: { 1: running(1, ours) }, queued: { 2: waiting(1, 90, ours) } }) });
      expect(slow.stdout.split("\n")[2]).toBe('rust="ubuntu-24.04"');
      expect(slow.stderr).toMatch(/a job has waited 9\ds for the Rust runners/);
      expect(rust({ ...push, FAKE_GH: actions({ queued: { 1: waiting(1, 90, ["Self-Hosted", "self-hosted-ovis-rust"]) } }) })).toBe("ubuntu-24.04");
      expect(rust({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(3, 600) } }) })).toEqual(ours);
      expect(rust({ ...pr, FAKE_GH: actions({ queued: { 1: waiting(1, 90_000, ours) } }) })).toEqual(ours);

      for (const [hb, why] of [
        [{ ROUTE_NOW: String(now) }, /heartbeat CI_RUST_RUNNER_SEEN is unset or not a number/],
        [{ ROUTE_NOW: String(now), RUST_SEEN: "" }, /unset or not a number/],
        [{ ROUTE_NOW: String(now), RUST_SEEN: "soon" }, /unset or not a number/],
        [seen(301), /no Rust runner seen online for 301s/],
        [seen(86_400), /no Rust runner seen online for 86400s/],
        [seen(-121), /heartbeat is 121s ahead of this clock/],
        [{ ROUTE_NOW: String(now), RUST_SEEN: "999999999999" }, /ahead of this clock/],
      ] as const) {
        for (const base of [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, RUST_SELF_HOSTED: "true" }, { EVENT_NAME: "push", REF: "refs/heads/main", RUST_SELF_HOSTED: "true" }]) {
          const s = actions({});
          const r = route({ ...base, ...hb, FAKE_GH: s });
          expect([r.status, r.stdout.split("\n")[2]]).toEqual([0, 'rust="ubuntu-24.04"']);
          expect(r.stderr).toMatch(why);
          if (base.EVENT_NAME === "push") expect(existsSync(join(s, "calls"))).toBe(false);
        }
      }
      expect(rust({ ...pr, ...seen(300), FAKE_GH: actions({}) })).toEqual(ours);
      expect(rust({ ...pr, ...seen(-120), FAKE_GH: actions({}) })).toEqual(ours);
      expect(rust({ ...pr, ROUTE_NOW: String(now), RUST_SEEN: `00${now - 30}`, FAKE_GH: actions({}) })).toEqual(ours);

      const once = actions({ in_progress: { 1: running(2) }, queued: { 2: waiting(1, 30, ours) } });
      expect(rust({ ...pr, FAKE_GH: once })).toEqual(ours);
      const calls = readFileSync(join(once, "calls"), "utf8").trim().split("\n");
      expect([calls.filter((c) => c.includes("/runs/2/jobs")).length, calls.filter((c) => c.includes("status=queued")).length]).toEqual([1, 1]);

      const err = route(push);
      expect([err.status, err.stdout.split("\n")[2], err.stderr.includes("::warning::could not read the self-hosted runners' jobs; the Rust PTY host uses ubuntu-24.04")]).toEqual([0, 'rust="ubuntu-24.04"', true]);

      for (const env of [
        { EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork" },
        { EVENT_NAME: "pull_request_target", HEAD_REPO: "someone/fork", RUST_SELF_HOSTED: "true" },
        { EVENT_NAME: "workflow_dispatch" }, { EVENT_NAME: "workflow_dispatch", REQUESTED_LABELS: labels },
        { ...pr, CONFIGURED_LABELS: ' "ubuntu-24.04" ' }, { ...push, CONFIGURED_LABELS: '"ubuntu-24.04"' },
      ]) {
        const s = actions({});
        expect([rust({ ...env, FAKE_GH: s }), existsSync(join(s, "calls"))]).toEqual(["ubuntu-24.04", false]);
      }

      for (const optIn of [undefined, "", "false"]) {
        for (const base of [pr, push]) {
          const s = actions({});
          const env: Record<string, string> = { ...base, FAKE_GH: s };
          if (optIn === undefined) delete env["RUST_SELF_HOSTED"]; else env["RUST_SELF_HOSTED"] = optIn;
          expect(rust(env)).toBe("ubuntu-24.04");
          if (base === push) expect(existsSync(join(s, "calls"))).toBe(false);
        }
      }

      const reads = (env: Record<string, string>) => {
        const fake = actions({ queued: { 1: waiting(1, 300), 2: waiting(1, 30) } });
        route({ ...env, FAKE_GH: fake });
        return readFileSync(join(fake, "calls"), "utf8").trim().split("\n").filter((c) => c.includes("/jobs"));
      };
      const off: Record<string, string> = { ...pr }; delete off["RUST_SELF_HOSTED"];
      expect([reads(off).some((c) => c.includes("/runs/2/jobs")), reads(pr).some((c) => c.includes("/runs/2/jobs"))]).toEqual([false, true]);

      const noTmp = route({ EVENT_NAME: "push", TMPDIR: "/nonexistent/for-this-test" });
      expect([noTmp.status, noTmp.stdout]).toEqual([0, 'linux=["self-hosted","self-hosted-ovis"]\nfast=["self-hosted","self-hosted-ovis"]\nrust="ubuntu-24.04"\nintegration=["self-hosted","self-hosted-ovis"]\nwindows="windows-latest"\n']);

      for (const bad of ["yes", "TRUE", "1", " true", '"true"']) {
        const r = route({ ...pr, RUST_SELF_HOSTED: bad, FAKE_GH: actions({}) });
        expect([r.status, r.stdout, r.stderr.includes("::error::repository variable CI_RUST_SELF_HOSTED")]).toEqual([1, "", true]);
      }
      for (const env of [{ ...push, CONFIGURED_LABELS: '"ubuntu-24.04"' }, { EVENT_NAME: "workflow_dispatch", RUST_SELF_HOSTED: "true" }, { ...pr, HOSTED_ONLY: "true" }]) {
        expect(rust({ ...env, FAKE_GH: actions({}) })).toBe("ubuntu-24.04");
      }
      const vm = '["self-hosted","ovis-vm"]';
      expect(rust({ ...pr, CONFIGURED_LABELS: vm, LINUX_LABELS: vm, FAKE_GH: actions({}) })).toEqual(ours);
      expect(rust({ ...push, MAIN_LABELS: '"ubuntu-24.04"', FAKE_GH: actions({}) })).toEqual(ours);
    }, 60_000);
  });

  describe("Browser regression (other scripts)'s parts", () => {
    const ci = loadWorkflow<{ jobs: Record<string, { strategy?: { matrix?: { shard?: string } } }> }>("ci.yml");
    const shard = ci.jobs["browser-other"]!.strategy!.matrix!.shard!;
    const branches = [...shard.matchAll(/contains\(needs\.changes\.outputs\.linux, '([^']+)'\) && '(\[[\d,]*\])'/g)].map((m) => ({ label: m[1]!, parts: m[2]! }));
    const otherwise = /\|\| '(\[[\d,]*\])'\) \}\}$/.exec(shard)![1]!;
    const parts = (env: Record<string, string>): number[] => {
      const linux = route(env).stdout.split("\n")[0]!.slice("linux=".length).toLowerCase();
      return JSON.parse(branches.find(({ label }) => linux.includes(label.toLowerCase()))?.parts ?? otherwise) as number[];
    };

    it("parses the whole matrix expression and picks 3 (PC), 4 (hosted/fork), or 5 (VM) shards", () => {
      expect(`\${{ fromJSON(${branches.map(({ label, parts: p }) => `contains(needs.changes.outputs.linux, '${label}') && '${p}' || `).join("")}'${otherwise}') }}`).toBe(shard);
      const vm = '["self-hosted","ovis-vm"]';
      const vmSeen = String(Math.floor(Date.now() / 1000));
      const busy = actions({ in_progress: { 1: running(6) } });
      for (const [env, expected] of [
        [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork" }, [1, 2, 3, 4]],
        [{ EVENT_NAME: "pull_request", HEAD_REPO: "someone/fork", CONFIGURED_LABELS: labels, REQUESTED_LABELS: labels, LINUX_LABELS: vm, FAST_LABELS: vm }, [1, 2, 3, 4]],
        [{ EVENT_NAME: "pull_request_target", HEAD_REPO: "someone/fork", CONFIGURED_LABELS: labels }, [1, 2, 3, 4]],
        [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, FAKE_GH: actions({}) }, [1, 2, 3]],
        [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: '["self-hosted","self-hosted-ovis-main"]' }, [1, 2, 3]],
        [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, FAKE_GH: actions({ queued: { 1: waiting(1, 300) } }) }, [1, 2, 3, 4]],
        [{ EVENT_NAME: "push", REF: "refs/heads/topic", LINUX_LABELS: vm }, [1, 2, 3, 4, 5]],
        [{ EVENT_NAME: "pull_request", HEAD_REPO: repo, VM_LABELS: vm, VM_SEEN: vmSeen, FAKE_GH: busy }, [1, 2, 3, 4, 5]],
        [{ EVENT_NAME: "push", REF: "refs/heads/main", MAIN_LABELS: '["self-hosted","self-hosted-ovis-main"]', HOSTED_ONLY: "true" }, [1, 2, 3, 4]],
      ] as [Record<string, string>, number[]][]) expect(parts(env)).toEqual(expected);
    }, 30_000);
  });
});
