import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  acquire, acquireWaiting, applyHostLimits, checkoutIdentity, CI_NODE_MAJOR, describeGroup, describeHolders,
  DESK_WAIT_MS, endGroup, holdFile, HOST_LIMITS, isolate, lock, lockPort, MAX_LOCK_PORT, MAX_RUNS_LIMIT, maxRuns,
  needsLock, plan, processStart, sanitizeCommand, slotsDir, stopSessions, takeTicket, teardown, ticketDesk,
  ticketPorts, waitSeconds, warnNodeVersionMismatch,
} from "./check.ts";
import { deadPid, initGitRepo, readUntil, writeFiles, writeStub } from "./ci-workflow.test-helpers.ts";

const checkScript = fileURLToPath(new URL("./check.ts", import.meta.url));
const made: string[] = [];
const held: { release: () => void }[] = [];
afterEach(() => {
  for (const h of held.splice(0).reverse()) { try { h.release(); } catch {} }
  for (const p of made.splice(0)) rmSync(p, { recursive: true, force: true });
});
const scratchBase = existsSync("/tmp") ? realpathSync("/tmp") : tmpdir();
const scratch = (): string => { const d = mkdtempSync(join(scratchBase, "hwc-")); made.push(d); return d; };
const track = <T>(r: T): T => { if (r && typeof r === "object" && "release" in r) held.push(r as { release: () => void }); return r; };
const release = (r: unknown): void => { if (r && typeof r === "object" && "release" in r) (r as { release: () => void }).release(); };
const SLOTS_DIR_ENV = ["CHECK_SLOTS_DIR", "CHECK_SLOTS_MAX_RUNS"];

function freePortRange(count: number): number {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 12_000);
    const listeners: { stop: (force?: boolean) => void }[] = [];
    try {
      for (let i = 0; base + i <= ticketPorts(base, count, count).at(-1)!; i++) listeners.push(Bun.listen({ hostname: "127.0.0.1", port: base + i, socket: { data() {} } }));
      return base;
    } catch {} finally { for (const l of listeners) l.stop(true); }
  }
  throw new Error("no free port range");
}

function twoRanges(): [number, number] {
  const first = freePortRange(3);
  let second = freePortRange(3);
  while (Math.abs(first - second) <= 3) second = freePortRange(3);
  return [first, second];
}

const listen = (stream: Readable): ((text: string) => Promise<void>) => {
  let said = "";
  const waiting: { text: string; resolve: () => void }[] = [];
  stream.on("data", (chunk: Buffer) => {
    said += chunk.toString();
    for (const w of waiting.splice(0)) if (said.includes(w.text)) w.resolve(); else waiting.push(w);
  });
  return (text) => new Promise((resolve) => { if (said.includes(text)) resolve(); else waiting.push({ text, resolve }); });
};
const errno = (code: string): Error => Object.assign(new Error(`${code} (fixture)`), { code });
const within = <T>(promise: Promise<T>, ms: number, what: string, detail: () => string = () => ""): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} within ${ms} ms ${detail()}`.trim())), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};
const processState = (pid: number): string => {
  try { return readFileSync(`/proc/${pid}/status`, "utf8").split("\n").filter((l) => /^(?:State|PPid):/.test(l)).join(", "); }
  catch (e) { return `pid ${pid}: ${(e as NodeJS.ErrnoException).code ?? "no /proc"}`; }
};

describe("plan and check environment", () => {
  it("parses modes, locks, sanitization, lockPort, waitSeconds, maxRuns, slotsDir, host limits, and Node version", async () => {
    for (const [args, expected] of [
      [["fast"], { fast: true, lanes: [], command: null, build: false, concurrent: false }],
      [["browser"], { fast: false, lanes: ["browser"], command: null, build: false, concurrent: false }],
      [["browser", "integration"], { fast: false, lanes: ["integration", "browser"], command: null, build: false, concurrent: false }],
      [["full"], { fast: true, lanes: ["integration", "browser"], command: null, build: false, concurrent: false }],
      [["concurrent"], { fast: false, lanes: ["integration", "browser"], command: null, build: false, concurrent: true }],
      [["run", "bun", "test", "./a.test.ts"], { fast: false, lanes: [], command: ["bun", "test", "./a.test.ts"], build: false, concurrent: false }],
      [["run", "--build", "bun", "scripts/browser-qa.ts"], { fast: false, lanes: [], command: ["bun", "scripts/browser-qa.ts"], build: true, concurrent: false }],
      [["run", "--build", "--", "bun", "scripts/browser-qa.ts"], { fast: false, lanes: [], command: ["bun", "scripts/browser-qa.ts"], build: true, concurrent: false }],
    ] as [string[], object][]) expect(plan(args)).toEqual(expected);
    for (const args of [[], ["quick"], ["fast", "run"], ["run"]]) expect(() => plan(args)).toThrow("Usage");
    expect([needsLock(plan(["run", "bun", "test", "./a.contract.test.ts"])), needsLock(plan(["fast"])), needsLock(plan(["concurrent"]))]).toEqual([true, false, true]);
    expect(sanitizeCommand(["bun", "--api-token", "private", "--access-token=value", "https://example.test/?token=secret"]))
      .toEqual(["bun", "--api-token", "[REDACTED]", "--access-token=[REDACTED]", "https://example.test/?token=[REDACTED]"]);

    expect([lockPort({}), lockPort({ CHECK_LOCK_PORT: "" }), lockPort({ CHECK_LOCK_PORT: "1024" }), lockPort({ CHECK_LOCK_PORT: String(MAX_LOCK_PORT) }), lockPort({ CHECK_LOCK_PORT: "50000" })])
      .toEqual([41737, 41737, 1024, MAX_LOCK_PORT, 50000]);
    for (const v of ["1023", String(MAX_LOCK_PORT + 1), "65535", "65536", "-1", "1.5", "port", " 5000"]) expect(() => lockPort({ CHECK_LOCK_PORT: v })).toThrow("CHECK_LOCK_PORT");

    const base = lockPort({ CHECK_LOCK_PORT: String(MAX_LOCK_PORT) });
    expect([ticketPorts(base, MAX_RUNS_LIMIT, MAX_RUNS_LIMIT).at(-1), ticketPorts(MAX_LOCK_PORT + 1, MAX_RUNS_LIMIT, MAX_RUNS_LIMIT).at(-1)]).toEqual([65535, 65536]);
    const topHeld = await acquireWaiting({ slots: MAX_RUNS_LIMIT, scan: MAX_RUNS_LIMIT, pid: process.pid, checkout: `/top-${process.pid}`, base }, { waitMs: 10_000, pollMs: 20 });
    if (!("release" in topHeld)) throw new Error(`the top lock range is held on this PC: ${describeHolders(topHeld.holders)}`);
    topHeld.release();

    const warnings: string[] = [];
    warnNodeVersionMismatch("v24.18.0", (m) => { warnings.push(m); });
    warnNodeVersionMismatch("v22.16.0", (m) => { warnings.push(m); });
    warnNodeVersionMismatch(null, (m) => { warnings.push(m); });
    expect(warnings).toEqual(["check: warning: local Node v24.18.0 differs from CI Node 22"]);
    expect(Number(readFileSync(fileURLToPath(new URL("./self-hosted-runner/Dockerfile", import.meta.url)), "utf8").match(/^ARG NODE_VERSION=(\d+)\./m)?.[1])).toBe(CI_NODE_MAJOR);

    expect([waitSeconds({}), waitSeconds({ CHECK_WAIT_SECONDS: "" }), waitSeconds({ CHECK_WAIT_SECONDS: "0" }), waitSeconds({ CHECK_WAIT_SECONDS: "1800" }), waitSeconds({ CHECK_WAIT_SECONDS: "7200" })]).toEqual([0, 0, 0, 1800, 7200]);
    for (const v of ["7201", "-1", "1.5", "ten", " 30"]) expect(() => waitSeconds({ CHECK_WAIT_SECONDS: v })).toThrow("CHECK_WAIT_SECONDS");

    expect([maxRuns({}, 32), maxRuns({}, 64), maxRuns({}, 16), maxRuns({}, 15), maxRuns({}, 4), maxRuns({ CHECK_MAX_RUNS: "" }, 32), maxRuns({ CHECK_MAX_RUNS: "1" }, 32), maxRuns({ CHECK_MAX_RUNS: "8" }, 4)]).toEqual([2, 2, 2, 1, 1, 2, 1, 8]);
    for (const v of ["0", "9", "-1", "1.5", "two", " 3"]) expect(() => maxRuns({ CHECK_MAX_RUNS: v }, 32)).toThrow("CHECK_MAX_RUNS");

    const wf = { CHECK_MAX_RUNS: "3", HERDR_TEST_SHARDS: "4", BROWSER_WORKERS: "6", UNIT_TEST_WORKERS: "4" };
    const host: Record<string, string | undefined> = { ...wf, CHECK_HOST_MAX_RUNS: "6", CHECK_HOST_TEST_SHARDS: "8", CHECK_HOST_BROWSER_WORKERS: "12", CHECK_HOST_UNIT_WORKERS: "" };
    applyHostLimits(host);
    expect(host).toMatchObject({ CHECK_MAX_RUNS: "6", HERDR_TEST_SHARDS: "8", BROWSER_WORKERS: "12", UNIT_TEST_WORKERS: "4" });
    expect(maxRuns(host, 4)).toBe(6);
    const plain: Record<string, string | undefined> = { ...wf }; applyHostLimits(plain); expect(plain).toEqual(wf);
    const bad: Record<string, string | undefined> = { CHECK_MAX_RUNS: "3", CHECK_HOST_MAX_RUNS: "12" }; applyHostLimits(bad); expect(() => maxRuns(bad, 32)).toThrow("CHECK_MAX_RUNS");

    const sentence = "taken from /check-slots on this runner: merge main into the branch";
    const sd: Record<string, string | undefined> = { CHECK_MAX_RUNS: "3", CHECK_HOST_MAX_RUNS: sentence, CHECK_SLOTS_DIR: "/check-slots", CHECK_SLOTS_MAX_RUNS: "6", CHECK_HOST_TEST_SHARDS: "8" };
    applyHostLimits(sd); expect(sd).toMatchObject({ CHECK_MAX_RUNS: "6", HERDR_TEST_SHARDS: "8" });
    const un: Record<string, string | undefined> = { CHECK_MAX_RUNS: "3", CHECK_HOST_MAX_RUNS: sentence, CHECK_SLOTS_DIR: "/check-slots" };
    applyHostLimits(un); expect(maxRuns(un, 32)).toBe(3);
    const bef: Record<string, string | undefined> = { CHECK_MAX_RUNS: "3", CHECK_HOST_MAX_RUNS: sentence };
    applyHostLimits(bef); expect(() => maxRuns(bef, 32)).toThrow(`CHECK_MAX_RUNS must be a whole number from 1 to 8, not "${sentence}"`);
    const p2: Record<string, string | undefined> = { CHECK_MAX_RUNS: "3", CHECK_SLOTS_MAX_RUNS: "6" };
    applyHostLimits(p2); expect(maxRuns(p2, 32)).toBe(3);

    expect([slotsDir({}), slotsDir({ CHECK_SLOTS_DIR: "" }), slotsDir({ CHECK_SLOTS_DIR: "/check-slots" }), slotsDir({ CHECK_SLOTS_DIR: "/check-slots", CHECK_LOCK_PORT: "" }), slotsDir({ CHECK_SLOTS_DIR: "/check-slots", CHECK_LOCK_PORT: "50000" })])
      .toEqual([undefined, undefined, "/check-slots", "/check-slots", undefined]);

    const cliEnv: Record<string, string | undefined> = { ...process.env, CHECK_MAX_RUNS: "3", CHECK_HOST_MAX_RUNS: "12" };
    for (const n of ["CHECK_DIR", "CHECK_REPORT", ...SLOTS_DIR_ENV]) delete cliEnv[n];
    const cli = spawnSync(process.execPath, [checkScript, "run", "--", "true"], { env: cliEnv, encoding: "utf8", timeout: 30_000 });
    expect([cli.error, cli.status, cli.stderr.includes('CHECK_MAX_RUNS must be a whole number from 1 to 8, not "12"')]).toEqual([undefined, 2, true]);
  }, 30_000);
});

describe("isolate", () => {
  it("isolates login shell, directories, session names, socket limits, and refuses live herdr", () => {
    const dir = scratch(), home = join(dir, "home"), logout = join(dir, "logout-read");
    writeFiles(home, { ".bashrc": "export TEST_STARTUP_READ=yes\n", ".bash_profile": "export TEST_STARTUP_READ=yes\n", ".profile": "export TEST_STARTUP_READ=yes\n", "bash-env": "export TEST_STARTUP_READ=yes\n", ".bash_logout": `printf logout > '${logout}'\n` });
    const { env: shellEnv } = isolate({ SHELL: "/bin/zsh", HOME: home, BASH_ENV: join(home, "bash-env") }, dir);
    if (process.platform === "win32") expect(shellEnv["SHELL"]).toBe("/bin/zsh");
    else if (!existsSync("/bin/bash")) expect(shellEnv["SHELL"]).toBe("/bin/sh");
    else {
      const shell = shellEnv["SHELL"]!;
      const setsid = ["/usr/bin/setsid", "/bin/setsid"].find((p) => existsSync(p));
      for (const args of setsid ? [["-i"], ["-l", "-i"], []] : [[]]) {
        const probe = [shell, ...args, "-c", 'printf "%s|%s" "${TEST_STARTUP_READ-unread}" "$1"; exit', "test", "argument with spaces"];
        const r = setsid ? spawnSync(setsid, probe, { env: shellEnv, encoding: "utf8" }) : spawnSync(probe[0]!, probe.slice(1), { env: shellEnv, encoding: "utf8" });
        expect([r.status, r.stdout, existsSync(logout)]).toEqual([0, "unread|argument with spaces", false]);
      }
    }

    const first = isolate({ PATH: "/bin", XDG_CONFIG_HOME: "/home/someone/.config" });
    const second = isolate({ PATH: "/bin" });
    try {
      expect(first.env["PATH"]).toBe("/bin");
      expect(first.env["XDG_CONFIG_HOME"]).not.toBe("/home/someone/.config");
      for (const n of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "OVIS_STATE_DIR"]) {
        expect(existsSync(first.env[n]!)).toBe(true);
        expect(first.env[n]).not.toBe(second.env[n]);
        if (process.platform !== "win32") expect(statSync(first.env[n]!).mode & 0o777).toBe(0o700);
      }
      expect(first.sessions).toBe(join(first.env["XDG_CONFIG_HOME"]!, "herdr", "sessions"));
      expect(first.env["HERDR_TEST_SESSION"]).toMatch(/^check-[0-9a-f]{6}$/);
      expect(first.env["HERDR_TEST_SESSION"]).not.toBe(second.env["HERDR_TEST_SESSION"]);
      expect([first.env["HERDR_TEST_SHARDS"], isolate({ HERDR_TEST_SHARDS: "4" }, scratch()).env["HERDR_TEST_SHARDS"], isolate({ LANGUAGE: "ko:en_AU:en" }, scratch()).env["LANGUAGE"]]).toEqual(["1", "4", "en_US:en"]);
    } finally {
      const rootDir = join(first.env["XDG_CONFIG_HOME"]!, "..");
      first.remove(); second.remove();
      expect(existsSync(rootDir)).toBe(false);
    }

    const kept = scratch(), iso = isolate({}, kept);
    expect(iso.env["XDG_CONFIG_HOME"]).toBe(join(kept, "config"));
    iso.remove();
    expect(existsSync(join(kept, "config"))).toBe(true);
    expect(() => isolate({}, join(scratch(), "a".repeat(80)))).toThrow("too long for a unix socket");
    expect(() => isolate({ HERDR_TEST_LIVE: "1" }, scratch())).toThrow("HERDR_TEST_LIVE");

    const { env: stripped } = isolate({ HERDR_SOCKET: "/live.sock", HERDR_SOCKET_PATH: "/live.sock", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_TAB_ID: "w1:t1", HERDR_WORKSPACE_ID: "w1", HERDR_CONFIG_PATH: "/home/me/herdr.toml", OVIS_HERDR_BIN: "/bin/herdr" }, scratch());
    expect(Object.keys(stripped).filter((n) => n.startsWith("HERDR_") || n.startsWith("OVIS_")).sort()).toEqual(["HERDR_SOCKET", "HERDR_TEST_DISPOSABLE_CONFIG", "HERDR_TEST_SESSION", "HERDR_TEST_SHARDS", "OVIS_HERDR_BIN", "OVIS_STATE_DIR"]);
    expect(stripped["HERDR_SOCKET"]).toBe(join(stripped["XDG_CONFIG_HOME"]!, "herdr", "sessions", stripped["HERDR_TEST_SESSION"]!, "herdr.sock"));
  });
});

describe("lock and slots", () => {
  const freePort = (): number => { const p = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); const port = p.port; p.stop(true); return port; };
  const stepper = () => {
    let asleep = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>();
    return {
      sleep: async () => { const w = wake; asleep.resolve(); await w.promise; },
      asleep: () => asleep.promise,
      wake: () => { asleep = Promise.withResolvers(); const w = wake; wake = Promise.withResolvers(); w.resolve(); },
    };
  };

  it("holds a port lock, detects non-run listeners, and frees on release or SIGKILL", async () => {
    const port = freePort();
    const first = track(await lock(port, 111));
    expect("release" in first).toBe(true);
    expect(await lock(port, 222)).toEqual({ heldBy: 111 });
    release(first);
    const next = track(await lock(port, 222));
    expect("release" in next).toBe(true);
    release(next);

    const other = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(s) { s.end("hello"); }, data() {} } });
    try { expect(await lock(other.port, 222)).toEqual({ heldBy: Number.NaN }); } finally { other.stop(true); }

    const kPort = freePort();
    const holder = Bun.spawn([process.execPath, "-e", `const { lock } = await import(${JSON.stringify(checkScript)}); await lock(${kPort}, 111, "/a"); console.log("HELD"); setInterval(() => {}, 1000);`], { stdout: "pipe" });
    try {
      await readUntil(holder.stdout, "HELD", "the holder ended before it held the lock");
      expect(await lock(kPort, 222)).toEqual({ heldBy: 111, checkout: "/a" });
      holder.kill("SIGKILL"); await holder.exited;
      const after = track(await lock(kPort, 222));
      expect("release" in after).toBe(true);
    } finally { holder.kill("SIGKILL"); }
  });

  it("allocates slots, enforces capacity/same-checkout/runner-identity/legacy/admission/simultaneous rules", async () => {
    const b1 = freePortRange(3);
    track(await lock(b1, 111, "/other"));
    const mine = track(await acquire({ slots: 3, scan: 3, base: b1, pid: 222, checkout: "/mine" }));
    expect(mine).toMatchObject({ port: b1 + 1 });
    expect(await lock(b1 + 1, 333)).toEqual({ heldBy: 222, checkout: "/mine" });

    const b2 = freePortRange(3);
    track(await lock(b2, 111, "/a")); track(await lock(b2 + 1, 333, "/c"));
    const busy = await acquire({ slots: 2, scan: 3, base: b2, pid: 222, checkout: "/b" });
    expect(busy).toEqual({ refused: "busy", holders: [{ port: b2, heldBy: 111, checkout: "/a" }, { port: b2 + 1, heldBy: 333, checkout: "/c" }] });
    expect(describeHolders((busy as { holders: Parameters<typeof describeHolders>[0] }).holders)).toBe(`port ${b2}: pid 111 in /a; port ${b2 + 1}: pid 333 in /c`);
    expect("release" in track(await lock(b2 + 2, 444))).toBe(true);

    const b3 = freePortRange(3);
    track(await lock(b3 + 2, 111, "/mine"));
    expect(await acquire({ slots: 2, scan: 3, base: b3, pid: 222, checkout: "/mine" })).toEqual({ refused: "same-checkout", holders: [{ port: b3 + 2, heldBy: 111, checkout: "/mine" }] });
    const f3 = track(await lock(b3, 333)); expect("release" in f3).toBe(true); release(f3);
    expect(track(await acquire({ slots: 2, scan: 3, base: b3, pid: 222, checkout: "/elsewhere" }))).toMatchObject({ port: b3 });

    // cross-base checkout claim + slots=0 mutual exclusion + admission port independence
    const [rA, rB] = twoRanges(), cLock = join(scratch(), "checkout.lock");
    const c1 = track(await acquire({ slots: 1, scan: 3, base: rA, checkout: "/same", checkoutLock: cLock }));
    expect("release" in c1).toBe(true);
    expect(track(await acquire({ slots: 1, scan: 3, base: rB, checkout: "/same", checkoutLock: cLock }))).toEqual({ refused: "same-checkout", holders: [{ port: rB + 3, heldBy: process.pid, checkout: "/same" }] });
    release(c1);
    const c2 = track(await acquire({ slots: 1, scan: 3, base: rB, checkout: "/same", checkoutLock: cLock }));
    expect("release" in c2).toBe(true); release(c2);

    const fast = track(await acquire({ slots: 0, scan: 3, base: rA, checkout: "/same", checkoutLock: cLock }));
    expect("release" in fast).toBe(true);
    expect(track(await acquire({ slots: 0, scan: 3, base: rA, checkout: "/same", checkoutLock: cLock }))).toMatchObject({ refused: "same-checkout", holders: [{ heldBy: process.pid, checkout: "/same" }] });
    expect(track(await acquire({ slots: 1, scan: 3, base: rA, checkout: "/same", checkoutLock: cLock }))).toMatchObject({ refused: "same-checkout", holders: [{ heldBy: process.pid, checkout: "/same" }] });
    release(fast);
    const lane = track(await acquire({ slots: 1, scan: 3, base: rA, checkout: "/same", checkoutLock: cLock }));
    expect(track(await acquire({ slots: 0, scan: 3, base: rA, checkout: "/same", checkoutLock: cLock }))).toMatchObject({ refused: "same-checkout" });
    expect(track(await acquire({ slots: 0, scan: 3, base: rA, checkout: "/other", checkoutLock: join(scratch(), "checkout.lock") }))).toMatchObject({ port: null });
    release(lane);

    const bAdm = freePortRange(3);
    track(await lock(bAdm + 3, 111, "/admitting"));
    expect(track(await acquire({ slots: 0, scan: 3, base: bAdm, checkout: "/mine", checkoutLock: join(scratch(), "checkout.lock") }))).toMatchObject({ port: null });

    // runner identity distinguishes shared path
    const bId = freePortRange(3), path = "/w/herdr-web-ui/herdr-web-ui";
    expect(checkoutIdentity(path, {})).toBe(path);
    const [id1, id2] = [checkoutIdentity(path, { RUNNER_NAME: "herdr-ci-pc-1" }), checkoutIdentity(path, { RUNNER_NAME: "herdr-ci-pc-2" })];
    expect(id1).not.toBe(id2);
    track(await lock(bId, 111, id1));
    expect(track(await acquire({ slots: 2, scan: 3, base: bId, pid: 222, checkout: id2 }))).toMatchObject({ port: bId + 1 });
    expect(await acquire({ slots: 2, scan: 3, base: bId, pid: 222, checkout: id1 })).toEqual({ refused: "same-checkout", holders: [{ port: bId, heldBy: 111, checkout: id1 }] });

    // higher slot counted when capacity lowered + legacy checkout-less holder + simultaneous admission
    const bHi = freePortRange(4);
    track(await lock(bHi + 1, 111, "/other"));
    expect(track(await acquire({ slots: 1, scan: 3, base: bHi, pid: 222, checkout: "/mine" }))).toEqual({ refused: "busy", holders: [{ port: bHi + 1, heldBy: 111, checkout: "/other" }] });
    expect("release" in track(await lock(bHi, 333))).toBe(true);

    const bOld = freePortRange(3);
    track(await lock(bOld, 111));
    expect(track(await acquire({ slots: 2, scan: 3, base: bOld, checkout: "/mine" }))).toEqual({ refused: "busy", holders: [{ port: bOld, heldBy: 111 }] });
    expect("release" in track(await lock(bOld + 1, 222, "/other"))).toBe(true);

    const bSim = freePortRange(3);
    const sim = await Promise.all([acquire({ slots: 1, scan: 3, base: bSim, checkout: "/first" }), acquire({ slots: 1, scan: 3, base: bSim, checkout: "/second" })]);
    for (const r of sim) track(r);
    expect(sim.filter((r) => "release" in r)).toHaveLength(1);
    for (const r of sim) release(r);
    expect("release" in track(await acquire({ slots: 1, scan: 3, base: bSim, checkout: "/third" }))).toBe(true);
  });

  it("handles stale checkout markers, file/socket takeover, zombie/reused PIDs, long reports, and resources", async () => {
    const dead = deadPid();
    const b1 = freePortRange(3), c1 = join(scratch(), "checkout.lock");
    writeFileSync(`${c1}.check-lock`, JSON.stringify({ pid: dead, checkout: "/dead" }));
    expect("release" in track(await acquire({ slots: 1, scan: 3, base: b1, checkout: "/mine", checkoutLock: c1 }))).toBe(true);
    expect(JSON.parse(readFileSync(`${c1}.check-lock`, "utf8")).pid).toBe(process.pid);

    const b2 = freePortRange(3), c2 = join(scratch(), "checkout.lock"), m2 = `${c2}.check-lock`;
    writeFileSync(m2, JSON.stringify({ pid: dead, checkout: "/dead" }));
    writeFileSync(`${m2}.reclaim`, JSON.stringify({ pid: process.pid, checkout: "/reclaimer" }));
    expect(track(await acquire({ slots: 1, scan: 3, base: b2, checkout: "/mine", checkoutLock: c2, fileTakeover: true }))).toEqual({ refused: "same-checkout", holders: [{ port: b2 + 3, heldBy: process.pid, checkout: "/reclaimer" }] });
    expect(readFileSync(m2, "utf8")).toContain('"/dead"');

    const c3 = join(scratch(), "checkout.lock"), m3 = `${c3}.check-lock`, stale = JSON.stringify({ pid: dead, checkout: "/dead" });
    writeFileSync(m3, stale); writeFileSync(`${m3}.reclaim`, stale);
    const [r3a, r3b] = twoRanges();
    const res3 = await Promise.all([r3a, r3b].map((b) => acquire({ slots: 1, scan: 3, base: b, checkout: "/mine", checkoutLock: c3, fileTakeover: true })));
    for (const r of res3) track(r);
    expect(res3.filter((r) => "release" in r)).toHaveLength(1);
    expect(res3.find((r) => "refused" in r)).toMatchObject({ refused: "same-checkout", holders: [{ heldBy: process.pid, checkout: "/mine" }] });
    expect([JSON.parse(readFileSync(m3, "utf8")).pid, existsSync(`${m3}.reclaim`)]).toEqual([process.pid, false]);
    for (const r of res3) release(r);
    expect(existsSync(m3)).toBe(false);

    // long report name + processStart without boot id + processStart TZ/locale + reused PID + draft link
    expect(track(await acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/mine", reports: [join(scratch(), `${"r".repeat(215)}.json`)] }))).toMatchObject({ port: null });
    expect(processStart(process.pid, "linux", scratch())).toBeNull();
    if (process.platform === "linux" || process.platform === "darwin") {
      const said = [{ TZ: "UTC", LC_ALL: "C" }, { TZ: "Asia/Seoul", LC_ALL: "fr_FR.UTF-8" }].map((z) => {
        const ch = spawnSync(process.execPath, ["-e", `const { processStart } = await import(${JSON.stringify(checkScript)}); console.log(processStart(${process.pid}, "darwin"));`], { env: { ...process.env, ...z }, encoding: "utf8" });
        expect(ch.status, ch.stderr).toBe(0);
        return ch.stdout.trim();
      });
      expect(said[0]).not.toBe("null");
      expect(said[1]).toBe(said[0]!);

      const bDraft = freePortRange(3), cDraft = join(scratch(), "checkout.lock"), mDraft = `${cDraft}.check-lock`;
      writeFileSync(mDraft, JSON.stringify({ pid: process.pid, checkout: "/killed", start: "an-earlier-start" }));
      linkSync(mDraft, `${mDraft}.${process.pid}.draft`);
      expect(track(await acquire({ slots: 0, scan: 3, base: bDraft, checkout: "/mine", checkoutLock: cDraft }))).toMatchObject({ port: null });
      expect(JSON.parse(readFileSync(mDraft, "utf8"))).toMatchObject({ pid: process.pid, checkout: "/mine" });

      const bReuse = freePortRange(3), cReuse = join(scratch(), "checkout.lock"), mReuse = `${cReuse}.check-lock`;
      const started = processStart(process.pid); expect(started).not.toBeNull();
      writeFileSync(mReuse, JSON.stringify({ pid: process.pid, checkout: "/old", start: started }));
      expect(track(await acquire({ slots: 0, scan: 3, base: bReuse, checkout: "/mine", checkoutLock: cReuse }))).toMatchObject({ refused: "same-checkout", holders: [{ heldBy: process.pid, checkout: "/old" }] });
      writeFileSync(mReuse, JSON.stringify({ pid: process.pid, checkout: "/old", start: `${started}-earlier` }));
      expect(track(await acquire({ slots: 0, scan: 3, base: bReuse, checkout: "/mine", checkoutLock: cReuse }))).toMatchObject({ port: null });
      expect(JSON.parse(readFileSync(mReuse, "utf8"))).toMatchObject({ pid: process.pid, checkout: "/mine", start: started });
    }

    // canonical CHECK_DIR/CHECK_REPORT resources, dead reclaim/rollback, corrupt marker, symlinked report, unreadable marker
    for (const resource of ["CHECK_DIR", "CHECK_REPORT"]) {
      const b = freePortRange(4), dir = scratch(), alias = join(scratch(), "alias");
      symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
      const [p, ap] = resource === "CHECK_DIR" ? [dir, alias] : [join(dir, "report.json"), join(alias, "report.json")];
      const f = track(await acquire({ slots: 2, scan: 3, base: b, checkout: "/first", resources: [p] }));
      expect("release" in f).toBe(true);
      expect(track(await acquire({ slots: 2, scan: 3, base: b, checkout: "/second", resources: [ap] }))).toMatchObject({ refused: "resource" });
      release(f);
      expect("release" in track(await acquire({ slots: 2, scan: 3, base: b, checkout: "/second", resources: [ap] }))).toBe(true);
    }

    const rDir = scratch(), rMark = join(rDir, ".check-lock");
    writeFileSync(rMark, JSON.stringify({ pid: dead, checkout: "/dead" }));
    const rf = track(await acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/first", resources: [rDir] }));
    expect([("release" in rf), JSON.parse(readFileSync(rMark, "utf8")).pid]).toEqual([true, process.pid]);
    const freeRep = join(scratch(), "report.json");
    expect(track(await acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/second", resources: [freeRep, rDir] }))).toMatchObject({ refused: "resource" });
    expect([existsSync(`${freeRep}.check-lock`), existsSync(rMark)]).toEqual([false, true]);
    release(rf); expect(existsSync(rMark)).toBe(false);

    const corDir = scratch(), corMark = join(corDir, ".check-lock");
    writeFileSync(corMark, "{ truncated");
    const cor = track(await acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/mine", resources: [corDir] }));
    expect([("release" in cor), JSON.parse(readFileSync(corMark, "utf8")).pid]).toEqual([true, process.pid]);
    release(cor); expect(existsSync(corMark)).toBe(false);

    for (const targetIsDir of [false, true]) {
      const sDir = scratch(), target = join(sDir, targetIsDir ? "previous" : "previous.json"), link = join(sDir, "latest.json");
      if (targetIsDir) mkdirSync(target); else writeFileSync(target, "{}");
      symlinkSync(target, link);
      const sf = track(await acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/first", reports: [link] }));
      expect("release" in sf).toBe(true);
      if (targetIsDir) expect(existsSync(join(target, ".check-lock"))).toBe(false);
      rmSync(link); writeFileSync(link, '{"replaced": true}');
      expect(track(await acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/second", reports: [link] }))).toMatchObject({ refused: "resource" });
      release(sf);
    }

    const uDir = scratch(), uMark = join(uDir, ".check-lock");
    mkdirSync(join(uDir, "elsewhere")); symlinkSync(join(uDir, "elsewhere"), uMark);
    await expect(acquire({ slots: 0, scan: 3, base: freePortRange(3), checkout: "/mine", resources: [uDir] })).rejects.toThrow();
    expect(lstatSync(uMark).isSymbolicLink()).toBe(true);
  }, 30_000);

  it.skipIf(process.platform !== "linux")("refuses stale marker held by live takeover socket and takes over after SIGKILL", async () => {
    const base = freePortRange(3), cLock = join(scratch(), "checkout.lock"), marker = `${cLock}.check-lock`;
    writeFileSync(marker, JSON.stringify({ pid: deadPid(), checkout: "/dead" }));
    const holder = Bun.spawn([process.execPath, "-e", `const { takeoverLock } = await import(${JSON.stringify(checkScript)}); const lock = await takeoverLock(process.env.MARKER, JSON.stringify({ pid: process.pid, checkout: "/taking-over" })); console.log("release" in lock ? "HELD" : "NOT HELD"); setInterval(() => {}, 1000);`], {
      env: { ...process.env, MARKER: marker }, stdout: "pipe", stderr: "inherit",
    });
    try {
      expect((await readUntil(holder.stdout, "HELD", "the lock holder exited before it held the lock")).trim()).toBe("HELD");
      expect(track(await acquire({ slots: 1, scan: 3, base, checkout: "/mine", checkoutLock: cLock }))).toEqual({ refused: "same-checkout", holders: [{ port: base + 3, heldBy: holder.pid, checkout: "/taking-over" }] });
      holder.kill("SIGKILL"); await holder.exited;
      const taken = track(await acquire({ slots: 1, scan: 3, base, checkout: "/mine", checkoutLock: cLock }));
      expect("release" in taken).toBe(true);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ pid: process.pid, checkout: "/mine" });
    } finally { holder.kill("SIGKILL"); }
  });

  it.skipIf(process.platform !== "linux" || !Bun.which("perl"))("takes over a marker whose run is a zombie", async () => {
    const base = freePortRange(3), cLock = join(scratch(), "checkout.lock"), marker = `${cLock}.check-lock`;
    const parent = spawn("perl", ["-MPOSIX", "-e", '$| = 1; POSIX::sigprocmask(POSIX::SIG_BLOCK, POSIX::SigSet->new(POSIX::SIGCHLD)); $SIG{CHLD} = sub { print "ZOMBIE\\n" }; my $pid = fork() // die "fork: $!"; POSIX::_exit(0) unless $pid; print "PID $pid\\n"; POSIX::sigsuspend(POSIX::SigSet->new) while 1;'], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      let said = "";
      await within(new Promise<void>((resolve, reject) => {
        parent.stdout!.on("data", (c: Buffer) => { said += c.toString(); if (/^PID \d+$/m.test(said) && /^ZOMBIE$/m.test(said)) resolve(); });
        parent.once("exit", (code) => reject(new Error(`the parent exited (${code}) before its child was a zombie: ${said}`)));
      }), 5_000, "the parent did not hear its child exit", () => said);
      const pid = Number(/^PID (\d+)$/m.exec(said)![1]);
      expect(readFileSync(`/proc/${pid}/stat`, "utf8")).toMatch(/\) Z /);
      for (const claim of [{ pid, checkout: "/exited", start: processStart(pid) }, { pid, checkout: "/exited-old" }]) {
        writeFileSync(marker, JSON.stringify(claim));
        const r = track(await acquire({ slots: 0, scan: 3, base, checkout: "/mine", checkoutLock: cLock }));
        expect(r).toMatchObject({ port: null });
        release(r);
      }
    } finally { parent.kill("SIGKILL"); }
  });

  it.each(process.platform === "linux" ? [false, true] : [true])("admits exactly one cross-base contender reclaiming a stale marker (fileTakeover=%s)", async (fileTakeover) => {
    const cLock = join(scratch(), "checkout.lock"), marker = `${cLock}.check-lock`, dead = deadPid();
    const childCode = `import { readFileSync } from "node:fs"; import { acquire } from ${JSON.stringify(checkScript)}; console.log("READY"); await new Promise(r => process.stdin.once("data", r)); const result = await acquire({ slots: 1, scan: 3, base: Number(process.env.BASE), checkout: "/same", checkoutLock: process.env.CHECKOUT_LOCK, fileTakeover: process.env.FILE_TAKEOVER === "1" }); console.log("RESULT " + ("release" in result ? "held " + process.pid + " " + readFileSync(process.env.CHECKOUT_LOCK + ".check-lock", "utf8") : result.refused)); if ("release" in result) { await new Promise(r => { process.stdin.once("data", r); process.stdin.once("end", r); }); result.release(); }`;
    for (let round = 0; round < 10; round++) {
      writeFileSync(marker, JSON.stringify({ pid: dead, checkout: "/dead" }));
      const bases = twoRanges();
      const children = bases.map((b) => Bun.spawn([process.execPath, "-e", childCode], {
        env: { ...process.env, BASE: String(b), CHECKOUT_LOCK: cLock, FILE_TAKEOVER: fileTakeover ? "1" : "0" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      }));
      const output = children.map(() => ""), readers = children.map((c) => c.stdout.getReader());
      await Promise.all(readers.map(async (r, i) => { while (!output[i]?.includes("READY")) { const { value, done } = await r.read(); if (done) throw new Error(`contender ${i} exited before ready`); output[i] += new TextDecoder().decode(value); } }));
      for (const c of children) c.stdin.write("GO");
      const outcomes = await Promise.all(readers.map(async (r, i) => {
        while (!/RESULT .*\n/.test(output[i] ?? "")) { const { value, done } = await within(r.read(), 5_000, `contender ${i} gave no result in round ${round}`); if (done) break; output[i] += new TextDecoder().decode(value); }
        const res = /RESULT (.*)/.exec(output[i] ?? "")?.[1];
        return res?.startsWith("held ") ? "held" : res;
      }));
      for (const c of children) { c.stdin.write("RELEASE"); c.stdin.end(); }
      await Promise.all(children.map(async (c) => expect(await within(c.exited, 5_000, `contender timed out in round ${round}`), await new Response(c.stderr).text()).toBe(0)));
      expect({ outcomes: outcomes.sort(), bases }).toEqual({ outcomes: ["held", "same-checkout"], bases });
    }
  }, 30_000);

  it("manages FIFO ticket queue, ticket desk, deadlines, clock step-back, overflow, talkers, and paused turnover", async () => {
    // wait and acquire when freed
    const b1 = freePortRange(3), h1 = track(await lock(b1, 111, "/a"));
    let told: unknown = null;
    const w1 = track(await acquireWaiting({ slots: 1, scan: 3, base: b1, pid: 222, checkout: "/b" }, { waitMs: 10_000, pollMs: 20, onWait: (hs) => { told = hs; release(h1); } }));
    expect([told, w1]).toEqual([[{ port: b1, heldBy: 111, checkout: "/a" }], expect.objectContaining({ port: b1 })]);

    // deadline and immediate same-checkout refusal
    const b2 = freePortRange(3); track(await lock(b2, 111, "/a"));
    let waits = 0, clock = 0;
    expect(await acquireWaiting({ slots: 1, scan: 3, base: b2, pid: 222, checkout: "/b" }, { waitMs: 60, pollMs: 20, onWait: () => { waits++; }, now: () => clock, sleep: async (ms) => { clock += ms; } }))
      .toEqual({ refused: "busy", holders: [{ port: b2, heldBy: 111, checkout: "/a" }] });
    expect(await acquireWaiting({ slots: 2, scan: 3, base: b2, pid: 222, checkout: "/a" }, { waitMs: 10_000, pollMs: 20, onWait: () => { waits++; } }))
      .toEqual({ refused: "same-checkout", holders: [{ port: b2, heldBy: 111, checkout: "/a" }] });
    expect(waits).toBe(1);

    // FIFO #1881
    const b3 = freePortRange(3), h3 = track(await lock(b3, 111, "/a")), s3 = stepper();
    const w3 = acquireWaiting({ slots: 1, scan: 3, base: b3, pid: 222, checkout: "/b" }, { waitMs: 60_000, now: () => 1_000, sleep: s3.sleep });
    await s3.asleep(); release(h3);
    expect(await acquire({ slots: 1, scan: 3, base: b3, pid: 333, checkout: "/c" })).toEqual({ refused: "busy", holders: [{ port: ticketPorts(b3, 1, 3)[0]!, heldBy: 222, checkout: "/b", queuedAt: 1_000 }] });
    s3.wake();
    const a3 = track(await w3);
    expect(a3).toMatchObject({ port: b3 });
    expect(await acquire({ slots: 1, scan: 3, base: b3, pid: 333, checkout: "/c" })).toEqual({ refused: "busy", holders: [{ port: b3, heldBy: 222, checkout: "/b" }] });

    // arrival order regardless of retry order
    const b4 = freePortRange(3), h4 = track(await lock(b4, 111, "/a")), [sf, ss] = [stepper(), stepper()];
    const filler = track(await lock(ticketPorts(b4, 1, 3)[0]!, 999, "/filler"));
    const earlier = acquireWaiting({ slots: 1, scan: 3, base: b4, pid: 201, checkout: "/first" }, { waitMs: 60_000, now: () => 1_000, sleep: sf.sleep });
    await sf.asleep(); release(filler);
    const later = acquireWaiting({ slots: 1, scan: 3, base: b4, pid: 202, checkout: "/second" }, { waitMs: 60_000, now: () => 2_000, sleep: ss.sleep });
    await ss.asleep();
    expect(await acquire({ slots: 1, scan: 3, base: b4, pid: 203, checkout: "/probe" })).toMatchObject({ refused: "busy", holders: [{ port: ticketPorts(b4, 1, 3)[1], queuedAt: 1_000 }, { port: ticketPorts(b4, 1, 3)[0], queuedAt: 2_000 }] });
    expect(await acquire({ slots: 1, scan: 3, base: b4, pid: 202, checkout: "/second", retry: true, ticket: { at: 2_000, port: ticketPorts(b4, 1, 3)[0]! } })).toEqual({ refused: "busy", holders: [{ port: ticketPorts(b4, 1, 3)[1], heldBy: 201, checkout: "/first", queuedAt: 1_000 }] });
    release(h4); ss.wake(); await ss.asleep(); sf.wake();
    const one = track(await earlier); expect(one).toMatchObject({ port: b4 }); release(one);
    ss.wake(); expect(track(await later)).toMatchObject({ port: b4 });

    // admission port left to queue head + same-checkout while queued + queued same-checkout retry
    const b5 = freePortRange(3);
    const head = track(await takeTicket({ base: b5, slots: 1, scan: 3, at: 1_000, pid: 201, checkout: "/head" }))!;
    track(await lock(b5 + 3, 201, "/head"));
    const behind = track(await takeTicket({ base: b5, slots: 1, scan: 3, at: 2_000, pid: 202, checkout: "/behind" }))!;
    expect(await acquire({ slots: 1, scan: 3, base: b5, pid: 202, checkout: "/behind", ticket: behind.ticket })).toEqual({ refused: "busy", holders: [{ port: head.ticket.port, heldBy: 201, checkout: "/head", queuedAt: 1_000 }] });
    expect(await acquire({ slots: 1, scan: 3, base: b5, pid: 203, checkout: "/new" })).toEqual({ refused: "busy", holders: [{ port: b5 + 3, heldBy: 201, checkout: "/head" }] });
    expect(await acquire({ slots: 1, scan: 3, base: b5, pid: 204, checkout: "/overflow", retry: true })).toMatchObject({ refused: "busy", holders: [{ port: head.ticket.port, heldBy: 201 }, { port: behind.ticket.port, heldBy: 202 }] });

    const b6 = freePortRange(3), c6 = join(scratch(), "checkout.lock");
    track(await acquire({ slots: 2, scan: 3, base: b6, pid: process.pid, checkout: "/same", checkoutLock: c6 }));
    track(await takeTicket({ base: b6, slots: 2, scan: 3, at: 1_000, pid: 301, checkout: "/other" }));
    const mine6 = track(await takeTicket({ base: b6, slots: 2, scan: 3, at: 2_000, pid: process.pid, checkout: "/same" }))!;
    expect(await acquire({ slots: 2, scan: 3, base: b6, pid: process.pid, checkout: "/same", checkoutLock: c6 })).toMatchObject({ refused: "same-checkout" });
    expect(await acquire({ slots: 2, scan: 3, base: b6, pid: process.pid, checkout: "/same", checkoutLock: c6, retry: true, ticket: mine6.ticket })).toMatchObject({ refused: "same-checkout" });

    // ticket desk serialization + monotonic desk wait bound (#1939) + clock step-back + overflow without ticket
    const b7 = freePortRange(3), d7 = track(await lock(ticketDesk(b7, 1, 3), 501, "/other"));
    expect(await takeTicket({ base: b7, slots: 1, scan: 3, at: 900, pid: 502, checkout: "/mine", deskWaitMs: 0 })).toBeNull();
    const wt7 = takeTicket({ base: b7, slots: 1, scan: 3, at: 900, pid: 502, checkout: "/mine", deskWaitMs: 60_000 });
    release(d7); const got7 = track(await wt7); expect(got7).not.toBeNull(); release(got7);
    const t7a = track(await takeTicket({ base: b7, slots: 1, scan: 3, at: 1_000, pid: 501, checkout: "/other" }))!;
    const t7b = track(await takeTicket({ base: b7, slots: 1, scan: 3, at: 900, pid: 502, checkout: "/mine" }))!;
    expect(t7b.ticket.at).toBeGreaterThan(t7a.ticket.at);
    expect(await acquire({ slots: 1, scan: 3, base: b7, pid: 502, checkout: "/mine", retry: true, ticket: t7b.ticket })).toEqual({ refused: "busy", holders: [{ port: t7a.ticket.port, heldBy: 501, checkout: "/other", queuedAt: 1_000 }] });
    expect(track(await acquire({ slots: 1, scan: 3, base: b7, pid: 501, checkout: "/other", retry: true, ticket: t7a.ticket }))).toMatchObject({ port: b7 });

    const b8 = freePortRange(3); track(await lock(b8, 111, "/a")); track(await lock(ticketDesk(b8, 1, 3), 501, "/other"));
    let c8 = 1_000, mono = 0;
    const looks = spyOn(performance, "now").mockImplementation(() => (mono += DESK_WAIT_MS / 30));
    try {
      expect(await acquireWaiting({ slots: 1, scan: 3, base: b8, pid: 222, checkout: "/b" }, { waitMs: 1, now: () => c8, sleep: async (ms) => { c8 += ms + 1; } })).toMatchObject({ refused: "busy" });
      expect(looks).toHaveBeenCalled(); expect(mono).toBeLessThan(DESK_WAIT_MS / 2);
    } finally { looks.mockRestore(); }

    const b9 = freePortRange(3), h9 = track(await lock(b9, 111, "/a")), s9 = stepper();
    let c9 = 1_000;
    const late9 = acquireWaiting({ slots: 1, scan: 3, base: b9, pid: 222, checkout: "/b" }, { waitMs: 5_000, now: () => c9, sleep: s9.sleep });
    await s9.asleep(); c9 = 6_000; s9.wake();
    expect(await late9).toMatchObject({ refused: "busy" });
    release(h9);
    const n9 = track(await acquire({ slots: 1, scan: 3, base: b9, pid: 333, checkout: "/c" }));
    expect(n9).toMatchObject({ port: b9 });
    const tix = [];
    for (const _ of ticketPorts(b9, 1, 3)) tix.push(track(await takeTicket({ base: b9, slots: 1, scan: 3, at: 500, pid: 444, checkout: "/queued" })));
    expect(tix.every((t) => t !== null)).toBe(true);
    expect(await takeTicket({ base: b9, slots: 1, scan: 3, at: 600, pid: 555, checkout: "/none" })).toBeNull();
    const ov = stepper();
    const crowded = acquireWaiting({ slots: 1, scan: 3, base: b9, pid: 555, checkout: "/none" }, { waitMs: 60_000, now: () => 700, sleep: ov.sleep });
    await ov.asleep(); release(n9); for (const t of tix) release(t); ov.wake();
    expect(track(await crowded)).toMatchObject({ port: b9 });

    // talkers on ticket ports
    const bT = freePortRange(3);
    const talkers = ["ticket\n", "hello\n"].map((first, i) => {
      const s = createServer((sock) => { sock.on("error", () => undefined); sock.write(first); const t = setInterval(() => sock.write("1"), 20); sock.on("close", () => clearInterval(t)); });
      s.listen(ticketPorts(bT, 1, 3)[i]!, "127.0.0.1"); return s;
    });
    try {
      await Promise.all(talkers.map((s) => new Promise((r) => s.once("listening", r))));
      expect(track(await acquire({ slots: 1, scan: 3, base: bT, pid: 222, checkout: "/b" }))).toMatchObject({ port: bT });
    } finally { for (const s of talkers) s.close(); }

    // paused contender sees turnover
    const bTurn = freePortRange(4);
    let resume = () => {}, observed = () => {};
    const paused = new Promise<void>((r) => { observed = r; });
    const oldSrv = createServer((sock) => { resume = () => sock.end("111\n/other"); oldSrv.close(); observed(); });
    await new Promise<void>((r) => oldSrv.listen(bTurn, "127.0.0.1", r));
    const contender = acquire({ slots: 2, scan: 3, base: bTurn, pid: 222, checkout: "/mine" });
    try {
      await paused;
      expect("release" in track(await lock(bTurn, 333, "/mine"))).toBe(true);
      resume();
      expect(track(await contender)).toMatchObject({ refused: "same-checkout", holders: [{ port: bTurn, heldBy: 333, checkout: "/mine" }] });
    } finally { resume(); oldSrv.close(); }
  }, 30_000);
});

describe.skipIf(process.platform !== "linux")("slots in a directory (CHECK_SLOTS_DIR)", () => {
  const slotFiles = () => {
    const dir = scratch(), base = freePortRange(3);
    for (let p = base; p <= ticketPorts(base, 3, 3).at(-1)!; p++) writeFileSync(join(dir, String(p)), "");
    return { dir, base };
  };
  const volume = (dir: string, room: number) => (fd: number, text: string): void => {
    const used = readdirSync(dir).reduce((s, n) => s + statSync(join(dir, n)).size, 0);
    if (used + Buffer.byteLength(text) > room) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    writeSync(fd, text, 0);
  };

  it("holds lock files with CLOEXEC, manages slots/queue/sanitization/missing files, and reclaims ENOSPC space", async () => {
    const { dir, base } = slotFiles();
    const first = track(await lock(base, 111, "/a-checkout-with-a-long-name", dir));
    expect("release" in first).toBe(true);
    expect(await lock(base, 222, "/b", dir)).toEqual({ heldBy: 111, checkout: "/a-checkout-with-a-long-name" });
    expect("release" in track(await lock(base, 333))).toBe(true);

    const open = readdirSync("/proc/self/fd").filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === realpathSync(join(dir, String(base))); } catch { return false; } });
    expect(open).toHaveLength(1);
    expect(Number.parseInt(/^flags:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${open[0]}`, "utf8"))![1]!, 8) & 0o2000000).toBe(0o2000000);

    release(first); release(first);
    const next = track(await lock(base, 22, "/b", dir));
    expect(await lock(base, 333, "/c", dir)).toEqual({ heldBy: 22, checkout: "/b" });
    release(next);
    expect(readFileSync(join(dir, String(base)), "utf8")).toBe("22\n/b");
    const again = track(await acquire({ slots: 2, scan: 3, base, pid: 444, checkout: "/b", dir }));
    expect(again).toMatchObject({ port: base }); release(again);

    // full slots, free first, same-checkout, admission file
    const s1 = track(await lock(base, 111, "/a", dir)), s2 = track(await lock(base + 1, 333, "/c", dir));
    expect(await acquire({ slots: 2, scan: 3, base, pid: 222, checkout: "/b", dir })).toEqual({ refused: "busy", holders: [{ port: base, heldBy: 111, checkout: "/a" }, { port: base + 1, heldBy: 333, checkout: "/c" }] });
    release(s1);
    const mine = track(await acquire({ slots: 2, scan: 3, base, pid: 222, checkout: "/b", dir }));
    expect(mine).toMatchObject({ port: base });
    expect(await acquire({ slots: 2, scan: 3, base, pid: 444, checkout: "/d", dir })).toEqual({ refused: "busy", holders: [{ port: base, heldBy: 222, checkout: "/b" }, { port: base + 1, heldBy: 333, checkout: "/c" }] });
    release(s2);
    expect(await acquire({ slots: 2, scan: 3, base, pid: 555, checkout: "/b", dir })).toEqual({ refused: "same-checkout", holders: [{ port: base, heldBy: 222, checkout: "/b" }] });
    release(mine);
    const adm = track(await lock(base + 3, 201, "/head", dir));
    expect(await acquire({ slots: 2, scan: 3, base, pid: 222, checkout: "/b", dir })).toEqual({ refused: "busy", holders: [{ port: base + 3, heldBy: 201, checkout: "/head" }] });
    release(adm);

    // ticket files, desk, wait queue, forged control chars
    const earlier = track(await takeTicket({ base, slots: 1, scan: 3, at: 1_000, pid: 401, checkout: "/earlier", dir }))!;
    const later = track(await takeTicket({ base, slots: 1, scan: 3, at: 900, pid: 402, checkout: "/later", dir }))!;
    expect([earlier.ticket, later.ticket]).toEqual([{ at: 1_000, port: ticketPorts(base, 1, 3)[0]! }, { at: 1_001, port: ticketPorts(base, 1, 3)[1]! }]);
    expect(await acquire({ slots: 1, scan: 3, base, pid: 403, checkout: "/new", dir })).toEqual({ refused: "busy", holders: [{ port: earlier.ticket.port, heldBy: 401, checkout: "/earlier", queuedAt: 1_000 }, { port: later.ticket.port, heldBy: 402, checkout: "/later", queuedAt: 1_001 }] });
    const a2 = track(await lock(base + 3, 201, "/head", dir));
    expect(await acquire({ slots: 1, scan: 3, base, pid: 402, checkout: "/later", retry: true, ticket: later.ticket, dir })).toEqual({ refused: "busy", holders: [{ port: earlier.ticket.port, heldBy: 401, checkout: "/earlier", queuedAt: 1_000 }] });
    release(a2);
    const dsk = track(await lock(ticketDesk(base, 1, 3), 501, "/other", dir));
    expect(await takeTicket({ base, slots: 1, scan: 3, at: 2_000, pid: 502, checkout: "/mine", deskWaitMs: 0, dir })).toBeNull();
    release(dsk);
    const hd = track(await acquire({ slots: 1, scan: 3, base, pid: 401, checkout: "/earlier", retry: true, ticket: earlier.ticket, dir }));
    expect(hd).toMatchObject({ port: base }); earlier.release();
    expect(await acquire({ slots: 1, scan: 3, base, pid: 403, checkout: "/new", dir })).toEqual({ refused: "busy", holders: [{ port: later.ticket.port, heldBy: 402, checkout: "/later", queuedAt: 1_001 }] });
    release(hd); later.release();

    const [tp0, tp1] = ticketPorts(base, 1, 3);
    const forged = track(holdFile(dir, tp0!, "ticket\n1000\n1\nfirst\n::add-mask::VISIBLE\nx\u001b[2K"))!;
    const late = track(holdFile(dir, tp1!, "ticket\n99999999999999999999\n2\n/late"))!;
    const rf = await acquire({ slots: 1, scan: 3, base, pid: 222, checkout: "/b", dir });
    expect(describeHolders((rf as { holders: Parameters<typeof describeHolders>[0] }).holders)).toBe(`port ${tp0}: pid 1 in first\\x0a::add-mask::VISIBLE\\x0ax\\x1b[2K, waiting since 1970-01-01T00:00:01.000Z; port ${tp1}: pid 2 in /late, waiting since a time it cannot say`);
    release(forged); release(late);

    const hW = track(await lock(base, 111, "/a", dir));
    let told: unknown = null, seen: unknown = null, rounds = 0;
    const waited = track(await acquireWaiting({ slots: 1, scan: 3, base, pid: 222, checkout: "/b", dir }, {
      waitMs: 60_000, now: () => 1_000, onWait: (h) => { told = h; },
      sleep: async () => { if (++rounds > 1) throw new Error("still waits"); seen = await acquire({ slots: 1, scan: 3, base, pid: 333, checkout: "/c", dir }); release(hW); },
    }));
    expect([told, seen, waited]).toEqual([[{ port: base, heldBy: 111, checkout: "/a" }], { refused: "busy", holders: [{ port: tp0!, heldBy: 222, checkout: "/b", queuedAt: 1_000 }] }, expect.objectContaining({ port: base })]);
    release(waited);

    // missing files -> ENOENT without taking port
    const empty = scratch(), bE = freePortRange(3);
    await expect(acquire({ slots: 1, scan: 3, base: bE, pid: 222, checkout: "/b", dir: empty })).rejects.toThrow("ENOENT");
    await expect(takeTicket({ base: bE, slots: 1, scan: 3, at: 1_000, pid: 222, checkout: "/b", dir: empty })).rejects.toThrow("ENOENT");
    expect("release" in track(await lock(bE, 333))).toBe(true);
    expect(await acquire({ slots: 0, scan: 3, base: bE, pid: 222, checkout: "/b", dir: empty })).toEqual({ release: expect.any(Function), port: null });

    // ENOSPC reclamation, live file kept, write error releases lock
    const { dir: dSp, base: bSp } = slotFiles();
    const full = join(dSp, String(ticketPorts(bSp, 3, 3).at(-1)!));
    writeFileSync(full, "x".repeat(5_000)); writeFileSync(join(dSp, String(bSp + 1)), "999\n/gone"); writeFileSync(join(dSp, "note"), "kept");
    const hSp = track(holdFile(dSp, bSp, "111\n/a", volume(dSp, 4_096)))!;
    expect([statSync(full).size, readFileSync(join(dSp, String(bSp + 1)), "utf8"), readFileSync(join(dSp, "note"), "utf8")]).toEqual([0, "", "kept"]);
    expect(await lock(bSp, 222, "/b", dSp)).toEqual({ heldBy: 111, checkout: "/a" });
    expect("release" in track(await lock(bSp + 1, 333, "/c", dSp))).toBe(true);
    release(hSp);

    const { dir: dNo, base: bNo } = slotFiles(), bigName = "x".repeat(3_000);
    const filler = track(await lock(bNo + 1, 999, bigName, dNo));
    writeFileSync(join(dNo, String(bNo + 2)), "888\n/gone");
    expect(() => holdFile(dNo, bNo, "111\n/a", volume(dNo, 2_048))).toThrow(`no room in ${dNo} for the lock file ${bNo}, also after emptying every file no run holds`);
    expect([readFileSync(join(dNo, String(bNo + 2)), "utf8"), await lock(bNo + 1, 222, "/b", dNo)]).toEqual(["", { heldBy: 999, checkout: bigName }]);
    release(filler); expect(statSync(join(dNo, String(bNo + 1))).size).toBe(3_004);
    const nx = track(holdFile(dNo, bNo, "222\n/b", volume(dNo, 2_048)))!;
    expect(statSync(join(dNo, String(bNo + 1))).size).toBe(0); release(nx);

    const { dir: dErr, base: bErr } = slotFiles();
    writeFileSync(join(dErr, String(bErr + 1)), "999\n/gone");
    const failing = (...codes: string[]) => { let w = 0; return { write: () => { const c = codes[w++]!; throw Object.assign(new Error(`${c}: write`), { code: c }); }, writes: () => w }; };
    const f1 = failing("EIO"); expect(() => holdFile(dErr, bErr, "111\n/a", f1.write)).toThrow(/^EIO: write$/);
    expect([f1.writes(), readFileSync(join(dErr, String(bErr + 1)), "utf8")]).toEqual([1, "999\n/gone"]);
    const f2 = failing("ENOSPC", "EIO"); expect(() => holdFile(dErr, bErr, "111\n/a", f2.write)).toThrow(/^EIO: write$/);
    expect([f2.writes(), "release" in track(await lock(bErr, 222, "/b", dErr))]).toEqual([2, true]);
  });

  it("frees killed holder's file even with surviving child, and handles flock shared/exclusive contenders", async () => {
    const { dir, base } = slotFiles();
    const holder = Bun.spawn([process.execPath, "-e", `const { lock } = await import(${JSON.stringify(checkScript)}); await lock(${base}, 111, "/a", ${JSON.stringify(dir)}); const child = Bun.spawn(["sleep", "120"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); console.log("HELD " + child.pid + " "); setInterval(() => {}, 1000);`], { stdout: "pipe" });
    let child = 0;
    try {
      const said = await readUntil(holder.stdout, /HELD \d+ /, "holder ended early");
      child = Number(/HELD (\d+) /.exec(said)![1]);
      expect(await lock(base, 222, "/b", dir)).toEqual({ heldBy: 111, checkout: "/a" });
      holder.kill("SIGKILL"); await holder.exited;
      expect(() => process.kill(child, 0)).not.toThrow();
      expect("release" in track(await lock(base, 222, "/b", dir))).toBe(true);
    } finally { holder.kill("SIGKILL"); if (child > 0) try { process.kill(child, "SIGKILL"); } catch {} }

    if (!Bun.which("flock")) return;
    const withFlock = async (mode: "--shared" | "--exclusive", file: string, marker: string, body: () => Promise<void>) => {
      const proc = Bun.spawn(["flock", mode, "--no-fork", file, "sh", "-c", `echo ${marker}; exec sleep 120`], { stdout: "pipe" });
      try { await readUntil(proc.stdout, marker, "flock ended early"); await body(); }
      finally { proc.kill("SIGKILL"); await proc.exited; }
    };
    const { dir: d2, base: b2 } = slotFiles(), f2 = join(d2, String(b2));
    await withFlock("--shared", f2, "LOOKING", async () => {
      expect(await lock(b2, 222, "/b", d2)).toEqual({ heldBy: Number.NaN });
      expect(readFileSync(f2, "utf8")).toBe("");
    });
    expect("release" in track(await lock(b2, 222, "/b", d2))).toBe(true);

    const { dir: d3, base: b3 } = slotFiles(), tp = ticketPorts(b3, 1, 3)[0]!;
    await withFlock("--exclusive", join(d3, String(tp)), "TAKEN", async () => {
      const ref = await acquire({ slots: 1, scan: 3, base: b3, pid: 222, checkout: "/b", dir: d3 });
      expect(ref).toEqual({ refused: "busy", holders: [{ port: tp, heldBy: Number.NaN, queuedAt: Number.NEGATIVE_INFINITY }] });
      expect(describeHolders((ref as { holders: Parameters<typeof describeHolders>[0] }).holders)).toBe(`port ${tp}: a run taking its place in line`);
    });
    expect(track(await acquire({ slots: 1, scan: 3, base: b3, pid: 222, checkout: "/b", dir: d3 }))).toMatchObject({ port: b3 });

    const { dir: d4, base: b4 } = slotFiles(), f4 = join(d4, String(b4 + 1));
    writeFileSync(f4, "x".repeat(5_000));
    await withFlock("--shared", f4, "LOOKING", async () => {
      const h = track(holdFile(d4, b4, "111\n/a", volume(d4, 4_096)))!;
      expect(statSync(f4).size).toBe(0);
      release(h);
    });
  });
});

describe("endGroup and teardown", () => {
  it.skipIf(process.platform === "win32")("waits for a leaderless group until its descendant exits", async () => {
    const descendant = 'let caught = 0; process.on("SIGTERM", () => process.stdout.write(caught++ === 0 ? `READY ${process.pid}\\n` : "TERM\\n")); process.on("SIGUSR1", () => process.exit(0)); setInterval(() => {}, 1 << 30); process.kill(process.pid, "SIGTERM");';
    const leader = `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "inherit" }).unref();`;
    const parent = spawn(process.execPath, ["-e", leader], { detached: true, stdio: ["pipe", "pipe", "inherit"] });
    const group = parent.pid!;
    const leaderExited = new Promise<void>((r) => parent.once("exit", () => r()));
    const outputEnded = new Promise<void>((r) => { parent.stdout!.once("end", () => r()); parent.stdout!.once("close", () => r()); });
    let said = "";
    parent.stdout!.on("data", (c: Buffer) => { said += c.toString(); });
    const saw = listen(parent.stdout!), STEP_MS = 12_000;
    try {
      await within(saw("READY"), STEP_MS, "the descendant did not start");
      await within(leaderExited, STEP_MS, "the leader did not exit");
      const pid = Number(/READY (\d+)/.exec(said)?.[1]);
      let released = false, reapDeadline = Number.POSITIVE_INFINITY;
      const outcome = await endGroup(group, "SIGTERM", {
        now: () => 0,
        wait: async () => {
          if (!released) {
            await within(saw("TERM"), STEP_MS, "SIGTERM did not reach the descendant:", () => processState(pid));
            released = true; process.kill(pid, "SIGUSR1");
            await within(outputEnded, STEP_MS, "the released descendant did not exit:", () => processState(pid));
            reapDeadline = Date.now() + STEP_MS;
          } else if (Date.now() > reapDeadline) throw new Error(`the exited descendant was not reaped within ${STEP_MS} ms: ${processState(pid)}`);
          await new Promise((resolve) => setImmediate(resolve));
        },
      });
      expect([released, outcome]).toEqual([true, { pgid: group, result: "gone", signals: ["SIGTERM"], cause: null }]);
      expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally { parent.stdin!.destroy(); try { process.kill(-group, "SIGKILL"); } catch {} }
  }, 70_000);

  it("handles SIGKILL escalation, EPERM, stopSessions, socket probes, and teardown retention", async () => {
    let clock = 0; const calls: [number, NodeJS.Signals | 0][] = [];
    const surv = await endGroup(4242, "SIGTERM", { kill: (pid, sig) => { expect(pid).toBe(-4242); calls.push([clock, sig]); }, now: () => clock, wait: async (ms) => { clock += ms; } });
    expect(surv).toEqual({ pgid: 4242, result: "surviving", signals: ["SIGTERM", "SIGKILL"], cause: "still running after SIGKILL" });
    const sent = calls.filter(([, s]) => s !== 0);
    expect([sent.map(([, s]) => s), calls.at(1)]).toEqual([["SIGTERM", "SIGKILL"], [0, 0]]);
    const killAt = sent[1]![0];
    expect(killAt).toBeGreaterThanOrEqual(5_000); expect(killAt).toBeLessThan(6_000);
    expect(clock - killAt).toBeGreaterThanOrEqual(2_000); expect(clock - killAt).toBeLessThan(3_000);
    expect(describeGroup(surv)).toContain("4242");

    let c2 = 0;
    const seams = (kill: (s: NodeJS.Signals | 0) => void) => ({ kill: (_p: number, s: NodeJS.Signals | 0) => kill(s), now: () => c2, wait: async (ms: number) => { c2 += ms; } });
    const unprov = await endGroup(7, "SIGINT", seams((s) => { if (s === 0) throw errno("EPERM"); }));
    expect([unprov.result, unprov.signals, unprov.cause?.includes("EPERM")]).toEqual(["surviving", ["SIGINT", "SIGKILL"], true]);
    const sEperm: (NodeJS.Signals | 0)[] = [];
    const ref = await endGroup(7, "SIGTERM", seams((s) => { sEperm.push(s); throw errno("EPERM"); }));
    expect([ref.result, ref.signals, ref.cause?.includes("EPERM"), sEperm]).toEqual(["error", ["SIGTERM"], true, ["SIGTERM"]]);
    expect(await endGroup(7, "SIGTERM", seams(() => { throw errno("ESRCH"); }))).toEqual({ pgid: 7, result: "gone", signals: ["SIGTERM"], cause: null });
    let probes = 0;
    expect(await endGroup(7, "SIGTERM", seams((s) => { if (s === 0 && ++probes > 1) throw errno(probes > 2 ? "ESRCH" : "EPERM"); }))).toEqual({ pgid: 7, result: "gone", signals: ["SIGTERM"], cause: null });

    // stopSessions
    const sessions = join(scratch(), "sessions");
    for (const s of ["a", "b", "c", "stopped"]) mkdirSync(join(sessions, s), { recursive: true });
    for (const s of ["a", "b", "c"]) writeFileSync(join(sessions, s, "herdr.sock"), "");
    const asked: string[] = [];
    const resMap: Record<string, { error?: Error; status: number | null; signal: NodeJS.Signals | null; stderr?: string }> = {
      a: { error: errno("ENOENT"), status: null, signal: null },
      b: { status: 1, signal: null, stderr: "server is not running\n" },
      c: { status: 0, signal: null },
    };
    await expect(stopSessions(sessions, (s) => { asked.push(s); return resMap[s]!; }, async () => {})).rejects.toThrow(/a \(ENOENT.*b \(herdr server stop exited with code 1: server is not running\)/);
    expect(asked.sort()).toEqual(["a", "b", "c"]);
    await expect(stopSessions(sessions, () => ({ status: null, signal: "SIGTERM" }), async () => {})).rejects.toThrow("terminated by SIGTERM");
    await stopSessions(join(sessions, "none"), () => { throw new Error("nothing to stop"); });

    const stSess = join(scratch(), "sessions"), sock = join(stSess, "stale", "herdr.sock");
    writeFiles(join(stSess, "stale"), { "herdr.sock": "" });
    const failStop = () => ({ status: 1, signal: null, stderr: "Connection refused" });
    for (const code of ["ECONNREFUSED", "ENOENT"]) await stopSessions(stSess, failStop, async (p) => { expect(p).toBe(sock); throw errno(code); });
    await expect(stopSessions(stSess, failStop, async () => {})).rejects.toThrow("stale");
    await expect(stopSessions(stSess, failStop, async () => { throw errno("EACCES"); })).rejects.toThrow("EACCES");

    if (process.platform !== "win32") {
      const ownSess = join(scratch(), "sessions"), ownSock = join(ownSess, "owned", "herdr.sock");
      mkdirSync(join(ownSess, "owned"), { recursive: true });
      const srv = createServer((c) => c.end());
      try {
        await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(ownSock, res); });
        await expect(stopSessions(ownSess, () => ({ status: 1, signal: null }))).rejects.toThrow("owned");
      } finally { await new Promise<void>((res, rej) => srv.close((e) => (e ? rej(e) : res()))); }
      writeFileSync(ownSock, "");
      await stopSessions(ownSess, () => ({ status: 1, signal: null }));
      await stopSessions(ownSess, () => { rmSync(ownSock); return { status: 1, signal: null }; });
    }

    const iso = isolate({}); made.push(iso.dir);
    const ev = join(iso.env["OVIS_STATE_DIR"]!, "evidence.txt"); writeFileSync(ev, "left behind");
    const order: string[] = [];
    const failed = await teardown([() => { order.push("first"); throw new Error("stop exploded"); }, async () => { order.push("second"); }], iso);
    expect([order, failed, isAbsolute(failed.retained!), readFileSync(ev, "utf8")]).toEqual([["first", "second"], { failures: ["stop exploded"], retained: iso.dir }, true, "left behind"]);
    expect(await teardown([() => undefined], iso, ["step process group 1 did not end"])).toEqual({ failures: [], retained: iso.dir });
    expect(await teardown([], { dir: iso.dir, remove: () => { throw new Error("EBUSY (fixture)"); } })).toEqual({ failures: [`could not remove ${iso.dir}: EBUSY (fixture)`], retained: iso.dir });
    expect(existsSync(ev)).toBe(true);
    expect(await teardown([() => undefined], iso)).toEqual({ failures: [], retained: null });
    expect(existsSync(iso.dir)).toBe(false);
  });
});

describe("check CLI teardown", () => {
  const sessionsCommand = 'for s in fx-1 fx-2; do mkdir -p "$XDG_CONFIG_HOME/herdr/sessions/$s" && : > "$XDG_CONFIG_HOME/herdr/sessions/$s/herdr.sock"; done; echo kept > "$OVIS_STATE_DIR/evidence.txt"';
  type Report = { status: string; exitCode: number; endedAt?: string | null; errors: string[]; verification: { status: string }; evidence: { retained: string[] }; steps: { name: string; status: string; reason?: string }[] };
  const fixture = (stopFails: boolean) => {
    const root = scratch(), script = join(root, "check.ts"), cwd = join(root, "repo");
    writeFileSync(script, `import { main } from ${JSON.stringify(checkScript)};\nawait main({ probeSession: async () => {} });\n`);
    const herdr = writeStub(root, "herdr", 'case "$1" in --version) echo "herdr 0.9.3"; exit 0;; esac\necho "$2" >> "$STUB_LOG"\nif [ -n "$STUB_STOP_FAIL" ]; then echo "cannot stop $2" >&2; exit 1; fi\nrm -f "$XDG_CONFIG_HOME/herdr/sessions/$2/herdr.sock"\n');
    mkdirSync(cwd);
    initGitRepo(cwd, { ".gitignore": "node_modules/\n.check/\n" }, "fixture");
    const env: Record<string, string | undefined> = {
      ...process.env, CHECK_REPORT: ".check/report.json", CHECK_LOCK_PORT: String(freePortRange(MAX_RUNS_LIMIT)),
      CHECK_MAX_RUNS: "8", CHECK_WAIT_SECONDS: "90", OVIS_HERDR_BIN: herdr, STUB_LOG: join(root, "stops.log"), STUB_STOP_FAIL: stopFails ? "1" : "",
    };
    for (const n of ["CHECK_DIR", "GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH", "HERDR_TEST_LIVE", ...Object.keys(HOST_LIMITS), ...SLOTS_DIR_ENV]) delete env[n];
    return {
      cwd, env, script,
      stops: () => (existsSync(join(root, "stops.log")) ? readFileSync(join(root, "stops.log"), "utf8").split("\n").filter(Boolean).sort() : []),
      report: (p = join(cwd, ".check/report.json")) => JSON.parse(readFileSync(p, "utf8")) as Report,
      isolated: (stdout: string) => /config and state in (\S+)/.exec(stdout)?.[1] ?? "",
      runCheck: (cmd: string, extra: Record<string, string | undefined> = {}, customScript = script) =>
        spawnSync(process.execPath, [customScript, "run", "sh", "-c", cmd], { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 200_000 }),
    };
  };

  function spawnInterruptible(scriptPath: string, runArgs: string[], cwd: string, env: Record<string, string | undefined>) {
    const child = spawn(process.execPath, [scriptPath, "run", ...runArgs], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<number | null>((r) => child.once("exit", r));
    let stdout = "", stderr = "";
    child.stdout!.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr!.on("data", (c: Buffer) => { stderr += c.toString(); });
    return { child, exited, saw: listen(child.stdout!), stdout: () => stdout, stderr: () => stderr };
  }

  it.skipIf(process.platform === "win32")("handles implicit/named CHECK_DIR, failed teardown, leaked background processes, surviving/overlapping groups, and CHECK_SLOTS_DIR", () => {
    const f1 = fixture(false);
    const imp = f1.runCheck(sessionsCommand), dir1 = f1.isolated(imp.stdout);
    expect([imp.status, isAbsolute(dir1), existsSync(dir1), f1.stops(), existsSync(join(f1.cwd, ".check/report.json.check-lock"))]).toEqual([0, true, false, ["fx-1", "fx-2"], false]);
    expect(f1.report()).toMatchObject({ status: "success", exitCode: 0, errors: [], verification: { status: "verified" }, evidence: { retained: [] } });

    const named = join(f1.cwd, ".check/named"), kept = f1.runCheck(sessionsCommand, { CHECK_DIR: named, CHECK_REPORT: undefined });
    expect([kept.status, f1.isolated(kept.stdout), readFileSync(join(named, "web-state/evidence.txt"), "utf8"), existsSync(join(named, ".check-lock"))]).toEqual([0, named, "kept\n", false]);
    expect(f1.report(join(named, "report.json"))).toMatchObject({ status: "success", exitCode: 0, evidence: { retained: [] } });

    if (process.platform === "linux") {
      const sDir = scratch();
      for (let p = 41737; p <= ticketPorts(41737, MAX_RUNS_LIMIT, MAX_RUNS_LIMIT).at(-1)!; p++) writeFileSync(join(sDir, String(p)), "");
      const probe = `"${process.execPath}" -e 'const { lock } = await import(process.env.CHECK_SCRIPT); console.log("SLOT " + JSON.stringify(await lock(41737, 1, "/probe", process.env.CHECK_SLOTS_DIR)));'`;
      const heldRes = f1.runCheck(probe, { CHECK_LOCK_PORT: undefined, CHECK_SLOTS_DIR: sDir, CHECK_SCRIPT: checkScript, RUNNER_NAME: "runner-7" });
      expect([heldRes.status, heldRes.stdout.includes(`"checkout":${JSON.stringify(`runner-7:${realpathSync(f1.cwd)}`)}`), /SLOT \{"heldBy":\d+,/.test(heldRes.stdout)]).toEqual([0, true, true]);
      const empty = scratch(), stopped = f1.runCheck("echo RAN", { CHECK_LOCK_PORT: undefined, CHECK_SLOTS_DIR: empty });
      expect([stopped.status, stopped.stderr.includes("could not acquire the check lock"), stopped.stdout.includes("RAN")]).toEqual([1, true, false]);
      const own = f1.runCheck("echo RAN", { CHECK_SLOTS_DIR: empty });
      expect([own.status, own.stdout.includes("RAN")]).toEqual([0, true]);
    }

    const fFail = fixture(true), rFail = fFail.runCheck(sessionsCommand), dFail = fFail.isolated(rFail.stdout); made.push(dFail);
    const repFail = fFail.report();
    expect([rFail.status, isAbsolute(dFail), rFail.stderr.includes(dFail), fFail.stops(), readFileSync(join(dFail, "web-state/evidence.txt"), "utf8"), existsSync(join(dFail, "config/herdr/sessions/fx-2/herdr.sock"))]).toEqual([1, true, true, ["fx-1", "fx-2"], "kept\n", true]);
    expect(repFail).toMatchObject({ status: "failure", exitCode: 1, verification: { status: "unknown" }, evidence: { retained: [dFail] } });
    expect(repFail.steps.find((s) => s.name === "run")?.status).toBe("success");
    expect(repFail.errors.some((e) => e.startsWith("teardown: could not stop herdr session fx-1") && e.includes("fx-2"))).toBe(true);

    // leaked background process ended cleanly
    const fBg = fixture(false), pidFile = join(fBg.cwd, "../left.pid");
    const rBg = fBg.runCheck(`${sessionsCommand}; tail -f /dev/null </dev/null >/dev/null 2>&1 & echo $! > "$LEFT_PID"`, { LEFT_PID: pidFile });
    const leftPid = Number(readFileSync(pidFile, "utf8"));
    try {
      expect([rBg.status, rBg.stderr.includes("ended processes left running in step process group"), existsSync(fBg.isolated(rBg.stdout))]).toEqual([0, true, false]);
      expect(() => process.kill(leftPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(fBg.report()).toMatchObject({ status: "success", exitCode: 0, errors: [], evidence: { retained: [] } });
      expect(fBg.report().steps.find((s) => s.name === "run")).toMatchObject({ status: "success", reason: "ended processes the command left running" });
    } finally { try { process.kill(leftPid, "SIGKILL"); } catch {} }

    // surviving step group + overlapping interrupt
    const fSurv = fixture(false), survScript = join(fSurv.cwd, "../survive-groups.ts");
    writeFileSync(survScript, `import { main } from ${JSON.stringify(checkScript)};\nlet clock = 0;\nawait main({ kill() {}, now: () => clock, wait: async (ms) => { clock += ms; } });\n`);
    const rSurv = fSurv.runCheck(sessionsCommand, {}, survScript), dSurv = fSurv.isolated(rSurv.stdout); made.push(dSurv);
    expect([rSurv.status, isAbsolute(dSurv), rSurv.stderr.includes(dSurv), readFileSync(join(dSurv, "web-state/evidence.txt"), "utf8")]).toEqual([1, true, true, "kept\n"]);
    expect(fSurv.report()).toMatchObject({ status: "failure", exitCode: 1, evidence: { retained: [dSurv] } });
    expect(fSurv.report().errors.some((e) => /step process group \d+ did not end: still running after SIGKILL/.test(e))).toBe(true);
    expect(fSurv.report().steps.find((s) => s.name === "run")?.status).toBe("success");

    const fOver = fixture(false), overScript = join(fOver.cwd, "../overlapping-stop.ts");
    writeFileSync(overScript, `import { main } from ${JSON.stringify(checkScript)};\nlet clock = 0, interrupted = false;\nawait main({ kill() {}, now: () => clock, async wait(ms) { clock += ms; if (!interrupted) { interrupted = true; await new Promise<void>((r) => { process.once("SIGINT", r); process.kill(process.pid, "SIGINT"); }); } } });\n`);
    const rOver = fOver.runCheck(sessionsCommand, {}, overScript), dOver = fOver.isolated(rOver.stdout); made.push(dOver);
    expect(rOver.status).toBe(130);
    expect(fOver.report()).toMatchObject({ status: "interrupted", evidence: { retained: [dOver] } });
    expect(fOver.report().errors).toHaveLength(1);
    expect(fOver.report().errors[0]).toMatch(/step process group \d+ did not end: still running after SIGKILL/);
  }, 420_000);

  it.skipIf(process.platform === "win32")("preserves interruption codes, unkillable step groups, and bounded interrupted drain", async () => {
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      const f = fixture(true);
      const p = spawnInterruptible(f.script, ["sh", "-c", `${sessionsCommand}; echo "RE""ADY"; read line`], f.cwd, f.env);
      try {
        await within(p.saw("READY"), 150_000, "the command did not start");
        p.child.kill(signal);
        expect(await within(p.exited, 30_000, "the interrupted run did not finish")).toBe(code);
      } finally { p.child.kill("SIGKILL"); }
      const dir = f.isolated(p.stdout()); made.push(dir);
      const rep = f.report();
      expect(rep).toMatchObject({ status: "interrupted", exitCode: code, verification: { status: "unknown" }, evidence: { retained: [dir] } });
      expect([rep.steps.find((s) => s.name === "run")?.status, rep.errors.some((e) => e.startsWith("teardown: could not stop herdr session")), f.stops(), readFileSync(join(dir, "web-state/evidence.txt"), "utf8")])
        .toEqual(["interrupted", true, ["fx-1", "fx-2"], "kept\n"]);
    }

    // unkillable group (EPERM)
    const fDeny = fixture(false), deny = join(fDeny.cwd, "../deny-groups.ts");
    writeFileSync(deny, `import { main } from ${JSON.stringify(checkScript)};\nawait main({ kill() { throw Object.assign(new Error("EPERM (fixture)"), { code: "EPERM" }); } });\n`);
    const pDeny = spawnInterruptible(deny, [process.execPath, "-e", 'Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { return new Response(); } }); console.log("GRO" + "UP " + process.pid);'], fDeny.cwd, fDeny.env);
    let group = 0;
    try {
      await within(pDeny.saw("GROUP "), 150_000, "the command did not start");
      group = Number(/GROUP (\d+)/.exec(pDeny.stdout())?.[1]);
      pDeny.child.kill("SIGINT");
      expect(await within(pDeny.exited, 30_000, "the interrupted run did not finish")).toBe(130);
      expect(() => process.kill(-group, 0)).not.toThrow();
      const dir = fDeny.isolated(pDeny.stdout()); made.push(dir);
      const rep = fDeny.report();
      expect(rep).toMatchObject({ status: "interrupted", exitCode: 130, verification: { status: "unknown" }, evidence: { retained: [dir] } });
      expect([rep.endedAt !== null, rep.errors.some((e) => e.startsWith(`teardown: step process group ${group} did not end`) && e.includes("EPERM")), existsSync(join(dir, "web-state"))]).toEqual([true, true, true]);
    } finally { pDeny.child.kill("SIGKILL"); await pDeny.exited; if (group) expect((await endGroup(group, "SIGKILL")).result).toBe("gone"); }

    // escaped stdout holder hits drain timeout
    const fDrain = fixture(false), drainScript = join(fDrain.cwd, "../drain-timeout.ts"), pidFile = join(fDrain.cwd, "../escaped.pid");
    writeFileSync(drainScript, `import { main } from ${JSON.stringify(checkScript)};\nawait main({ scheduleDrainTimeout(expire, ms) { if (ms !== 9000) throw new Error("unexpected drain budget"); queueMicrotask(expire); return () => {}; } });\n`);
    const holder = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { return new Response(); } }); console.log("ESCA" + "PED " + process.pid);`;
    const leader = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); process.stdin.resume();`;
    const pDrain = spawnInterruptible(drainScript, [process.execPath, "-e", leader], fDrain.cwd, fDrain.env);
    try {
      await within(pDrain.saw("ESCAPED "), 150_000, "the escaped holder did not start");
      pDrain.child.kill("SIGINT");
      expect(await within(pDrain.exited, 15_000, "the interrupted drain did not finish")).toBe(130);
      const dir = fDrain.isolated(pDrain.stdout()); made.push(dir);
      const failure = "could not end the interrupted steps: interrupted step output did not finish draining";
      expect(fDrain.report()).toMatchObject({ status: "interrupted", exitCode: 130, evidence: { retained: [dir] }, errors: [`teardown: ${failure}`] });
      expect([pDrain.stderr().includes(failure), existsSync(dir)]).toEqual([true, true]);
      expect(() => process.kill(-Number(readFileSync(pidFile, "utf8")), 0)).not.toThrow();
    } finally {
      pDrain.child.kill("SIGKILL"); await pDrain.exited;
      const escaped = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      if (escaped > 0) expect((await endGroup(escaped, "SIGKILL")).result).toBe("gone");
    }
  }, 420_000);
});

describe("check CLI", () => {
  const noOp = 'node -e "process.exit(0)" --';
  const fixtureBuild = 'node -e "const fs=require(\'node:fs\');fs.mkdirSync(\'dist\',{recursive:true});fs.writeFileSync(\'dist/index.html\',\'fixture\')"';

  function fastFixture(scripts: Record<string, string> = {}, extraFiles: Record<string, string> = {}, checkDir: string | undefined = ".check") {
    const cwd = realpathSync(scratch());
    const repo = initGitRepo(cwd, {
      ".gitignore": "node_modules/\n.check/\ndist/\nran\n",
      "package.json": JSON.stringify({ name: "check-cli-fixture", scripts: { "generate:types": noOp, "generate:themes": noOp, typecheck: noOp, build: fixtureBuild, "test:unit": noOp, ...scripts } }),
      ...extraFiles,
    }, "fixture");
    writeStub(join(cwd, "node_modules/.cache/actionlint-1.7.12"), "actionlint", "exit 0\n");
    const env: Record<string, string | undefined> = { ...process.env, ...(checkDir ? { CHECK_DIR: checkDir } : {}) };
    for (const n of [...(checkDir ? [] : ["CHECK_DIR"]), "CHECK_REPORT", "GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH"]) delete env[n];
    return {
      cwd, repo,
      setScripts: (s: Record<string, string>) => writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "check-cli-fixture", scripts: { "generate:types": noOp, "generate:themes": noOp, typecheck: noOp, build: fixtureBuild, "test:unit": noOp, ...s } })),
      runFast: () => spawnSync(process.execPath, [checkScript, "fast"], { cwd, env, encoding: "utf8", timeout: 30_000 }),
      report: () => JSON.parse(readFileSync(join(cwd, ".check/report.json"), "utf8")),
    };
  }

  it.skipIf(process.platform !== "linux" || process.arch !== "x64")("fails closed on lost source identity, missing build, mid-run source change, held checkout lock, and parallel typecheck failure", () => {
    const f1 = fastFixture();
    f1.repo.git("init", "-q", "nested");
    writeFileSync(join(f1.cwd, "nested/source.txt"), "nested repository fixture");
    expect(f1.runFast().status).toBe(1);
    const r0 = f1.report();
    expect([r0.source.unchanged, r0.source.start.fingerprint, r0.source.start.reason.includes("nested/"), r0.verification.status, r0.errors.some((e: string) => e.includes("source identity unavailable at start") && e.includes("nested/"))])
      .toEqual([null, null, true, "unknown", true]);

    rmSync(join(f1.cwd, "nested"), { recursive: true });
    f1.setScripts({ "test:unit": "git init -q nested && node -e \"require('node:fs').writeFileSync('nested/source.txt','fixture')\"" });
    expect(f1.runFast().status).toBe(1);
    const r1 = f1.report();
    expect([r1.status, r1.exitCode, r1.source.unchanged, r1.source.end.fingerprint, r1.source.end.reason.includes("nested/"), r1.verification.status, r1.revision.testedSha === r1.revision.head, r1.revision.headSha === r1.revision.testedSha])
      .toEqual(["failure", 1, false, null, true, "invalidated", true, true]);
    expect(r1.errors.some((e: string) => e.includes("source identity unavailable at end") && e.includes("nested/"))).toBe(true);

    rmSync(join(f1.cwd, "nested"), { recursive: true }); rmSync(join(f1.cwd, "dist"), { recursive: true });
    f1.setScripts({ build: noOp, "test:unit": noOp });
    expect(f1.runFast().status).toBe(1);
    const r2 = f1.report();
    expect([r2.source.unchanged, r2.browserArtifact.buildThisRun, r2.verification.status, r2.errors.includes("built dist identity unavailable; cannot verify the built artifact")]).toEqual([true, true, "unknown", true]);

    // held checkout lock refuses before any step
    const f2 = fastFixture({ "generate:types": 'node -e "require(\'node:fs\').writeFileSync(\'ran\',\'\')" --' }, {}, undefined);
    const holder = JSON.stringify({ pid: process.pid, checkout: "/the-other-run" });
    writeFiles(join(f2.cwd, "node_modules/.cache/check"), { "checkout.lock.check-lock": holder });
    const res2 = f2.runFast();
    expect([res2.status, res2.stderr.includes(String(process.pid)), res2.stderr.includes("/the-other-run"), existsSync(join(f2.cwd, "ran")), readdirSync(join(f2.cwd, "node_modules/.cache/check")), readFileSync(join(f2.cwd, "node_modules/.cache/check/checkout.lock.check-lock"), "utf8")])
      .toEqual([1, true, true, false, ["checkout.lock.check-lock"], holder]);

    // mid-run source edit explains failure on console
    const f3 = fastFixture({ "test:unit": 'node -e "require(\'node:fs\').writeFileSync(\'tracked.txt\',\'after\')"' }, { "tracked.txt": "before" });
    const res3 = f3.runFast(), rep3 = f3.report(), said3 = res3.stderr.split("\n");
    expect([res3.status, rep3.steps.every((s: { status: string }) => s.status === "success"), rep3.errors]).toEqual([1, true, ["source changed during the check; verification was invalidated"]]);
    expect(said3).toContain("check: source changed during the check; verification was invalidated");
    expect(said3).toContain(`check: report ${join(f3.cwd, ".check/report.json")}`);

    // typecheck runs concurrently with build + unit tests
    const f4 = fastFixture({
      typecheck: 'node -e "require(\'node:fs\').readFileSync(\'node_modules/handshake\');process.exit(2)"',
      "test:unit": 'node -e "require(\'node:fs\').writeFileSync(\'node_modules/handshake\',\'unit tests started\')"',
    });
    expect(spawnSync("mkfifo", [join(f4.cwd, "node_modules/handshake")]).status).toBe(0);
    const res4 = f4.runFast(), rep4 = f4.report();
    const step = (n: string) => rep4.steps.find((s: { name: string }) => s.name === n);
    expect([res4.status, rep4.errors]).toEqual([2, ["typecheck exited with code 2"]]);
    expect(step("typecheck")).toMatchObject({ status: "failure", exitCode: 2 });
    expect([step("build").status, step("unit tests").status]).toEqual(["success", "success"]);
  }, 180_000);
});
