import { afterAll, describe, expect, it } from "bun:test";
import type { Socket } from "bun";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { coreFolder, IsolatedCore, type StopReport, stoppedCleanly } from "../scripts/test-hc.ts";
import { HcConnection } from "../server/herdr-core/connection.ts";
import { OVIS_LAYOUT_DOC } from "../server/herdr-core/layout-doc.ts";
import { SPACE_LABEL, TAB_LABEL, WORKSPACE_NAME_LABEL } from "../server/herdr-core/snapshot.ts";
import { connectCoreSocket } from "../server/herdr-core/socket-transport.ts";
import { SCREEN_FOLDER, SCREEN_SERVER } from "./start.ts";
import { gridText, runSupervised, stopAllPtyRuns, type SupervisedRun } from "./testing/pty.ts";

const bin = process.env["OVIS_TEST_HC_BIN"];
const ENTRY = join(import.meta.dir, "main.ts");
const [WAIT_MS, TEST_MS] = [30_000, 300_000];
const [DETACH, DA1, DISPLAY_WATCH] = ["\x02q", "\x1b[c", "\x1b[?2031h"];
const LEAVE = "\x1b[<u\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?2004l\x1b[?1004l\x1b[?25h\x1b[?1049l";
const ANSWERS: [string, string][] = [[DA1, "\x1b[?62;22c"], ["\x1b[?2026$p", "\x1b[?2026;2$y"]];

interface Outbound { socket: Socket<Line> | null; queue: Uint8Array[] }
interface Line { toCore: Outbound; toScreen: Outbound; held: boolean; tail: string }

function flush(out: Outbound): void {
  while (out.socket && out.queue.length > 0) {
    const chunk = out.queue[0]!;
    const n = out.socket.write(chunk);
    if (n < chunk.length) { out.queue[0] = chunk.subarray(Math.max(0, n)); return; }
    out.queue.shift();
  }
}
const send = (out: Outbound, bytes: Uint8Array) => { out.queue.push(bytes.slice()); flush(out); };

function attachHolder(core: string, path: string) {
  const { promise: asked, resolve: told } = Promise.withResolvers<void>();
  const sockets = new Set<Socket<Line>>();
  const server = Bun.listen<Line>({
    unix: path,
    socket: {
      open(screen) {
        const line: Line = { toCore: { socket: null, queue: [] }, toScreen: { socket: screen, queue: [] }, held: false, tail: "" };
        screen.data = line; sockets.add(screen);
        void Bun.connect<Line>({
          unix: core, data: line,
          socket: {
            open(up) { sockets.add(up); line.toCore.socket = up; flush(line.toCore); },
            data(_up, bytes) { if (!line.held) send(line.toScreen, bytes); },
            drain() { flush(line.toCore); }, close() { screen.end(); },
          },
        }).catch(() => screen.end());
      },
      data(screen, bytes) {
        const line = screen.data;
        const text = line.tail + Buffer.from(bytes).toString("latin1");
        line.tail = text.slice(-32);
        if (!line.held && text.includes("\"terminal.attach\"")) { line.held = true; told(); }
        send(line.toCore, bytes);
      },
      drain(screen) { flush(screen.data.toScreen); },
      close(screen) { screen.data.toCore.socket?.end(); },
    },
  });
  return { path, asked, close: () => { for (const s of sockets) s.end(); server.stop(true); rmSync(path, { force: true }); } };
}

describe.skipIf(!bin || process.platform === "win32")("the screen's entry against a real hc", () => {
  const cores: IsolatedCore[] = [];
  const lines: HcConnection[] = [];
  let teardown: Promise<StopReport[]> | null = null;
  const stopAll = () => (teardown ??= (async () => {
    await stopAllPtyRuns();
    for (const l of lines) l.close();
    const reports: StopReport[] = [];
    for (const c of cores) reports.push(await c.stop());
    return reports;
  })());
  const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const onSignal = (s: NodeJS.Signals) => { void stopAll().finally(() => process.exit(128 + constants.signals[s])); };
  for (const s of SIGNALS) process.once(s, onSignal);
  afterAll(async () => {
    const reports = await stopAll();
    for (const s of SIGNALS) process.off(s, onSignal);
    expect(reports.map(stoppedCleanly)).toEqual(cores.map(() => true));
  }, TEST_MS);

  async function core() {
    const folder = coreFolder();
    const started = new IsolatedCore(bin!, folder);
    cores.push(started);
    await started.start();
    const tr = await connectCoreSocket(started.socket);
    const hc = new HcConnection(() => tr);
    lines.push(hc);
    return { core: started, hc, root: folder.root };
  }

  function screen(isolated: IsolatedCore, root: string, options: { socket?: string; answerDa1?: boolean; folder?: string; server?: string } = {}): SupervisedRun {
    const env = {
      ...isolated.env, TERM: "xterm-256color", COLORTERM: "truecolor", OVIS_TUI_STATE_DIR: join(root, "tui-state"), TMPDIR: root,
      ...(options.socket ? { HC_SOCKET: options.socket } : {}),
      ...(options.folder ? { [SCREEN_FOLDER]: options.folder } : {}),
      ...(options.server ? { [SCREEN_SERVER]: options.server } : {}),
    };
    const answers = options.answerDa1 === false ? ANSWERS.filter(([q]) => q !== DA1) : ANSWERS;
    let tail = "";
    const run: SupervisedRun = runSupervised({
      entry: [process.execPath, ENTRY], env, cols: 100, rows: 30, deadlineMs: WAIT_MS * 4,
      onData: (text) => {
        const win = tail + text;
        const asked: [number, string][] = [];
        for (const [q, a] of answers) for (let at = win.indexOf(q); at !== -1; at = win.indexOf(q, at + 1)) if (at + q.length > tail.length) asked.push([at, a]);
        for (const [, a] of asked.sort((x, y) => x[0] - y[0])) run.type(a);
        tail = win.slice(-16);
      },
    });
    return run;
  }

  const labels = { [SPACE_LABEL]: "w-live", [TAB_LABEL]: "t-live" };
  const spawnMark = (hc: HcConnection, cwd: string, mark: string, extra: Record<string, string> = {}, cmd = `echo ${mark}; exec sh`) =>
    hc.call("terminal.run", { argv: ["sh", "-c", cmd], labels: { ...labels, ...extra }, cwd });
  const detachOk = async (run: SupervisedRun) => { run.type(DETACH); const end = await run.ended; expect(end.code).toBe(0); return end; };
  const waitGrid = async (run: SupervisedRun, pred: (text: string) => boolean, what = "more output"): Promise<string> => {
    for (;;) {
      const seen = run.output().length;
      const text = await gridText(run.output().slice(0, seen), 100, 30);
      if (pred(text)) return text;
      await run.until(new RegExp(`^[\\s\\S]{${seen + 1}}`), what);
    }
  };
  const waitOut = async (run: SupervisedRun, from: number, needle: string, what: string) => {
    while (run.output().indexOf(needle, from) < 0) await run.until(new RegExp(`^[\\s\\S]{${run.output().length + 1}}`), what);
    return run.output().indexOf(needle, from);
  };

  it("comes up, runs a typed command once, detaches cleanly, and shows the same pane on reattach", async () => {
    const { core: isolated, hc, root } = await core();
    const ran = join(root, "ran.log");
    const { address } = await spawnMark(hc, root, "READY-MARK");
    const first = screen(isolated, root);
    await first.until(/READY-MARK[\s\S]*\x1b\[\?25h/, "live pane");
    first.type(`echo typed-$((40+2)) >> ${ran}; echo done-$((1+1))\r`);
    await first.until("done-2", "typed output");
    const end = await detachOk(first);
    expect([end.after?.canonical, end.after?.echo, first.output().includes("detached from herdr-core session"), first.output().split(LEAVE).length - 1, readFileSync(ran, "utf8"), (await hc.call("terminal.get", { terminal: address })).state])
      .toEqual([true, true, true, 1, "typed-42\n", "live"]);

    const again = screen(isolated, root);
    await again.until(/done-2[\s\S]*\x1b\[\?25h/, "live again");
    await detachOk(again);
    expect([readFileSync(ran, "utf8"), (await hc.call("terminal.get", { terminal: address })).state]).toEqual(["typed-42\n", "live"]);
  }, TEST_MS);

  it("first workspace races: usable folders share one workspace, unusable folder falls back to ~, and reconnect after removal falls back to ~", async () => {
    const c1 = await core();
    const folders = ["a", "b"].map((n) => join(c1.root, n));
    for (const f of folders) mkdirSync(f);
    const bothOk = folders.map((folder) => screen(c1.core, folder, { folder }));
    await Promise.all(bothOk.map((r, i) => r.until(/\x1b\[\?1049h[\s\S]*\x1b\[\?25h/, `screen ${i + 1}`)));
    const list1 = (await c1.hc.call("terminal.list", {})).terminals;
    expect([list1.length, folders.includes(list1[0]!.cwd), list1[0]!.labels?.[WORKSPACE_NAME_LABEL], Object.keys(((await c1.hc.call("doc.get", { name: OVIS_LAYOUT_DOC })).value ?? {}) as object).includes("first_workspace")])
      .toEqual([1, true, undefined, false]);
    for (const r of bothOk) await detachOk(r);

    const c2 = await core();
    const gone = join(c2.root, "gone");
    for (const n of ["a", "b"]) mkdirSync(join(c2.root, n));
    const bothGone = ["a", "b"].map((n) => screen(c2.core, join(c2.root, n), { folder: gone }));
    await Promise.all(bothGone.map((r, i) => r.until(/\x1b\[\?1049h[\s\S]*\x1b\[\?25h/, `screen ${i + 1}`)));
    const list2 = (await c2.hc.call("terminal.list", {})).terminals;
    expect([list2.map((t) => [t.cwd === gone, t.labels?.[WORKSPACE_NAME_LABEL]]), bothGone.filter((r) => r.output().includes("first_folder_unusable")).length]).toEqual([[[false, "~"]], 1]);
    for (const r of bothGone) await detachOk(r);

    const c3 = await core();
    const outside = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "screen-"));
    const project = join(outside, "project");
    mkdirSync(project);
    const run = screen(c3.core, outside, { folder: project });
    await run.until(/\x1b\[\?1049h[\s\S]*\x1b\[\?25h/, "live first pane");
    const [made] = (await c3.hc.call("terminal.list", {})).terminals;
    expect(made?.cwd).toBe(project);
    await c3.hc.call("terminal.kill", { terminal: made!.address });
    await c3.hc.call("terminal.rm", { terminal: made!.address });
    expect(stoppedCleanly(await c3.core.stop())).toBe(true);
    await run.until("herdr-core is not answering", "offline banner");
    rmSync(project, { recursive: true });
    for (const sub of ["home", "state", "config", "run"]) mkdirSync(join(c3.core.root, sub), { recursive: true, mode: 0o700 });
    const again = new IsolatedCore(bin!, { root: c3.core.root, env: c3.core.env });
    cores.push(again);
    const from = run.output().length;
    await again.start();
    await run.until(new RegExp(`^[\\s\\S]{${from}}[\\s\\S]*first_folder_unusable`), "fallback notice");
    const tr = await connectCoreSocket(again.socket);
    const line = new HcConnection(() => tr);
    lines.push(line);
    for (let tries = 0; tries < 50 && (await line.call("terminal.list", {})).terminals.length === 0; tries++) await run.until(new RegExp(`^[\\s\\S]{${run.output().length + 1}}`), "more output");
    expect((await line.call("terminal.list", {})).terminals.map((t) => [t.cwd === project, t.labels?.[WORKSPACE_NAME_LABEL]])).toEqual([[false, "~"]]);
    await detachOk(run);
    rmSync(outside, { recursive: true, force: true });
  }, TEST_MS);

  it("refuses inside own core's pane, runs inside another core's, and gives terminal back on signals at every stage", async () => {
    const [own, other] = [await core(), await core()];
    const report = (n: string) => join(own.root, n);
    const inPane = async (n: string, prefix: string) => {
      const cmd = `env | grep '^HC_' | sed 's/=.*//' > ${report(`${n}.env`)}; ${prefix} ${process.execPath} ${ENTRY} </dev/null 2> ${report(`${n}.err`)}; echo "exit=$?" >> ${report(`${n}.err`)}`;
      await own.hc.call("terminal.run", { argv: ["sh", "-c", cmd], labels, cwd: own.root, wait: true, timeout: WAIT_MS / 1000 });
      return readFileSync(report(`${n}.err`), "utf8");
    };
    expect([await inPane("inside", ""), readFileSync(report("inside.env"), "utf8").split("\n").includes("HC_TERMINAL_ID"), await inPane("elsewhere", `HC_SOCKET=${other.core.socket}`)])
      .toEqual([expect.stringMatching(/^ovis tui: inside_own_core: .*\nexit=1\n$/), true, expect.stringMatching(/^ovis tui: not_a_terminal: .*\nexit=1\n$/)]);

    const { core: isolated, hc, root } = await core();
    const { address } = await spawnMark(hc, root, "READY-MARK");
    type Hold = { answerDa1?: boolean; attach?: boolean };
    const stages: [string, "SIGTERM" | "SIGINT" | "SIGHUP", Hold, (r: SupervisedRun, asked: Promise<void>) => Promise<void>][] = [
      ["start probe", "SIGTERM", { answerDa1: false }, async (r) => { await r.started; await r.until(DA1, "DA1"); }],
      ["first attach", "SIGINT", { attach: true }, async (r, asked) => { await r.until("\x1b[?1049h", "entry"); await Promise.race([asked, r.ended.then(() => { throw new Error("ended before attach"); })]); }],
      ["flood", "SIGHUP", {}, async (r) => { await r.until(/READY-MARK[\s\S]*\x1b\[\?25h/, "live"); r.type("yes flood-$((6*7)) | head -n 200000\r"); await r.until("flood-42", "flood"); }],
      ["quit", "SIGTERM", {}, async (r) => { await r.until(/\x1b\[\?1049h[\s\S]*\x1b\[\?25h/, "live"); r.type(DETACH); }],
    ];
    const codes = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 } as const;
    for (const [stage, signal, hold, reach] of stages) {
      const holder = hold.attach ? attachHolder(isolated.socket, join(root, "h.sock")) : null;
      try {
        const run = screen(isolated, root, { ...(holder ? { socket: holder.path } : {}), ...(hold.answerDa1 === false ? { answerDa1: false } : {}) });
        await reach(run, holder?.asked ?? Promise.resolve());
        run.signal(signal);
        const end = await run.ended;
        expect([codes[signal], ...(stage === "quit" ? [0] : [])]).toContain(end.code);
        expect([stage, end.after?.canonical, end.after?.echo, run.output().split(LEAVE).length - 1, (await hc.call("terminal.get", { terminal: address })).state]).toEqual([stage, true, true, 1, "live"]);
        if (holder) expect(run.output().includes("READY-MARK")).toBe(false);
        if (hold.answerDa1 === false) { await run.exited; expect(run.output().includes(DISPLAY_WATCH)).toBe(false); }
      } finally { holder?.close(); }
    }
  }, TEST_MS);

  it("handles 1003 menu hover, SIGTSTP/SIGCONT, foreground agent, exited pane close, and chrome/offline drawing", async () => {
    const c1 = await core();
    await spawnMark(c1.hc, c1.root, "HOVER-MARK", { "ovis.pane": "hover" });
    const r1 = screen(c1.core, c1.root);
    await r1.until(/HOVER-MARK[\s\S]*\x1b\[\?25h/, "live");
    expect(r1.output()).toContain("\x1b[?1003h");
    const rows1 = (await gridText(r1.output(), 100, 30)).split("\n");
    const mRow = rows1.findIndex((l) => l.includes("HOVER-MARK"));
    r1.type(`\x1b[<2;${rows1[mRow]!.indexOf("HOVER-MARK") + 4};${mRow + 1}M\x1b[<2;${rows1[mRow]!.indexOf("HOVER-MARK") + 4};${mRow + 1}m`);
    const sRows = (await waitGrid(r1, (t) => t.includes("Split down"))).split("\n");
    const sy = sRows.findIndex((l) => l.includes("Split down"));
    const beforeMove = r1.output().length;
    r1.type(`\x1b[<35;${sRows[sy]!.indexOf("Split down") + 3};${sy + 1}M`);
    await r1.until(new RegExp(`^[\\s\\S]{${beforeMove + 1}}`), "hover paint");
    r1.type("\r");
    for (let tries = 0; tries < 100 && (await c1.hc.call("terminal.list", {})).terminals.length < 2; tries++) await r1.until(new RegExp(`^[\\s\\S]{${r1.output().length + 1}}`), "split");
    expect((await c1.hc.call("terminal.list", {})).terminals.length).toBe(2);

    const beforeStop = r1.output().length;
    r1.signal("SIGTSTP");
    const stoppedAt = await waitOut(r1, beforeStop, LEAVE, "LEAVE");
    r1.signal("SIGCONT");
    const backAt = await waitOut(r1, stoppedAt + LEAVE.length, "\x1b[?1003h", "modes");
    await waitOut(r1, backAt, "HOVER-MARK", "repaint");
    await detachOk(r1);
    expect(r1.output()).toContain(LEAVE);

    const c2 = await core();
    mkdirSync(join(c2.root, "bin"));
    symlinkSync("/bin/sh", join(c2.root, "bin", "claude"));
    await spawnMark(c2.hc, c2.root, "FRONT-MARK", { "ovis.pane": "front-pane" });
    const r2 = screen(c2.core, c2.root);
    await r2.until(/FRONT-MARK[\s\S]*\x1b\[\?25h/, "live");
    const agentRows = (g: string) => g.split("\n").filter((l) => l.slice(0, 25).trimEnd() === "   claude").length;
    expect(agentRows(await gridText(r2.output(), 100, 30))).toBe(0);
    r2.type(`exec ${join(c2.root, "bin", "claude")} -c 'read line'\r`);
    const g2 = await waitGrid(r2, (t) => agentRows(t) > 0);
    expect([agentRows(g2), r2.output().includes("herdr-core is not answering")]).toEqual([1, false]);
    await detachOk(r2);

    const c3 = await core();
    await spawnMark(c3.hc, c3.root, "STAY-MARK", { "ovis.workspace": "live-ws", "ovis.tab": "live-tab", "ovis.pane": "stays" });
    const { address: endsAddr } = await spawnMark(c3.hc, c3.root, "END-MARK", { "ovis.workspace": "live-ws", "ovis.tab": "live-tab", "ovis.pane": "ends" }, "echo END-MARK; read line; exit 3");
    const r3 = screen(c3.core, c3.root);
    await r3.until(/(?=[\s\S]*STAY-MARK)(?=[\s\S]*END-MARK)[\s\S]*\x1b\[\?25h/, "both panes live");
    const g3 = await gridText(r3.output(), 100, 30);
    expect([g3.includes("┌ stays "), g3.includes("┌ ends "), r3.output().includes(" spaces"), r3.output().includes(" agents"), r3.output().includes("live-ws"), r3.output().includes("live-tab"), r3.output().includes("TERMINAL")])
      .toEqual([true, true, true, true, true, true, false]);
    await c3.hc.call("terminal.send", { terminal: endsAddr, text: "go\r" });
    const after3 = await waitGrid(r3, (t) => !t.includes("┌ ends "));
    expect([(await c3.hc.call("terminal.get", { terminal: endsAddr })).state, after3.includes("STAY-MARK"), after3.includes("ended (3)")]).toEqual(["finished", true, false]);

    r3.type("\x02"); await r3.until("PREFIX", "PREFIX bar");
    r3.type("?"); await r3.until("Keyboard Shortcuts", "help");
    r3.type("\r\x02s"); await r3.until("not_built", "notice");
    expect(stoppedCleanly(await c3.core.stop())).toBe(true);
    await r3.until("herdr-core is not answering", "offline");
    expect(r3.output()).toContain("hc server start");
    const end3 = await detachOk(r3);
    expect([end3.after?.canonical, end3.after?.echo]).toEqual([true, true]);
  }, TEST_MS);

  it("New worktree and Delete worktree checkout... through a scratch Ovis server", async () => {
    const { core: isolated, hc, root } = await core();
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = async (...args: string[]) => {
      const child = Bun.spawn(["git", "-c", "gc.auto=0", "-c", "user.email=t@t", "-c", "user.name=t", ...args],
        { cwd: repo, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_MASTER: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
      return out;
    };
    await git("init", "-q", "-b", "main");
    await Bun.write(join(repo, "a"), "a");
    await git("add", "a");
    await git("commit", "-q", "-m", "a");
    await hc.call("terminal.run", { argv: ["sh", "-c", "echo REPO-MARK; exec sh"], labels: { [SPACE_LABEL]: "w-repo", [TAB_LABEL]: "t-repo" }, cwd: repo });

    const server = Bun.spawn([process.execPath, "server/index.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...isolated.env, PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, HOST: "127.0.0.1", PORT: "0", OVIS_STATE_DIR: join(root, "ovis-state"), OVIS_RUNTIME: "herdr-core", OVIS_HC_BIN: bin!, TMPDIR: root, HERDR_TEST_MODE: "unit" },
      stdin: "ignore", stdout: "pipe", stderr: "inherit",
    });
    const output = server.stdout.getReader();
    let drain: Promise<void> | undefined;
    try {
      let [origin, startup]: [string | undefined, string] = [undefined, ""];
      const dec = new TextDecoder();
      for (let part = await output.read(); !part.done; part = await output.read()) {
        startup += dec.decode(part.value, { stream: true });
        origin = /^Ovis listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?$/m.exec(startup)?.[1];
        if (origin !== undefined) break;
      }
      if (origin === undefined) throw new Error(`scratch Ovis did not report a listening port:\n${startup}`);
      drain = (async () => { while (!(await output.read()).done) {} })();
      const run = screen(isolated, root, { server: origin });
      await run.until(/REPO-MARK[\s\S]*\x1b\[\?25h/, "repo pane");
      const at = async (text: string, width = 100) => {
        const rows = (await waitGrid(run, (t) => t.split("\n").some((l) => l.slice(0, width).includes(text)), text)).split("\n");
        const y = rows.findIndex((l) => l.slice(0, width).includes(text));
        return { x: rows[y]!.indexOf(text), y };
      };
      const press = (b: 0 | 2, c: { x: number; y: number }) => run.type(`\x1b[<${b};${c.x + 2};${c.y + 1}M\x1b[<${b};${c.x + 2};${c.y + 1}m`);

      press(2, await at(" repo"));
      press(0, await at("New worktree"));
      await at("create and open");
      run.type("\r");
      const grouped = await at("└─ · worktree-", 26);
      type Session = { snapshot: { workspaces: { workspace_id: string; label: string; worktree?: { is_linked_worktree: boolean; repo_name: string; checkout_path: string } | null }[] } };
      const linked = async () => ((await (await fetch(`${origin}/api/session`)).json()) as Session).snapshot.workspaces.find((w) => w.worktree?.is_linked_worktree);
      let made = await linked();
      for (let tries = 0; tries < 100 && !made; tries++) { await Bun.sleep(20); made = await linked(); }
      expect([made?.worktree?.repo_name, made?.label.startsWith("worktree-"), (await git("worktree", "list")).includes(made!.worktree!.checkout_path)]).toEqual(["repo", true, true]);

      press(2, { x: grouped.x + 5, y: grouped.y });
      press(0, await at("Delete worktree checkout..."));
      await at("delete worktree checkout?");
      run.type("\r");
      await waitGrid(run, (t) => !t.split("\n").some((l) => l.slice(0, 26).includes("└─ · worktree-") || l.includes("delete worktree checkout?")), "worktree gone");
      expect(await git("worktree", "list")).not.toContain(made!.worktree!.checkout_path);
      await detachOk(run);
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill();
      await server.exited;
      await drain;
      output.releaseLock();
    }
  }, TEST_MS);
});
