import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { failureSite, scriptOutcome, selectBrowserScripts, serialBrowserScripts, shardScripts } from "./ci-browser-parallel.ts";
import { withTempDirSync, writeStub } from "./ci-workflow.test-helpers.ts";

const pages = readFileSync(new URL("../.github/workflows/pages.yml", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

function indentedSection(source: string, parent: string, name: string, indent: number): string {
  const lines = source.split("\n");
  const parentLine = lines.indexOf(`${" ".repeat(indent - 2)}${parent}:`);
  if (parentLine < 0) throw new Error(`Missing ${parent} section`);
  const prefix = " ".repeat(indent);
  const start = lines.indexOf(`${prefix}${name}:`, parentLine + 1);
  if (start < 0) throw new Error(`Missing ${name} in ${parent}`);
  let end = start + 1;
  while (end < lines.length && !new RegExp(`^${prefix}[^\\s#][^:]*:`).test(lines[end] ?? "")) end++;
  return lines.slice(start, end).join("\n");
}
const pageJob = (name: string): string => indentedSection(pages, "jobs", name, 2);
const ciJob = (name: string): string => indentedSection(ci, "jobs", name, 2);

describe("Browser failure sites", () => {
  it.each([
    ["PASS lines", "PASS scripts/ui-regression.ts\nPASS all checks", { site: null, message: null }],
    ["first assertion frame", '65 | assert(Date.now() < deadline, "input regression timed out");\n                                    ^\nAssertionError: input regression timed out\n generatedMessage: false,\n      at /w/herdr-web-ui/herdr-web-ui/scripts/terminal-input-regression.ts:65:32\n      at checkTerminalInput (/w/herdr-web-ui/herdr-web-ui/scripts/terminal-input-regression.ts:81:11)', { site: "scripts/terminal-input-regression.ts:65", message: "AssertionError: input regression timed out" }],
    ["skips Playwright frames", "  TimeoutError: waitFor: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('.prompt-card') to be detached\n      at /w/herdr-web-ui/herdr-web-ui/node_modules/playwright-core/lib/coreBundle.js:57694:13\n      at checkSplitView (/w/herdr-web-ui/herdr-web-ui/scripts/split-view-regression.ts:509:13)", { site: "scripts/split-view-regression.ts:509", message: "TimeoutError: waitFor: Timeout 30000ms exceeded." }],
    ["error with no script frame", "TypeError: broken\n  at /tmp/node_modules/scripts/helper.ts:2:1", { site: null, message: "TypeError: broken" }],
  ] as const)("%s", (_label, log, expected) => expect(failureSite(log)).toEqual(expected));
});

describe("Pages deployment gate", () => {
  it("wires triggers, concurrency, SHA pinning, current check, and deploy permissions", () => {
    const [validate, build, deploy] = [pageJob("validate"), pageJob("build"), pageJob("deploy")];
    expect(validate).toContain("uses: ./.github/workflows/ci.yml");
    expect(validate).toContain("if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'");
    expect(validate).toContain("permissions:\n      contents: read");
    expect(build).not.toContain("needs:");
    expect(build).toContain('echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"');
    expect(deploy).toMatch(/needs:\s*\[validate, build, current\]/);
    for (const pattern of [/workflow_dispatch:\n/, /^  group: pages$/m, /workflow_run:\n\s+workflows: \[CI\]\n\s+types: \[completed\]\n\s+branches: \[main\]/]) expect(pages).toMatch(pattern);
    expect(pages).toContain("cancel-in-progress: false");
    expect(pages).not.toMatch(/^  push:/m);
    expect(ci).toMatch(/group: validation-/);
    for (const name of ["validate", "build", "deploy"]) expect(pageJob(name)).toContain("github.ref == 'refs/heads/main'");
    for (const name of ["windows-install", "fast", "integration", "browser-main", "browser-other"]) expect(ciJob(name)).toContain("ref: ${{ github.sha }}");
    for (const [job, field] of [["build", "ref"], ["deploy", "EXPECTED_SHA"], ["deploy", "VALIDATED_SHA"], ["deploy", "DEPLOYED_SHA"]] as const) {
      expect(pageJob(job)).toContain(`${field}: \${{ github.event.workflow_run.head_sha || github.sha }}`);
    }
    for (const job of [build, deploy]) {
      for (const cond of [
        "github.event_name == 'workflow_dispatch' ||", "(github.event_name == 'workflow_run' &&",
        "github.event.workflow_run.conclusion == 'success' &&", "github.event.workflow_run.event == 'push' &&",
        "github.event.workflow_run.head_repository.full_name == github.repository))",
      ]) expect(job).toContain(cond);
    }
    for (const needle of [
      "always() &&", "needs.build.result == 'success' &&", "(needs.validate.result == 'success' ||",
      "(needs.validate.result == 'skipped' &&", "github.event_name == 'workflow_run' &&\n      github.event.workflow_run.conclusion == 'success')) &&",
      "contents: read", "pages: write", "id-token: write", "set -euo pipefail",
      'gh api "repos/${GITHUB_REPOSITORY}/commits/main" --jq \'.sha\'', 'if [[ "$latest_sha" != "$EXPECTED_SHA" ]]',
      "Validated SHA:", "Built SHA:", "Deployed SHA:", "${{ needs.build.outputs.sha }}",
    ]) expect(deploy).toContain(needle);
    expect(deploy.indexOf("Verify deployment SHA is current")).toBeLessThan(deploy.indexOf("actions/deploy-pages@"));
  });

  it("skips the deploy job, not the run, when main moved on while it built", () => {
    type Job = { if?: string; needs?: string[]; environment?: unknown; permissions?: Record<string, string>; outputs?: Record<string, string>; "continue-on-error"?: unknown; steps?: { "continue-on-error"?: unknown }[] };
    const { current, deploy, build } = (Bun.YAML.parse(pages) as { jobs: Record<string, Job> }).jobs as Record<"current" | "deploy" | "build", Job>;
    expect([current.environment, current.permissions, current.needs, current.outputs?.stale]).toEqual([undefined, { contents: "read" }, ["validate", "build"], "${{ steps.current.outputs.stale }}"]);
    expect(deploy.needs).toEqual(["validate", "build", "current"]);
    expect(deploy.if).toContain("needs.current.result == 'success' && needs.current.outputs.stale == 'false'");
    expect(deploy.environment).toBeDefined();
    expect(current.if).toContain("needs.build.result == 'success'");
    expect(deploy.if).toContain("needs.build.result == 'success'");
    expect(build["continue-on-error"]).toBeUndefined();
    expect(build.steps?.some((s) => s["continue-on-error"] !== undefined)).toBe(false);
  });

  it("keeps reports and verification evidence for CI jobs", () => {
    const evidence = [".ci/browser-evidence/**/*.png", ".ci/browser-evidence/**/*.json", ".ci/browser-evidence/**/*.zip"];
    for (const [name, needles] of [
      ["fast", ["CHECK_DIR: ${{ github.workspace }}/.ci", ".ci/report.json", "if: always()", ".ci/**/*.log", ...evidence]],
      ["integration", ["CHECK_DIR: ${{ github.workspace }}/.ci", ".ci/report.json", "if: always()", ".ci/**/*.log", ".ci/config/herdr/sessions/*/test-server.log"]],
      ["browser-main", ["if: always()", ".ci/browser-logs/**", ...evidence]],
    ] as const) {
      const text = ciJob(name);
      for (const needle of needles) expect(text).toContain(needle);
    }
    const uploads = ciJob("browser-other").split(/^      - name: /m).filter((s) => s.includes("actions/upload-artifact@"));
    const onSuccess = uploads.find((s) => /^        if: success\(\)$/m.test(s));
    const otherwise = uploads.find((s) => /^        if: failure\(\) \|\| cancelled\(\)$/m.test(s));
    expect(uploads).toHaveLength(2);
    for (const step of [onSuccess, otherwise]) { expect(step).toContain(".ci/report.json"); expect(step).toContain(".ci/browser-logs/**"); }
    expect(onSuccess).not.toContain(".ci/browser-evidence/");
    for (const needle of evidence) expect(otherwise).toContain(needle);
  });
});

describe("Browser lane script lists", () => {
  const serial = serialBrowserScripts();
  const env = (job: string, name: string) => job.match(new RegExp(`^\\s+${name}: (.+)$`, "m"))?.[1];

  it("matches ci-browser.sh, splits cleanly across CI jobs and matrix shards, and validates options", () => {
    const sh = readFileSync(new URL("./ci-browser.sh", import.meta.url), "utf8");
    const runs = [...sh.matchAll(/^run_script (\S+)/gm)].map((m) => m[1]).filter((s) => s !== "scripts/demo-build.ts");
    expect(serial).toEqual(runs);
    for (const s of ["scripts/ui-regression.ts", "scripts/ui-contexts-regression.ts", "scripts/ui-contexts-layout-regression.ts", "scripts/sidebar-spacing-demo-regression.ts"]) expect(serial).toContain(s);
    expect(new Set(serial).size).toBe(serial.length);

    const shards = ["browser-main", "browser-other"].map((name) => {
      const job = ciJob(name);
      expect(job).toContain("run: bun run check run -- bun scripts/ci-browser-parallel.ts");
      return selectBrowserScripts(serial, env(job, "BROWSER_SCRIPTS"), env(job, "BROWSER_EXCLUDE"));
    });
    expect(shards.flat().length).toBe(serial.length);
    expect([...shards.flat()].sort()).toEqual([...serial].sort());

    const other = ciJob("browser-other");
    const selected = selectBrowserScripts(serial, env(other, "BROWSER_SCRIPTS"), env(other, "BROWSER_EXCLUDE"));
    const timings = JSON.parse(readFileSync(new URL("./ci-browser-timings.json", import.meta.url), "utf8")) as Record<string, number>;
    const sizes = [...env(other, "shard")!.matchAll(/'\[([\d,]*)\]'/g)].map((m) => m[1]!.split(",").map(Number));
    expect(sizes.map((l) => l.length).sort()).toEqual([3, 4, 5]);
    for (const list of sizes) {
      expect(list).toEqual(list.map((_, i) => i + 1));
      const parts = list.map((p) => shardScripts(selected, timings, `${p}/${list.length}`));
      const times = new Map<string, number>();
      for (const s of parts.flat()) times.set(s, (times.get(s) ?? 0) + 1);
      expect(selected.filter((s) => times.get(s) !== 1), `${list.length} parts: in no part or in two`).toEqual([]);
      expect(parts.flat().length).toBe(selected.length);
      for (const p of parts) expect(p.length).toBeGreaterThan(0);
    }

    expect(ciJob("integration")).toContain("run: bun run check integration");
    for (const name of ["integration", "browser-main", "browser-other"]) {
      const job = ciJob(name);
      expect(env(job, "CHECK_MAX_RUNS")).toMatch(/^[1-8]$/);
      const wait = Number(env(job, "CHECK_WAIT_SECONDS"));
      const timeout = Number(job.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
      expect(wait).toBeGreaterThan(0);
      expect(timeout * 60).toBeGreaterThanOrEqual(wait + 600);
    }

    expect([scriptOutcome(0, false), scriptOutcome(0, true), scriptOutcome(1, true), scriptOutcome(1, false)]).toEqual(["pass", "flaky", "fail", "fail"]);
    expect(() => selectBrowserScripts(serial, "scripts/missing-regression.ts")).toThrow("scripts/missing-regression.ts");
    expect(() => selectBrowserScripts(serial, undefined, "scripts/missing-regression.ts")).toThrow("scripts/missing-regression.ts");
    expect(selectBrowserScripts(serial, undefined, "scripts/ui-regression.ts")).toEqual(serial.filter((s) => s !== "scripts/ui-regression.ts"));

    const main = ciJob("browser-main");
    expect(selectBrowserScripts(serial, env(main, "BROWSER_SCRIPTS"))).toEqual([
      "scripts/ui-regression.ts", "scripts/ui-terminal-regression.ts", "scripts/ui-ime-regression.ts",
      "scripts/ui-access-regression.ts", "scripts/ui-contexts-regression.ts", "scripts/ui-contexts-layout-regression.ts",
    ]);
    expect(env(main, "BROWSER_WORKERS")).toBe("2");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const s of ["ui-regression.ts", "ui-terminal-regression.ts", "ui-ime-regression.ts", "ui-access-regression.ts", "ui-contexts-regression.ts", "ui-contexts-layout-regression.ts", "sticky-modifiers-regression.ts"]) {
      expect(pkg.scripts["test:ui"]).toContain(`bun scripts/${s}`);
    }
    expect(env(ciJob("integration"), "HERDR_TEST_SHARDS")).toBe("${{ runner.environment == 'self-hosted' && '4' || '1' }}");
    expect(env(other, "BROWSER_WORKERS")).toBe("${{ runner.environment == 'self-hosted' && '6' || '3' }}");
    expect(env(other, "BROWSER_SHARD")).toBe("${{ matrix.shard }}/${{ strategy.job-total }}");
  });
});

describe("Extracted UI checks", () => {
  it("refuses a direct mobile viewport run in unit mode instead of silently passing", () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./mobile-viewport-regression.ts", import.meta.url))], {
      encoding: "utf8", timeout: 5_000, env: { ...process.env, HERDR_TEST_MODE: "unit" },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HERDR_TEST_MODE=unit");
  });

  it("moves all 24 existing checks exactly once, in order, without removing core input checks", () => {
    const moved = [
      "checkSplitView", "checkBackgroundTabKeepsTerminalSize", "checkPushSettings", "checkWakeLock", "checkSecretInput",
      "checkTerminalCopy", "checkPaneFind", "checkUsageMeters", "checkNotificationStartup", "checkNotificationView",
      "checkMobileViewport", "checkTerminalPinch", "checkMobileTabs", "checkTabMenu", "checkDefaultView",
      "checkComposerReconnect", "checkDroplet", "checkTakeOver", "checkAlertSound", "checkChatKeepsTerminalSize",
      "checkPaneSwitchKeepsTerminalSize", "checkFocusedWindowReclaimsTerminalSize", "checkUpdateNotice", "checkTelemetrySettings",
    ];
    const calls = (src: string) => [...src.matchAll(/\b(check[A-Z]\w*)\(/g)].map((m) => m[1]!);
    const core = calls(readFileSync(new URL("./ui-regression.ts", import.meta.url), "utf8"));
    const contexts = calls(readFileSync(new URL("./ui-contexts-checks.ts", import.meta.url), "utf8"));
    expect(contexts.filter((n) => moved.includes(n))).toEqual(moved);
    expect(core.filter((n) => moved.includes(n))).toEqual([]);
    for (const name of ["checkTerminalInput", "checkSafariIme", "checkHeldDraftPaneSwitch", "checkCommandBackspace", "checkCtrlEnter", "checkCommandArrows"]) {
      expect(core.filter((c) => c === name)).toHaveLength(1);
    }
  });

  it.each(
    ["ui-contexts-regression.ts", "ui-contexts-layout-regression.ts", "ui-terminal-regression.ts", "ui-ime-regression.ts", "ui-access-regression.ts"]
      .flatMap((s) => (["unit", "live"] as const).map((mode) => [s, mode] as const)),
  )("%s refuses %s execution before touching a herdr daemon", (script, mode) => {
    withTempDirSync("ui-context-guard-", (root) => {
      const invoked = join(root, "invoked");
      const herdr = writeStub(root, "herdr", 'printf called > "$HERDR_GUARD_LOG"\nexit 1\n');
      const result = spawnSync(process.execPath, [fileURLToPath(new URL(`./${script}`, import.meta.url))], {
        encoding: "utf8", timeout: 5_000,
        env: {
          ...process.env, TMPDIR: root, XDG_CONFIG_HOME: root, OVIS_HERDR_BIN: herdr, HERDR_GUARD_LOG: invoked,
          HERDR_SOCKET: join(root, "no-parent.sock"), HERDR_TEST_MODE: mode === "unit" ? "unit" : "integration", HERDR_TEST_LIVE: mode === "live" ? "1" : "",
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr.toLowerCase()).toContain(mode);
      expect(existsSync(invoked)).toBe(false);
    });
  });
});

const guardShell = (job: string): string => {
  const guard = pageJob(job).match(/        run: \|\n([\s\S]*?)(?=\n      -|\n  [a-z-]+:|$)/)?.[1]
    ?.split("\n").map((line) => line.replace(/^          /, "")).join("\n");
  if (!guard) throw new Error(`Missing SHA guard shell in ${job}`);
  return guard;
};

describe.skipIf(process.platform === "win32")("Pages SHA guard execution", () => {
  const sha = "a".repeat(40);
  const newer = "b".repeat(40);

  it.each([
    ["current: passes the validated build at main's head", "current", sha, sha, "0", 0, "false"],
    ["current: ends a run main has moved past without failing it", "current", sha, newer, "0", 0, "true"],
    ["current: rejects an artifact from another commit", "current", newer, sha, "0", 1, null],
    ["current: fails closed when GitHub denies the lookup", "current", sha, sha, "1", 1, null],
    ["current: rejects a malformed API response", "current", sha, "null", "0", 1, null],
    ["deploy: accepts the validated build at current main", "deploy", sha, sha, "0", 0, null],
    ["deploy: refuses a commit main moved past after the current job", "deploy", sha, newer, "0", 1, null],
    ["deploy: rejects an artifact from another commit", "deploy", newer, sha, "0", 1, null],
    ["deploy: fails closed when GitHub denies the lookup", "deploy", sha, sha, "1", 1, null],
  ] as [string, string, string, string, string, number, string | null][])("%s", (_name, job, built, latest, api, code, stale) => {
    withTempDirSync("pages-guard-", (root) => {
      writeStub(root, "gh", '#!/usr/bin/env bash\nif [[ "$CASE_API" != 0 ]]; then exit "$CASE_API"; fi\nprintf "%s\\n" "$CASE_LATEST"\n');
      const output = join(root, "github-output");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-c", guardShell(job)], {
        encoding: "utf8", timeout: 5_000,
        env: { PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "fixture/repository", EXPECTED_SHA: sha, BUILT_SHA: built, CASE_API: api, CASE_LATEST: latest, GITHUB_OUTPUT: output },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(code);
      expect(readFileSync(output, "utf8").match(/^stale=(.*)$/m)?.[1] ?? null).toBe(stale);
      const notice = result.stdout.split("\n").find((line) => line.startsWith("::notice title=Deployment skipped::"));
      expect(notice !== undefined).toBe(stale === "true");
      if (notice) expect(notice).toBe(`::notice title=Deployment skipped::This run built ${sha}, and main is now ${newer}, so it deploys nothing.`);
    });
  });
});
