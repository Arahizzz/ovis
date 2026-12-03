import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { processStart } from "./check.ts";
import {
  demoOnlyScripts, failureSite, longestFirst, processName, programName, quarantineNote, quarantineStatus,
  scriptTimeoutSeconds, serialBrowserScripts, shardScripts, stopReport, stopRun, type StopIo,
} from "./ci-browser-parallel.ts";
import { QUARANTINE, QUARANTINE_MAX_DAYS } from "./ci-browser-quarantine.ts";
import { parseLaneLog } from "./ci-flakes.ts";
import { spawnText, withTempDir, withTempDirSync, writeFiles, writeStub } from "./ci-workflow.test-helpers.ts";

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] !== "Z"; } catch { return true; }
};
const STAND_IN = ["sleep", "1000"];
const commandLine = (pid: number): string[] | null => {
  if (process.platform === "linux") {
    try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1); } catch { return null; }
  }
  const ps = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 ? ps.stdout.trim().split(/\s+/) : null;
};

function standIn(record: string): number | null {
  const match = /^(\d+) (.+)\n$/.exec(record);
  if (!match) throw new Error(`not a stand-in record: ${JSON.stringify(record)}`);
  const pid = Number(match[1]);
  return alive(pid) && commandLine(pid)?.join(" ") === STAND_IN.join(" ") && processStart(pid) === match[2] ? pid : null;
}
function stopStandIn(record: string): void {
  const pid = standIn(record);
  if (pid !== null) process.kill(pid, "SIGKILL");
}

const STARTED = [
  "started() {",
  '  if [ -r /proc/$1/stat ]; then printf \'%s:%s\\n\' "$(cat /proc/sys/kernel/random/boot_id)" "$(sed \'s/.*) //\' /proc/$1/stat | cut -d\' \' -f20)"',
  "  else LC_ALL=C TZ=UTC ps -o lstart= -p $1 | sed 's/^ *//;s/ *$//'; fi",
  "}",
].join("\n");

async function runParallelStub<T>(
  bunBody: (dir: string) => string,
  env: Record<string, string>,
  inspect: (dir: string, res: { stdout: string; stderr: string; code: number; signal: string | null }) => T,
  timeout = 15_000,
): Promise<T> {
  return withTempDir("browser-parallel-test-", async (dir) => {
    const bin = join(dir, "bin");
    writeStub(bin, "bash", 'printf "/stub/chrome\\n"\n');
    writeStub(bin, "bun", `if [ "$1" = scripts/demo-build.ts ]; then exit 0; fi\n${bunBody(dir)}\n`);
    const res = await spawnText([process.execPath, "scripts/ci-browser-parallel.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CHECK_DIR: dir, ...env },
      timeout,
    });
    return inspect(dir, res);
  });
}

async function runStandInStub(end: string, timeoutSeconds: string) {
  let records: string[] = [];
  return runParallelStub(
    (dir) => {
      const [leftover, stubborn] = [join(dir, "leftover.pid"), join(dir, "stubborn.pid")];
      records = [leftover, stubborn];
      return `${STARTED}\n(exec ${STAND_IN.join(" ")}) &\necho "$! $(started $!)" > ${leftover}\n(trap '' TERM; exec ${STAND_IN.join(" ")}) >/dev/null 2>&1 &\necho "$! $(started $!)" > ${stubborn}\necho "PASS a step before the end"\necho "the last line it wrote"\n${end}`;
    },
    { BROWSER_SCRIPTS: "scripts/ui-regression.ts", BROWSER_SCRIPT_TIMEOUT_SECONDS: timeoutSeconds },
    (dir, res) => {
      const logs = join(dir, "browser-logs");
      try {
        return {
          text: res.stdout, code: res.code, signal: res.signal,
          retried: existsSync(join(logs, "ui-regression.attempt-1.log")),
          summary: JSON.parse(readFileSync(join(logs, "summary.json"), "utf8")),
          leftAlive: records.map((f) => standIn(readFileSync(f, "utf8"))).filter((p) => p !== null),
        };
      } finally {
        for (const f of records) { try { if (existsSync(f)) stopStandIn(readFileSync(f, "utf8")); } catch { /* unproven */ } }
      }
    },
  );
}

const ran = Promise.resolve();
function stubIo(parts: Omit<StopIo, "marked" | "now" | "graceMs" | "command"> & { marked?: StopIo["marked"]; command?: StopIo["command"] }, graceMs = 50): StopIo {
  let clock = 0;
  return {
    ...parts,
    processes: async () => { clock += 10; return parts.processes(); },
    marked: parts.marked ?? (() => true),
    command: parts.command ?? ((pid) => `stub-${pid}`),
    now: () => clock,
    graceMs,
  };
}

describe("parallel browser script deadline", () => {
  it("stops a hung script and what it started at the bound, names it with its last lines, and does not run it again", async () => {
    const run = await runStandInStub("exec sleep 1000", "1");
    expect([run.signal, run.code, run.retried, run.leftAlive]).toEqual([null, 1, false, []]);
    expect(run.text).toMatch(/\[worker-0\] TIMEOUT scripts\/ui-regression\.ts: Timed out after 1s; stopped \d+ processes\. Last/);
    expect(run.text).toMatch(/^\[[^\]]+\] the last line it wrote$/m);
    expect(run.text.match(/START scripts\/ui-regression\.ts/g)).toHaveLength(1);
    expect(run.summary.scripts).toEqual([expect.objectContaining({ script: "scripts/ui-regression.ts", code: 124, message: "Timed out after 1s" })]);
  }, 20_000);

  it.skipIf(process.platform !== "linux")("fails a script that exits but leaves a process holding its output, without waiting for the bound", async () => {
    const run = await runStandInStub("exit 0", "60");
    expect([run.signal, run.code, run.retried, run.leftAlive]).toEqual([null, 1, false, []]);
    expect(run.text).toMatch(/\[worker-0\] STOPPED scripts\/ui-regression\.ts: Exited 0, but a process it started still held its output; stopped \d+ processes\. Last/);
    expect(run.text).toMatch(/^\[[^\]]+\] the last line it wrote$/m);
    expect(run.summary.scripts).toEqual([expect.objectContaining({ code: 1, message: "Exited 0, but a process it started still held its output" })]);
  }, 20_000);

  it("handles SIGKILL survivors, late exits, forked children, reused PIDs, EPERM, lost marks, and truncation", async () => {
    // survivors + slow exit
    const alive1 = new Set([11, 12, 13]);
    const sent1: string[] = [];
    const s1 = await stopRun(stubIo({
      processes: async () => [...alive1],
      signal: (pids, name) => { for (const p of pids) { sent1.push(`${name} ${p}`); if (p === 11 || (p === 12 && name === "SIGKILL")) alive1.delete(p); } return []; },
      running: (p) => alive1.has(p),
    }), ran);
    expect(sent1).toEqual(["SIGTERM 11", "SIGTERM 12", "SIGTERM 13", "SIGKILL 12", "SIGKILL 13"]);
    expect(s1).toEqual({ stopped: 2, survivors: ["13 (stub-13)"], unsure: false });
    expect(stopReport("Timed out after 5s", s1)).toBe("Timed out after 5s; stopped 2 processes; could NOT stop: 13 (stub-13).");

    const late = new Set([21]); let killed = false; let looks = 0;
    const sLate = await stopRun(stubIo({
      processes: async () => [...late],
      signal: (_p, n) => { if (n === "SIGKILL") killed = true; return []; },
      running: (p) => !(killed && ++looks > 1) && late.has(p),
      command: () => "slow",
    }), ran);
    expect(sLate).toEqual({ stopped: 1, survivors: [], unsure: false });
    expect(stopReport("Timed out after 5s", sLate)).toBe("Timed out after 5s; stopped 1 process.");

    // forked children + pid reuse
    const a2 = new Set([12]), m2 = new Set([12]), sent2: string[] = [];
    const s2 = await stopRun(stubIo({
      processes: async () => [...m2].filter((p) => a2.has(p)),
      signal: (pids, n) => { for (const p of pids) { sent2.push(`${n} ${p}`); if (n === "SIGKILL") { if (p === 12) { a2.delete(12); a2.add(14); m2.add(14); } if (p === 14) { a2.delete(14); a2.add(15); m2.add(15); } } } return []; },
      running: (p) => a2.has(p),
    }), ran);
    expect(sent2).toEqual(["SIGTERM 12", "SIGKILL 12", "SIGKILL 14", "SIGKILL 15"]);
    expect(s2).toEqual({ stopped: 2, survivors: ["15 (stub-15)"], unsure: false });

    let ended = false;
    expect(await stopRun(stubIo({ processes: async () => (ended ? [] : [31]), signal: (_p, n) => { if (n === "SIGKILL") ended = true; return []; }, running: (p) => p === 31, command: () => "unrelated-daemon" }), ran))
      .toEqual({ stopped: 1, survivors: [], unsure: false });

    // EPERM refused signal + disappearing EPERM + unnamed process
    const a3 = new Set([41, 42]);
    expect(await stopRun(stubIo({ processes: async () => [...a3], signal: (pids, n) => { if (n === "SIGTERM" && pids.includes(42)) a3.delete(42); return pids.filter((p) => p === 41); }, running: () => false }), ran))
      .toEqual({ stopped: 1, survivors: ["41 (stub-41)"], unsure: true });

    let found61 = [61, 62];
    const s61 = await stopRun(stubIo({ processes: async () => found61, signal: (pids, n) => { if (n === "SIGTERM") found61 = []; return pids.filter((p) => p === 61); }, running: () => false }), ran);
    expect(s61).toEqual({ stopped: 1, survivors: ["61 (stub-61)"], unsure: true });
    expect(stopReport("Timed out after 5s", s61)).toBe("Timed out after 5s; stopped 1 process; could NOT stop: 61 (stub-61); processes started at the last moment may not be listed.");

    const s71 = await stopRun(stubIo({ processes: async () => [71], signal: (p) => p, running: () => false, command: () => "" }), ran);
    expect(s71.survivors).toEqual(["71"]);
    expect(stopReport("Timed out after 5s", s71)).toContain("could NOT stop: 71;");

    // mark gone before signal, and process exited between scan and mark check
    const a4 = new Set([12]), f4 = new Set([12]), sent4: string[] = [];
    const s4 = await stopRun(stubIo({
      processes: async () => [...f4].filter((p) => a4.has(p)),
      signal: (pids, n) => { for (const p of pids) { sent4.push(`${n} ${p}`); if (n === "SIGKILL" && p === 12) { a4.delete(12); a4.add(14); f4.add(14); } } return []; },
      running: (p) => a4.has(p), marked: (p) => p !== 14,
    }), ran);
    expect([sent4, s4]).toEqual([["SIGTERM 12", "SIGKILL 12"], { stopped: 1, survivors: ["14 (stub-14)"], unsure: true }]);

    const a5 = new Set([12]), f5 = new Set([12]), sent5: string[] = [];
    const s5 = await stopRun(stubIo({
      processes: async () => [...f5].filter((p) => a5.has(p) || p === 14),
      signal: (pids, n) => { for (const p of pids) { sent5.push(`${n} ${p}`); if (n === "SIGKILL" && p === 12) { a5.delete(12); a5.add(15); f5.add(14); f5.add(15); } } return []; },
      running: (p) => a5.has(p), marked: () => false,
    }), ran);
    expect([sent5, s5.survivors]).toEqual([["SIGTERM 12", "SIGKILL 12"], ["15 (stub-15)"]]);

    // >20 survivors capped
    const s27 = await stopRun(stubIo({ processes: async () => Array.from({ length: 27 }, (_, i) => 100 + i), signal: () => [], running: () => true, command: (p) => `p${p}` }), ran);
    expect([s27.survivors.length, s27.survivors[0], s27.survivors[19], s27.survivors[20], s27.stopped]).toEqual([21, "100 (p100)", "119 (p119)", "and 7 more", 0]);

    // forked at last kill with 0 grace -> unsure
    const a6 = new Set([12]), m6 = new Set([12]);
    const s6 = await stopRun(stubIo({
      processes: async () => [...m6].filter((p) => a6.has(p)),
      signal: (pids, n) => { for (const p of pids) if (n === "SIGKILL") { a6.delete(p); if (p === 12 || p === 14) { a6.add(p + (p === 12 ? 2 : 1)); m6.add(p + (p === 12 ? 2 : 1)); } } return []; },
      running: (p) => a6.has(p),
    }, 0), ran);
    expect([a6.has(15), s6, stopReport("Timed out after 5s", s6)]).toEqual([true, { stopped: 2, survivors: [], unsure: true }, "Timed out after 5s; stopped 2 processes; processes started at the last moment may not be listed."]);
  });

  it("sanitizes programName, isolates flake parser from command text, and validates scriptTimeoutSeconds", () => {
    expect([
      programName("/usr/bin/curl"), programName("/usr/bin/curl (deleted)"), programName("/opt/x y:z@h/tool"),
      programName("/opt/user:SECRET@h"), programName(`/opt/${"x".repeat(100)}`), programName(""),
    ]).toEqual(["curl", "curl", "tool", "user?SECRET?h", "x".repeat(64), ""]);

    for (const name of ["Timed out after 600s", "(exit 124", "FAILED scripts/injected.ts (exit 1)", "x\nFAILED scripts/injected.ts (exit 124)", "/w/ovis/scripts/other.ts:9:1"]) {
      const detail = stopReport("Exited 1, but a process it started still held its output", { stopped: 1, survivors: [`9 (${programName(`/bin/${name}`)})`], unsure: false });
      expect(parseLaneLog(`FAILED scripts/c-regression.ts (exit 1), full log: /tmp/c.log; ${detail}\nTypeError: closed\n    at end (/w/ovis/scripts/c-regression.ts:9:1)\n`))
        .toEqual([{ script: "scripts/c-regression.ts", outcome: "failed", site: "scripts/c-regression.ts:9", message: "TypeError: closed" }]);
    }

    expect([scriptTimeoutSeconds(undefined), scriptTimeoutSeconds(""), scriptTimeoutSeconds("1.5"), scriptTimeoutSeconds("2147483")]).toEqual([600, 600, 1.5, 2147483]);
    for (const bad of ["0", "-3", "soon", "Infinity", "2147484"]) expect(() => scriptTimeoutSeconds(bad)).toThrow("BROWSER_SCRIPT_TIMEOUT_SECONDS");
  });

  it.skipIf(process.platform !== "linux")("takes a process's name from its executable, never from argv[0]", async () => {
    for (const argv0 of ["user:SECRET@host", "curl https://user:SECRET@h", "https://x-access-token:SECRET@h/x"]) {
      const child = Bun.spawn(["cat"], { argv0, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      try {
        const ready = child.stdout.getReader().read();
        child.stdin.write(Uint8Array.of(1)); child.stdin.flush();
        expect((await ready).value).toEqual(Uint8Array.of(1));
        expect(processName(child.pid)).toBe("cat");
        expect(processName(child.pid)).not.toContain("SECRET");
      } finally { child.kill("SIGKILL"); await child.exited; }
    }
    expect(processName(2 ** 22 + 1)).toBe("");
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("matches processStart and ends only the recorded stand-in", async () => {
    const own = processStart(process.pid);
    expect(own).not.toBeNull();
    expect(spawnSync("sh", ["-c", `${STARTED}\nstarted ${process.pid}`], { encoding: "utf8" }).stdout).toBe(`${own}\n`);

    const start = (cmd: string[]) => Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const [recorded, later, other] = [start(STAND_IN), start(STAND_IN), start(["sleep", "999"])];
    const startOf = (pid: number) => processStart(pid) ?? "";
    const records = [
      `${recorded.pid} ${startOf(recorded.pid)}\n`,
      `${later.pid} ${startOf(later.pid).replace(/\d+$/, (n) => String(Number(n) - 1))}\n`,
      `${other.pid} ${startOf(other.pid)}\n`,
    ];
    try {
      expect(standIn(records[0]!)).toBe(recorded.pid);
      for (const r of records) stopStandIn(r);
      later.kill("SIGTERM"); other.kill("SIGTERM");
      await Promise.all([recorded.exited, later.exited, other.exited]);
      expect([recorded.signalCode, later.signalCode, other.signalCode]).toEqual(["SIGKILL", "SIGTERM", "SIGTERM"]);
    } finally { for (const c of [recorded, later, other]) c.kill("SIGKILL"); }
  });
});

describe("parallel browser order, shards, timestamps, and quarantine", () => {
  it("orders longest first (unknowns first), validates timings table, and shards deterministically", () => {
    expect(longestFirst(["e.ts", "a.ts", "d.ts", "b.ts", "c.ts"], { "a.ts": 10, "b.ts": 300, "c.ts": 50, "d.ts": 50, "e.ts": 0 })).toEqual(["b.ts", "d.ts", "c.ts", "a.ts", "e.ts"]);
    expect(longestFirst(["a.ts", "b.ts"], {})).toEqual(["a.ts", "b.ts"]);
    const base = { "a.ts": 10, "b.ts": 300, "c.ts": 50 };
    expect(longestFirst(["a.ts", "new.ts", "c.ts", "b.ts"], base)).toEqual(["new.ts", "b.ts", "c.ts", "a.ts"]);
    expect(longestFirst(["a.ts", "new-1.ts", "b.ts", "new-2.ts", "c.ts", "new-3.ts"], base)).toEqual(["new-1.ts", "new-2.ts", "new-3.ts", "b.ts", "c.ts", "a.ts"]);
    expect(longestFirst(["a.ts", "odd.ts", "b.ts"], { ...base, "odd.ts": Number.NaN })).toEqual(["odd.ts", "b.ts", "a.ts"]);

    const timings = JSON.parse(readFileSync(join(import.meta.dir, "ci-browser-timings.json"), "utf8")) as Record<string, number>;
    const listed = serialBrowserScripts();
    expect(Object.keys(timings).filter((s) => !listed.includes(s))).toEqual([]);
    expect(Object.values(timings).every((s) => Number.isFinite(s) && s >= 0)).toBe(true);

    const t5 = { "a.ts": 200, "b.ts": 100, "c.ts": 100, "d.ts": 90, "e.ts": 10 };
    expect(shardScripts(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], t5, "1/2")).toEqual(["a.ts", "d.ts"]);
    expect(shardScripts(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], t5, "2/2")).toEqual(["b.ts", "c.ts", "e.ts"]);
    expect([1, 2, 3, 4].map((k) => shardScripts(listed, timings, `${k}/4`)).flat().sort()).toEqual([...listed].sort());

    expect(shardScripts(["new.ts", "a.ts", "b.ts", "c.ts"], { "a.ts": 300, "b.ts": 100, "c.ts": 20 }, "1/2")).toEqual(["a.ts"]);
    expect(shardScripts(["new.ts", "a.ts", "b.ts", "c.ts"], { "a.ts": 300, "b.ts": 100, "c.ts": 20 }, "2/2")).toEqual(["new.ts", "b.ts", "c.ts"]);
    expect(shardScripts(["new-1.ts", "new-2.ts", "a.ts"], { "a.ts": 100, "b.ts": 100, "c.ts": 100 }, "1/2")).toEqual(["new-1.ts", "a.ts"]);
    expect(shardScripts(["new-1.ts", "new-2.ts", "a.ts"], { "a.ts": 100, "b.ts": 100, "c.ts": 100 }, "2/2")).toEqual(["new-2.ts"]);

    const half = Object.fromEntries(Object.entries(timings).filter((_, i) => i % 2 === 0));
    for (const total of [1, 2, 3, 4, 7]) {
      const shards = Array.from({ length: total }, (_, k) => shardScripts(listed, half, `${k + 1}/${total}`));
      expect(shards.flat().sort()).toEqual([...listed].sort());
      for (const s of shards) expect(s).toEqual(listed.filter((x) => s.includes(x)));
      expect(shards).toEqual(Array.from({ length: total }, (_, k) => shardScripts(listed, half, `${k + 1}/${total}`)));
    }
    expect(shardScripts(["a.ts", "b.ts", "c.ts"], {}, "2/2")).toEqual(["b.ts"]);
    for (const shard of ["1/1", undefined, " "]) expect(shardScripts(["a.ts", "b.ts"], {}, shard)).toEqual(["a.ts", "b.ts"]);
    for (const bad of ["0/2", "3/2", "1/0", "2", "a/b", "1/2/3"]) expect(() => shardScripts(["a.ts"], {}, bad)).toThrow("BROWSER_SHARD");
  });

  it("timestamps script log lines without changing status output or summary JSON", async () => {
    await runParallelStub(
      () => 'printf "PASS stubbed browser step\\nFAIL stubbed failure marker\\nSERVER listening on 127.0.0.1:4321"',
      { BROWSER_SCRIPTS: "scripts/ui-regression.ts", BROWSER_RETRY: "0" },
      (dir, { stdout, stderr, code }) => {
        expect([stderr, code]).toEqual(["", 0]);
        expect(stdout).toContain("[worker-0] PASS scripts/ui-regression.ts");
        expect(stdout).toContain("Total: 1/1 passed");
        const log = readFileSync(join(dir, "browser-logs/ui-regression.log"), "utf8");
        for (const line of ["PASS stubbed browser step", "FAIL stubbed failure marker", "SERVER listening on 127\\.0\\.0\\.1:4321"]) {
          expect(log).toMatch(new RegExp(`^\\[\\d{4}-\\d\\d-\\d\\dT[^\\]]+\\] ${line}$`, "m"));
        }
        expect(failureSite(`${log}[2026-10-23T00:00:00.000Z] AssertionError: stub failure\n[2026-10-23T00:00:00.000Z]     at run (/repo/scripts/ui-regression.ts:1:1)`))
          .toEqual({ site: "scripts/ui-regression.ts:1", message: "AssertionError: stub failure" });
        const summary = readFileSync(join(dir, "browser-logs/summary.json"), "utf8");
        for (const needle of ['"workers": 1', '"passed": 1', '"total": 1', '"flaky": []', '"script": "scripts/ui-regression.ts"', '"code": 0']) expect(summary).toContain(needle);
        expect(summary).not.toContain("timestamp");
      },
      10_000,
    );
  });

  it("validates quarantine status, notes, table entries, and fails unquarantined flakes", async () => {
    const entry = { until: "2026-12-02", issue: 4026 };
    expect(quarantineStatus("scripts/a.ts", {}, "2026-11-18")).toEqual({ state: "unlisted" });
    expect(quarantineStatus("scripts/a.ts", { "scripts/a.ts": entry }, "2026-12-02")).toEqual({ state: "quarantined", entry });
    expect(quarantineStatus("scripts/a.ts", { "scripts/a.ts": entry }, "2026-12-03")).toEqual({ state: "ended", entry });
    expect(quarantineNote({ state: "quarantined", entry })).toContain("until 2026-12-02 (#4026)");
    for (const status of [{ state: "unlisted" } as const, { state: "ended", entry } as const]) {
      expect(quarantineNote(status)).toContain("fails the lane");
      expect(quarantineNote(status)).toContain("scripts/ci-browser-quarantine.ts");
    }
    expect(quarantineNote({ state: "ended", entry })).toContain("ran out after 2026-12-02");

    const lane = serialBrowserScripts();
    const today = new Date().toISOString().slice(0, 10);
    const limit = new Date(Date.parse(`${today}T00:00:00Z`) + QUARANTINE_MAX_DAYS * 86_400_000).toISOString().slice(0, 10);
    const wrong = Object.entries(QUARANTINE).flatMap(([script, { until, issue }]) => [
      ...(lane.includes(script) ? [] : [`${script}: not in scripts/ci-browser.sh`]),
      ...(/^\d{4}-\d\d-\d\d$/.test(until) && !Number.isNaN(Date.parse(`${until}T00:00:00Z`)) && new Date(`${until}T00:00:00Z`).toISOString().startsWith(until) ? [] : [`${script}: until "${until}" is not a YYYY-MM-DD date`]),
      ...(until <= limit ? [] : [`${script}: until ${until} is more than ${QUARANTINE_MAX_DAYS} days ahead (${limit} at most)`]),
      ...(Number.isInteger(issue) && issue > 0 ? [] : [`${script}: issue ${issue} is not an issue number`]),
    ]);
    expect(wrong).toEqual([]);

    const script = lane.find((name) => !(name in QUARANTINE))!;
    const name = script.replace(/^scripts\//, "").replace(/\.ts$/, "");
    await runParallelStub(
      (dir) => `if [ -e ${dir}/ran ]; then echo "PASS on the second run"; exit 0; fi\ntouch ${dir}/ran\necho "AssertionError: a stub race"\nexit 1`,
      { BROWSER_SCRIPTS: script, BROWSER_EXCLUDE: "", BROWSER_SHARD: "", BROWSER_RETRY: "", GITHUB_ACTIONS: "", GITHUB_STEP_SUMMARY: "" },
      (dir, { stdout, code }) => {
        expect(code).toBe(1);
        expect(stdout).toContain(`FLAKY ${script} (`);
        expect(stdout).toContain("It is not quarantined, so it fails the lane");
        expect(parseLaneLog(stdout)).toEqual([{ script, outcome: "flaky", site: null, message: "AssertionError: a stub race" }]);
        const summary = JSON.parse(readFileSync(join(dir, "browser-logs/summary.json"), "utf8"));
        expect([summary.flaky, summary.notQuarantined]).toEqual([[script], [script]]);
        expect(existsSync(join(dir, "browser-logs", `${name}.attempt-1.log`))).toBe(true);
      },
    );
  });
});

describe("the scripts a change to the server alone leaves out", () => {
  const BASE_APP = {
    "scripts/demo-build.ts": "", "vite.config.ts": "import './scripts/plugin.ts';", "scripts/plugin.ts": "",
    "src/main.tsx": "import '../shared/protocol.ts';", "src/pwa.ts": "",
    "site/demo/transport.ts": "import '../../src/lib/api';", "src/lib/api.ts": "", "shared/protocol.ts": "",
  };
  const withRepo = (files: Record<string, string>, check: (root: string) => void) =>
    withTempDirSync("demo-only-", (root) => { writeFiles(root, { ...BASE_APP, ...files }); check(root); });

  it("finds pure demo scripts and excludes any server chain or dynamic load", () => {
    withRepo({
      "scripts/pure-demo-regression.ts": "import { x } from './lib/page.ts'; import '../shared/protocol.ts';",
      "scripts/lib/page.ts": "import '../../src/lib/api';",
      "scripts/deep-demo-regression.ts": "import './lib/helper';",
      "scripts/lib/helper.ts": "export const load = () => import('../../server/http.ts');",
      "scripts/direct-demo-regression.ts": "import { createServer } from '../server/index';",
      "scripts/spawn-demo-regression.ts": "Bun.spawn(['bun', join(repo, 'server', 'index.ts')]);",
      "scripts/path-demo-regression.ts": "const fixture = readFileSync('server/fixtures/a.json');",
      "scripts/missing-demo-regression.ts": "import './lib/gone';",
      "scripts/computed-demo-regression.ts": "const helper = './lib/page.ts'; await import(helper);",
      "scripts/spaced-demo-regression.ts": "const helper = './lib/page.ts'; await import /* loader */ (helper);",
      "scripts/template-demo-regression.ts": "const access = readFileSync(`${process.cwd()}/server/access.ts`);",
      "scripts/rooted-demo-regression.ts": "import { x } from '/server/http.ts';",
      "scripts/glob-demo-regression.ts": "const all = import.meta.glob('../src/*.ts');",
      "scripts/shell-demo-regression.ts": "Bun.spawnSync(['sh', '-c', 'cat server/http.ts']);",
      "scripts/broken-demo-regression.ts": "import { x } from './lib/page.ts'; const = ;",
      "scripts/typed-demo-regression.ts": "const page: typeof import('./lib/page.ts') = await import('./lib/page.ts'); await import(`data:text/javascript;base64,${code}`);",
      "scripts/pure-regression.ts": "", "server/http.ts": "", "server/index.ts": "",
    }, (root) => {
      const all = ["pure-demo", "deep-demo", "direct-demo", "spawn-demo", "path-demo", "missing-demo", "computed-demo", "spaced-demo", "template-demo", "rooted-demo", "glob-demo", "shell-demo", "broken-demo", "typed-demo", "pure"].map((n) => `scripts/${n}-regression.ts`);
      expect(demoOnlyScripts(all, root)).toEqual(["scripts/pure-demo-regression.ts", "scripts/typed-demo-regression.ts"]);
    });

    for (const files of [
      { "site/demo/transport.ts": "import { x } from '../../server/entries';", "server/entries.ts": "" },
      { "src/pwa.ts": "const worker = './sw.ts'; void import(worker);" },
      { "scripts/plugin.ts": "const entry = new URL('../src/boot.ts', import.meta.url);", "src/boot.ts": "import { on } from '../server/flags';", "server/flags.ts": "" },
      { "scripts/plugin.ts": "const name = '../src/boot.ts'; const entry = new URL(name, import.meta.url);", "src/boot.ts": "" },
      { "vite.config.ts": "const revision = readFileSync('server/app-revision.ts', 'utf8');" },
    ] as Record<string, string>[]) {
      withRepo({ "scripts/pure-demo-regression.ts": "", ...files }, (root) => expect(demoOnlyScripts(["scripts/pure-demo-regression.ts"], root)).toEqual([]));
    }
  });

  it("lets a part emptied by BROWSER_LIVE_ONLY pass without a browser, and fails empty shards otherwise", () => {
    const lane = (env: Record<string, string>) => spawnSync("bun", ["scripts/ci-browser-parallel.ts"], {
      cwd: join(import.meta.dir, ".."), encoding: "utf8", timeout: 30_000,
      env: { ...process.env, BROWSER_SCRIPTS: "scripts/sidebar-filter-demo-regression.ts,scripts/sidebar-spacing-demo-regression.ts", BROWSER_SHARD: "2/2", BROWSER_LIVE_ONLY: "", ...env },
    });
    const empty = lane({ BROWSER_LIVE_ONLY: "true" });
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain("no script left for this part (shard 2/2)");
    expect(empty.stdout).not.toContain("Building demo app");
    const unexplained = lane({ BROWSER_SCRIPTS: "scripts/sidebar-filter-demo-regression.ts" });
    expect([unexplained.status, unexplained.stderr.includes("No browser scripts selected for shard 2/2")]).toEqual([1, true]);
    const emptyAnyway = lane({ BROWSER_LIVE_ONLY: "true", BROWSER_SHARD: "3/3", BROWSER_SCRIPTS: "scripts/sidebar-filter-demo-regression.ts,scripts/ui-regression.ts" });
    expect([emptyAnyway.status, emptyAnyway.stderr.includes("No browser scripts selected for shard 3/3")]).toEqual([1, true]);
  });
});
