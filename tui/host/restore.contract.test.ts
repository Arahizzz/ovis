import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { readProcessBirth } from "../../server/process-owner.ts";
import { fresh } from "../testing/entry-pty.ts";
import { runOnPty, runSupervised, stopAllPtyRuns, type SupervisedRun } from "../testing/pty.ts";

const FIXTURE = join(import.meta.dir, "..", "testing", "host-fixture.ts");
const LAUNCHER = join(import.meta.dir, "..", "testing", "launcher-fixture.ts");
const TEST_MS = 30_000;
const [ESC, ST] = ["\x1b", "\x1b\\"];
const ENTER = `${ESC}[?1049h${ESC}[?25l${ESC}[?1004h${ESC}[?2004h${ESC}[?1002h${ESC}[?1003h${ESC}[?1006h${ESC}[>1u`;
const LEAVE = `${ESC}[<u${ESC}[?1006l${ESC}[?1003l${ESC}[?1002l${ESC}[?2004l${ESC}[?1004l${ESC}[?25h${ESC}[?1049l`;
const AGAIN = `${ESC}[?1004h${ESC}[?2004h${ESC}[?1002h${ESC}[?1003h${ESC}[?1006h${ESC}[=1;1u`;
const PROBE = `${ESC}[?u${ESC}[?2026$p${ESC}]10;?${ST}${ESC}]11;?${ST}${ESC}]12;?${ST}${ESC}[16t${ESC}[c`;
const ANSWER = `${ESC}[?1u${ESC}[?2026;2$y${ESC}]10;rgb:1111/2222/3333${ST}${ESC}]11;rgb:ffff/ffff/ffff${ST}${ESC}]12;rgb:0000/0000/0000${ST}${ESC}[6;18;9t${ESC}[?62;22c`;
const BASE_ENV: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: process.env["HOME"] ?? "/", TMPDIR: process.env["TMPDIR"] ?? "", TERM: "xterm-256color" };

afterAll(() => stopAllPtyRuns(), TEST_MS);

const count = (s: string, needle: string) => s.split(needle).length - 1;
const hex = (data: string) => Buffer.from(data, "latin1").toString("hex");
const inputsOf = (out: string) => [...out.matchAll(/INPUT (\d+) ([0-9a-f]*)\r/g)].map((m) => ({ length: Number(m[1]), hex: m[2]! }));
const inputHex = (out: string) => inputsOf(out).map((l) => l.hex).join("");
const start = (mode: "exit" | "linger" | "process-exit" | "throw" | "wait" | "leave-fails" | "fail-wait", env: Record<string, string> = {}) =>
  runSupervised({ entry: [process.execPath, FIXTURE, mode], env: { ...BASE_ENV, ...env }, cols: 80, rows: 24 });
async function ready(mode: Parameters<typeof start>[0], env: Record<string, string> = {}) {
  const run = start(mode, env);
  await run.until(PROBE); run.type(ANSWER); await run.until("READY\r");
  return run;
}
function probeLine(output: string): { ms: number; result: Record<string, unknown> } {
  const m = output.match(/PROBE (\d+) (\{[^\r]*\})\r/);
  if (!m) throw new Error(`no PROBE line in ${JSON.stringify(output)}`);
  return { ms: Number(m[1]), result: JSON.parse(m[2]!) as Record<string, unknown> };
}
async function expectRestored(run: SupervisedRun, code: number | number[]) {
  const end = await run.ended;
  const output = run.output();
  const codes = Array.isArray(code) ? code : [code];
  expect({
    code: codes.includes(end.code) ? codes[0] : end.code, before: [end.before.canonical, end.before.echo], after: [end.after?.canonical, end.after?.echo],
    prefix: output.startsWith(ENTER + PROBE), enter: count(output, ENTER), leave: count(output, LEAVE), ends: output.endsWith(LEAVE),
  }).toEqual({ code: codes[0], before: [true, true], after: [true, true], prefix: true, enter: 1, leave: 1, ends: true });
  return end;
}
const quitOk = async (run: SupervisedRun) => { run.type("q"); return expectRestored(run, 0); };

describe("restore", () => {
  it("restores on normal exit, process.exit, thrown error, and non-terminal stdin/stdout", async () => {
    const normal = await ready("exit");
    const during = await normal.stty();
    expect([during.canonical, during.echo, during.signals]).toEqual([false, false, false]);
    await quitOk(normal);

    await quitOk(await ready("process-exit"));

    const thrown = await ready("throw");
    thrown.type("q");
    expect((await expectRestored(thrown, 1)).stderr).toContain("fixture: thrown on purpose");

    const child = Bun.spawn([process.execPath, FIXTURE, "exit"], { env: BASE_ENV, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.end();
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, out, err }).toEqual({ code: 3, out: "", err: "host-fixture: not a terminal\n" });
  }, TEST_MS);

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("restores after %s", async (signal) => {
    const run = await ready("wait");
    run.signal(signal);
    await expectRestored(run, 128 + constants.signals[signal]);
  }, TEST_MS);

  it("restores after PTY hangup, back-to-back signals, signal during probe, signal at start, linger, and write failures", async () => {
    const hup = await ready("wait");
    await hup.stop();
    const endHup = await hup.ended;
    expect([endHup.code, count(hup.output(), LEAVE) <= 1]).toEqual([129, true]);
    if (endHup.after) expect([endHup.after.canonical, endHup.after.echo]).toEqual([true, true]);

    const two = await ready("wait");
    two.signal("SIGTERM"); two.signal("SIGINT");
    await expectRestored(two, [143, 130]);

    const mid = start("wait");
    await mid.until(PROBE); mid.signal("SIGTERM");
    await expectRestored(mid, 143);
    expect(mid.output()).not.toContain("PROBE ");

    const early = start("wait");
    await early.started; early.signal("SIGTERM");
    const endEarly = await early.ended;
    const out = early.output();
    expect([endEarly.code, endEarly.after?.canonical, endEarly.after?.echo, count(out, LEAVE), !out.includes(ENTER) || out.endsWith(LEAVE)])
      .toEqual([143, true, true, count(out, ENTER), true]);

    const linger = await ready("linger");
    linger.type("q"); await linger.until(LEAVE);
    const afterLinger = await linger.stty();
    linger.signal("SIGTERM");
    expect([afterLinger.canonical, afterLinger.echo, afterLinger.signals, linger.output().endsWith(LEAVE), (await linger.ended).code]).toEqual([true, true, true, true, 143]);

    const leaveFail = await ready("leave-fails");
    leaveFail.type("q"); await leaveFail.until("LEFT EBADF\r");
    const afterFail = await leaveFail.stty();
    leaveFail.signal("SIGTERM");
    const endFail = await leaveFail.ended;
    expect([endFail.code, afterFail.text, count(leaveFail.output(), ENTER), count(leaveFail.output(), LEAVE)]).toEqual([143, endFail.before.text, 1, 0]);

    const failWait = await ready("fail-wait");
    failWait.type("q"); await failWait.until("INPUT 1 71\r"); failWait.signal("SIGTERM");
    const endWait = await failWait.ended;
    expect([endWait.code, endWait.after?.text, count(failWait.output(), LEAVE)]).toEqual([143, endWait.before.text, 0]);
  }, TEST_MS);
});

describe("the start probe, colour depth, and modes on a pseudo-terminal", () => {
  it("handles timeout, full probe reply, late split replies, and keys typed mid-probe", async () => {
    const silent = start("exit");
    await silent.until("READY\r");
    const pSilent = probeLine(silent.output());
    expect([pSilent.ms >= 490 && pSilent.ms < 2000, pSilent.result]).toEqual([true, expect.objectContaining({ answered: false, background: null, theme: null })]);
    silent.type(ESC); silent.type(`]11;rgb:ffff/ffff/ffff${ST}`); silent.type(ANSWER); silent.type("x");
    await silent.until("INPUT 1 78\r"); await quitOk(silent);
    expect(inputHex(silent.output())).toBe(hex("xq"));

    const full = await ready("exit");
    const pFull = probeLine(full.output());
    expect([pFull.ms < 490, pFull.result]).toEqual([true, {
      answered: true, kittyFlags: 1, syncOutput: true, foreground: [17, 34, 51], background: [255, 255, 255], cursorColor: [0, 0, 0],
      cellPixels: { width: 9, height: 18 }, deviceAttributes: [62, 22], theme: "light",
    }]);
    await quitOk(full);
    expect([...full.output().matchAll(/INPUT ([^\r]*)\r/g)].map((m) => m[1]!)).toEqual(["1 71"]);

    const mid = start("exit");
    await mid.until(PROBE);
    const cut = ANSWER.indexOf(`${ESC}]11;`);
    mid.type(`${ANSWER.slice(0, cut)}k${ANSWER.slice(cut)}`);
    await mid.until("READY\r");
    expect(probeLine(mid.output()).result).toMatchObject({ answered: true, background: [255, 255, 255] });
    await quitOk(mid);
    expect(inputHex(mid.output())).toBe(hex("kq"));
  }, TEST_MS);

  it.each([
    ["garbage", `garbage${ESC}[?zz${ESC}]11;`, `${ESC}]11;`],
    ["a partial reply", `${ESC}]11;rgb:ff`, `${ESC}]11;rgb:ff`],
  ] as const)("%s during the probe ends at limit and forwards non-replies as input", async (_what, answer, held) => {
    const run = start("exit");
    await run.until(PROBE); run.type(answer); await run.until("READY\r");
    expect(probeLine(run.output()).result).toMatchObject({ answered: false });
    await run.until(`INPUT ${held.length} ${hex(held)}\r`);
    run.type("x"); await run.until("INPUT 1 78\r"); await quitOk(run);
    expect(inputHex(run.output())).toBe(hex(`${answer}xq`));
  }, TEST_MS);

  it.skipIf(process.platform === "darwin")("1 MiB of text during the probe: ends at limit and preserves every byte", async () => {
    const run = start("exit", { HOST_FIXTURE_HASH_INPUT: "1" });
    const paste = "A".repeat(1024 * 1024);
    await run.until(PROBE); run.type(paste); await run.until("READY\r");
    const { ms, result } = probeLine(run.output());
    expect([ms >= 490 && ms < 2000, result]).toEqual([true, expect.objectContaining({ answered: false })]);
    await quitOk(run);
    expect([inputsOf(run.output()).reduce((s, l) => s + l.length, 0), run.output().includes(`SHA256 ${new Bun.CryptoHasher("sha256").update(paste).update("q").digest("hex")}\r`)])
      .toEqual([paste.length + 1, true]);
  }, TEST_MS);

  it("reports COLORTERM depth and re-emits modes on resize and focus-in", async () => {
    for (const [colorterm, depth] of [["truecolor", "truecolor"], ["24bit", "truecolor"], [null, "256"]] as const) {
      const run = await ready("exit", colorterm ? { COLORTERM: colorterm } : {});
      expect(run.output()).toContain(`DEPTH ${depth}\r`);
      await quitOk(run);
    }
    const run = await ready("exit");
    run.resize(100, 30); await run.until("RESIZE 100x30\r");
    expect(run.output().slice(run.output().indexOf("READY\r"))).toContain(`${AGAIN}RESIZE 100x30\r`);
    run.type(`${ESC}[I`); await run.until("INPUT 3 1b5b49\r");
    expect(count(run.output(), AGAIN)).toBe(2);
    await quitOk(run);
  }, TEST_MS);
});

describe("the launcher and the screen together", () => {
  const scratch = () => {
    const root = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "launcher-"));
    for (const sub of ["home", "run", "config"]) mkdirSync(join(root, sub));
    return {
      ...BASE_ENV, HOME: join(root, "home"), TMPDIR: root, PORT: "1", XDG_RUNTIME_DIR: join(root, "run"),
      HC_SOCKET: join(root, "run", "none.sock"), HERDR_PLUGIN_CONFIG_DIR: join(root, "config"),
    };
  };

  it("restores or preserves modes on SIGKILL across normal, missing, and relative TMPDIRs", async () => {
    const want = [128 + constants.signals.SIGKILL, true, true];
    const runKill = async (entry: string[], env: Record<string, string>, waitReady: boolean) => {
      const run = runSupervised({ entry, env, cols: 80, rows: 24 });
      if (waitReady) { await run.until(PROBE); run.type(ANSWER); await run.until("READY\r"); run.type("q"); }
      const end = await run.ended;
      expect([end.code, end.after?.canonical, end.after?.echo]).toEqual(want);
      return run.output();
    };
    const watchOut = await runKill([process.execPath, LAUNCHER, "watch-kill"], scratch(), true);
    expect([watchOut.includes(`${ESC}[?2031h`), watchOut.endsWith(`${ESC}[?2031l${LEAVE}`)]).toEqual([true, true]);
    expect((await runKill([process.execPath, LAUNCHER, "kill-first"], scratch(), false)).includes(ESC)).toBe(false);
    const envMissing = scratch();
    expect((await runKill(["env", `TMPDIR=${join(envMissing.TMPDIR, "no-such-folder")}`, process.execPath, LAUNCHER, "kill-first"], envMissing, false)).includes(ESC)).toBe(false);
    const envRel = scratch();
    mkdirSync(join(envRel.TMPDIR, "relative"));
    expect((await runKill(["sh", "-c", 'cd "$TMPDIR" && TMPDIR=relative exec "$@"', "launcher", process.execPath, LAUNCHER, "watch-kill"], envRel, true)).endsWith(`${ESC}[?2031l${LEAVE}`)).toBe(true);
  }, TEST_MS);

  it.skipIf(process.platform === "win32").each(["waiter", "launcher"])("survives 25 Ctrl+Z / fg cycles in an interactive shell (%s waits)", async (via) => {
    const env = { ...scratch(), PS1: "$ ", SHELL: "/bin/bash", OVIS_TEST_BUN: process.execPath, OVIS_TEST_LAUNCHER: LAUNCHER };
    const run = runOnPty({ command: ["bash", "--norc", "--noprofile", "-i"], env, cols: 80, rows: 24 });
    const [jobMark, screenMark] = [/OVIS_TEST_JOB (\d+)\r/, /OVIS_TEST_SCREEN (\d+)\r/];
    const pid = (mark: RegExp) => Number(run.output().match(mark)?.[1]);
    const birth = (id: number) => { const r = readProcessBirth(id); return r.state === "identified" ? r.birth.value : null; };
    const own = new Map<number, string>();
    const keep = (mark: RegExp) => {
      const id = pid(mark);
      if (!Number.isSafeInteger(id) || id <= 1) throw new Error("the job did not report its PID");
      const started = birth(id);
      if (started === null) throw new Error(`cannot identify the test's job process ${id}`);
      own.set(id, started);
      return id;
    };
    const ps = async (id: number) => {
      if (process.platform === "linux") {
        try { const [state, , group] = readFileSync(`/proc/${id}/stat`, "utf8").split(") ").at(-1)!.split(" "); return [group, state]; }
        catch (e) { if (e instanceof Error && "code" in e && e.code === "ENOENT") return []; throw e; }
      }
      const child = Bun.spawn(["ps", "-o", "pgid=", "-o", "state=", "-p", String(id)], { env: BASE_ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? out.trim().split(/\s+/) : [];
    };

    try {
      await run.until("$ ");
      run.type(`"$OVIS_TEST_BUN" "$OVIS_TEST_LAUNCHER" job ${via === "waiter" ? "waiter" : ""}\r`);
      await run.until(jobMark); const group = keep(jobMark);
      await run.until(PROBE); run.type(ANSWER);
      await run.until(screenMark); const screen = keep(screenMark);
      await run.until("READY\r");
      for (let round = 0; round < 25; round++) {
        let from = run.output().length;
        run.type("\x1a");
        await fresh(run, from, "Stopped"); await fresh(run, from, "$ "); await fresh(run, from, LEAVE);
        const deadline = performance.now() + 2_000;
        for (;;) {
          const [pgid, state] = await ps(screen);
          if (pgid === String(group) && state?.startsWith("T")) break;
          if (pgid === undefined) throw new Error("the screen exited before fg");
          if (performance.now() >= deadline) throw new Error("the screen did not stop before fg");
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        from = run.output().length; run.type("fg\r"); await fresh(run, from, ENTER);
        from = run.output().length; run.type("x"); await fresh(run, from, "INPUT 1 78\r");
      }
    } finally {
      const group = pid(jobMark);
      try {
        const sig = (id: number, name: NodeJS.Signals) => {
          const started = own.get(id);
          if (started === undefined || birth(id) !== started) return;
          try { process.kill(id, name); } catch (e) { if (!(e instanceof Error) || !("code" in e) || e.code !== "ESRCH") throw e; }
        };
        const screen = pid(screenMark);
        if (own.has(screen)) sig(screen, "SIGKILL");
        sig(group, "SIGCONT");
        if (!own.has(screen)) sig(group, "SIGTERM");
        const deadline = performance.now() + 2_000;
        while ([...own].some(([id, started]) => birth(id) === started)) {
          if (performance.now() >= deadline) throw new Error("the fixture's launcher or screen was not reaped");
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } finally { await run.stop(); }
      for (const [id, started] of own) expect(birth(id)).not.toBe(started);
    }
  }, TEST_MS);

  it.skipIf(process.platform === "win32").each([["waiter", "leave"], ["launcher", "leave"], ["waiter", "stop"], ["launcher", "stop"]] as const)(
    "takes keys again when `fg` comes before the screen could stop (%s waits; `fg` at %s)", async (via, at) => {
      const base = scratch();
      const gate = join(base.TMPDIR, "gate");
      expect(await Bun.spawn(["mkfifo", gate]).exited).toBe(0);
      const run = runOnPty({ command: ["bash", "--norc", "--noprofile", "-i"], env: { ...base, PS1: "$ ", SHELL: "/bin/bash", HOST_FIXTURE_GATE: gate, HOST_FIXTURE_GATE_AT: at }, cols: 80, rows: 24 });
      await run.until("$ ");
      run.type(`${process.execPath} ${LAUNCHER} job ${via === "waiter" ? "waiter" : ""}\r`);
      await run.until(PROBE); run.type(ANSWER); await run.until("READY\r");
      let from = run.output().length;
      run.type("\x1a");
      await fresh(run, from, "Stopped"); await fresh(run, from, "$ ");
      if (at === "leave") await fresh(run, from, LEAVE);
      from = run.output().length;
      run.type("fg\r");
      await fresh(run, from, `${LAUNCHER} job`);
      expect(await Bun.spawn(["sh", "-c", 'printf go > "$1"', "sh", gate]).exited).toBe(0);
      await fresh(run, from, ENTER);
      run.type("x"); await fresh(run, from, "INPUT 1 78\r");
      await run.stop();
    }, TEST_MS);
});
