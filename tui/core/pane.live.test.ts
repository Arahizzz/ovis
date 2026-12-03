import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { coreFolder, IsolatedCore, type StopReport, stoppedCleanly } from "../../scripts/test-hc.ts";
import { AUTOMATIC_INPUT_FEATURE, type Channel, HcConnection } from "../../server/herdr-core/connection.ts";
import { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { connectCoreSocket } from "../../server/herdr-core/socket-transport.ts";
import { REATTACH_SETTLE_MS, RESIZE_SETTLE_MS } from "../model/deadlines.ts";
import { picture, type Screen, Stage } from "../testing/pane-harness.ts";

const bin = process.env["OVIS_TEST_HC_BIN"];
const [WAIT_MS, TEST_MS] = [20_000, 240_000];
const DA_REPLY = /\x1b\[\?[\d;]*c/g;
const PROGRAM = [
  "import os, signal, sys, threading, time, tty",
  "log = sys.argv[1]; tty.setraw(0)",
  "def winch(*_): c, r = os.get_terminal_size(0); os.write(1, ('SIZE %dx%d\\r\\n' % (c, r)).encode())",
  "signal.signal(signal.SIGWINCH, winch)",
  "def chatter():",
  "    n = 0",
  "    while True: n += 1; os.write(1, ('tick %d\\r\\n' % n).encode()); time.sleep(0.002)",
  "started = False; os.write(1, b'READY\\r\\n')",
  "with open(log, 'ab', buffering=0) as out:",
  "    out.write(b'R\\n')",
  "    while True:",
  "        data = os.read(0, 65536)",
  "        if not data: break",
  "        out.write(('IN:' + data.hex() + '\\n').encode())",
  "        for _ in range(data.count(b'@')): os.write(1, b'\\x1b[c')",
  "        if b'!' in data and not started: started = True; threading.Thread(target=chatter, daemon=True).start()",
].join("\n");

describe.skipIf(!bin || process.platform === "win32")("the pane machine against a real hc", () => {
  const cores: IsolatedCore[] = [];
  const lines: HcConnection[] = [];
  let stage: Stage | null = null;
  let teardown: Promise<StopReport[]> | null = null;
  const stopAll = () => (teardown ??= (async () => {
    await stage?.close();
    for (const line of lines) line.close();
    const reports: StopReport[] = [];
    for (const core of cores) reports.push(await core.stop());
    return reports;
  })());
  const pair: { core: IsolatedCore | null; stage: Stage | null; stopping: Promise<StopReport | null> | null } = { core: null, stage: null, stopping: null };
  const stopPair = () => (pair.stopping ??= (async () => { await pair.stage?.close(); return pair.core ? await pair.core.stop() : null; })());

  const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const onSignal = (s: NodeJS.Signals) => { void Promise.allSettled([stopAll(), stopPair()]).finally(() => process.exit(128 + constants.signals[s])); };
  let armed = false;
  const arm = () => { if (!armed) { armed = true; for (const s of SIGNALS) process.once(s, onSignal); } };

  afterAll(async () => {
    const [reports, paired] = [await stopAll(), await stopPair()];
    for (const s of SIGNALS) process.off(s, onSignal);
    expect([reports.map(stoppedCleanly), paired === null || stoppedCleanly(paired)]).toEqual([cores.map(() => true), true]);
  }, TEST_MS);

  it("two screens on one terminal: a window that changes twice 150 ms apart keeps its last rectangle, with both screens due in one turn", async () => {
    arm();
    pair.core = new IsolatedCore(bin!, coreFolder());
    await pair.core.start();
    const two = (pair.stage = new Stage(new FakeHcCore()));
    const [b, a]: [Screen, Screen] = [await two.screen({ socket: pair.core.socket }), await two.screen({ socket: pair.core.socket })];
    const { address: t } = await a.link.call("terminal.run", { argv: ["sleep", "900"] });
    const until = async (label: string, check: () => boolean) => {
      const started = Date.now();
      while (!check()) {
        if (Date.now() - started > WAIT_MS) throw new Error(`no ${label} within ${WAIT_MS}ms; a=${a.state(t)}, b=${b.state(t)}`);
        a.pass({ live: false }); b.pass({ live: false });
        await two.settle();
      }
    };
    const live = async (s: Screen) => { await until("first paint", () => s.panes.view(t)?.ready === true || s.state(t) === "Live"); s.pass(); };
    const size = async () => { const r = await a.link.call("terminal.get", { terminal: t }); return `${r.cols}x${r.rows}`; };
    const sizedBy = (s: Screen) => { const by = s.view(t).sizedBy; return by ? `${by.cols}x${by.rows}` : "its own"; };

    a.panes.focus(t); b.panes.focus(t);
    a.show([t, 80, 24]); await live(a);
    b.show([t, 120, 40]); await live(b);
    await until("the second screen's size at the first", () => a.view(t).actual?.cols === 120);
    await two.advance(REATTACH_SETTLE_MS);
    await live(a);
    expect([await size(), a.asked(t).map((p) => `${String(p["cols"])}x${String(p["rows"])}`)]).toEqual(["120x40", ["80x24", "120x40"]]);

    const rested: string[] = [];
    for (let round = 0; round < 6; round++) {
      const [first, last] = [[100 + round, 30], [110 + round, 35]] as const;
      b.show([t, ...first]);
      await two.advance(REATTACH_SETTLE_MS);
      await until("first change", () => a.view(t).actual?.cols === first[0] && b.view(t).advertised?.cols === first[0]);
      b.show([t, ...last]);
      await two.advance(REATTACH_SETTLE_MS);
      for (let step = 0; step < 6; step++) { await two.advance(REATTACH_SETTLE_MS); a.pass(); b.pass(); await two.settle(); }
      rested.push(`the terminal ${await size()}, the second screen sized by ${sizedBy(b)}, the first by ${sizedBy(a)}`);
    }
    expect([rested, a.did(t).filter((f) => f !== "CLOSE"), b.did(t).filter((f) => f !== "CLOSE"), a.state(t), b.state(t)]).toEqual([
      Array.from({ length: 6 }, (_, r) => `the terminal ${110 + r}x35, the second screen sized by its own, the first by ${110 + r}x35`),
      [], [], "Live", "Live",
    ]);
    const report = await stopPair();
    expect(report !== null && stoppedCleanly(report)).toBe(true);
  }, TEST_MS);

  it("attaches, shows output, hands on what is typed once and in order, follows the size rules, and sends nothing typed while its core was gone", async () => {
    arm();
    const folder = coreFolder();
    const first = new IsolatedCore(bin!, folder);
    cores.push(first);
    await first.start();
    stage = new Stage(new FakeHcCore());
    const screen: Screen = await stage.screen({ socket: first.socket });
    const [scripts, program] = [join(folder.root, "s"), join(folder.root, "s", "program.py")];
    const logged = (name: string) => { try { return readFileSync(join(scripts, name), "utf8"); } catch { return ""; } };
    const read = (name: string) => Buffer.from([...logged(name).matchAll(/^IN:([0-9a-f]*)$/gm)].map((m) => m[1]).join(""), "hex").toString("latin1");
    const until = async (label: string, check: () => boolean) => {
      const started = Date.now();
      while (!check()) {
        if (Date.now() - started > WAIT_MS) throw new Error(`no ${label} within ${WAIT_MS}ms; panes=${screen.panes.views().map((v) => `${v.terminal} ${screen.state(v.terminal)}`).join(", ")}, link=${screen.link.state.kind}`);
        screen.pass({ live: false });
        await stage!.settle();
      }
    };
    const size = async (t: string) => { const r = await screen.link.call("terminal.get", { terminal: t }); return `${r.cols}x${r.rows}`; };
    const idle = async (t: string) => {
      const seen: string[] = [];
      for (let step = 0; step < 6; step++) { await stage!.advance(REATTACH_SETTLE_MS); screen.pass({ live: false }); await stage!.settle(); seen.push(await size(t)); }
      return seen;
    };
    const live = async (t: string) => { await until(`${t} first paint`, () => screen.panes.view(t)?.ready === true); screen.pass(); expect(screen.state(t)).toBe("Live"); };
    const connect = async (socket: string) => { const tr = await connectCoreSocket(socket); const hc = new HcConnection(() => tr); lines.push(hc); return hc; };
    const frames = (t: string) => screen.did(t);

    expect(screen.link.state).toEqual({ kind: "Online", epoch: 1 });
    const automatic = (await screen.link.hello()).features.includes(AUTOMATIC_INPUT_FEATURE);
    mkdirSync(scripts, { recursive: true });
    writeFileSync(program, PROGRAM);
    const { address: t } = await screen.link.call("terminal.run", { argv: ["python3", program, join(scripts, "one.log")] });
    await until("one.log start", () => logged("one.log").startsWith("R\n"));

    screen.panes.focus(t);
    screen.show([t, 80, 24]);
    await live(t);
    expect([screen.asked(t), await size(t), frames(t), screen.attaches[0]!.automaticInput, screen.attaches[0]!.received[0]![0]])
      .toEqual([[{ terminal: t, cols: 80, rows: 24, history: 2000, resumed: true }], "80x24", [], automatic, 0x18]);
    await until("READY", () => picture(screen.view(t).emulator!).join("\n").includes("READY"));

    expect(screen.type("@")).toEqual([{ sent: true }]);
    await until("DA1 answer", () => read("one.log").includes("@") && read("one.log").match(DA_REPLY) !== null);
    await stage.settle();
    expect([frames(t), screen.emulators[0]!.replies]).toEqual([[...(automatic ? [] : ["FOCUS 1"]), "DATA 40"], []]);

    expect(screen.type("!")).toEqual([{ sent: true }]);
    await until("tick stream", () => picture(screen.view(t).emulator!).join("\n").includes("tick "));
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";
    const typed = Array.from({ length: 2000 }, (_, i) => alpha[(i * 7 + (i >> 3)) % alpha.length]).join("");
    for (let i = 0; i < typed.length; i += 50) {
      expect(screen.type(typed.slice(i, i + 50)).every((r) => r.sent)).toBe(true);
      screen.pass({ live: false });
      await stage.settle();
    }
    await until("all typed", () => read("one.log").replace(DA_REPLY, "").length >= typed.length + 2);
    expect([read("one.log").replace(DA_REPLY, ""), (read("one.log").match(DA_REPLY) ?? []).length, frames(t).filter((f) => !f.startsWith("DATA ") && f !== "FOCUS 1")])
      .toEqual([`@!${typed}`, 1, []]);

    screen.show([t, 100, 30]);
    await stage.advance(RESIZE_SETTLE_MS - 1);
    expect(screen.attaches.length).toBe(1);
    await stage.advance(1);
    await live(t);
    expect([screen.asked(t).at(-1), await size(t), screen.attaches.length, frames(t).filter((f) => f.startsWith("RESIZE") || f === "CLOSE"), screen.view(t).actual, screen.view(t).sizedBy])
      .toEqual([{ terminal: t, cols: 100, rows: 30, history: 2000, resumed: true }, "100x30", 2, ["CLOSE"], { cols: 100, rows: 30 }, null]);

    const browser = await connect(first.socket);
    const theirs: Channel = (await browser.open("terminal.attach", { terminal: t, cols: 120, rows: 40 }, { onData: () => {}, onClose: () => {} })).channel;
    theirs.write("z");
    await until("rival size 120", () => screen.view(t).actual?.cols === 120);
    await stage.advance(REATTACH_SETTLE_MS);
    await live(t);
    expect([screen.asked(t).at(-1), await size(t), screen.view(t).sizedBy, screen.view(t).advertised, frames(t).filter((f) => f.startsWith("RESIZE"))])
      .toEqual([{ terminal: t, cols: 120, rows: 40, history: 2000, resumed: true }, "120x40", { cols: 120, rows: 40 }, { cols: 120, rows: 40 }, []]);

    theirs.resize(100, 30);
    await until("rival 100", () => screen.view(t).actual?.cols === 100);
    await stage.advance(REATTACH_SETTLE_MS);
    await theirs.close();
    await until("back to 120", () => screen.view(t).actual?.cols === 120);
    expect([await idle(t), screen.attaches.length, screen.state(t), screen.view(t).sizedBy, frames(t).filter((f) => f.startsWith("RESIZE"))])
      .toEqual([Array(6).fill("120x40"), 3, "Live", { cols: 120, rows: 40 }, []]);

    const other: Channel = (await browser.open("terminal.attach", { terminal: t, cols: 90, rows: 28 }, { onData: () => {}, onClose: () => {} })).channel;
    await until("other 90", () => screen.view(t).actual?.cols === 90);
    screen.faults.holdCloses = true;
    await stage.advance(REATTACH_SETTLE_MS);
    expect(screen.state(t)).toBe("Closing");
    await other.close();
    await stage.settle();
    expect([await size(t), screen.view(t).actual, screen.view(t).sizedBy]).toEqual(["200x120", { cols: 90, rows: 28 }, { cols: 90, rows: 28 }]);
    screen.release();
    await live(t);
    expect([screen.asked(t).at(-1), await idle(t), screen.attaches.length, screen.state(t), screen.view(t).sizedBy, frames(t).filter((f) => f.startsWith("RESIZE"))])
      .toEqual([{ terminal: t, cols: 90, rows: 28, history: 2000, resumed: true }, Array(6).fill("90x28"), 4, "Live", { cols: 90, rows: 28 }, []]);

    const before = frames(t).length;
    expect([screen.type("k"), frames(t).slice(before)]).toEqual([[{ sent: true }], ["RESIZE 100x30", ...(automatic ? [] : ["FOCUS 1"]), "DATA 6b"]]);
    await until("back to 100x30", () => screen.view(t).actual?.cols === 100 && screen.view(t).sizedBy === null);
    await until("ends with zk", () => read("one.log").replace(DA_REPLY, "").endsWith("zk"));
    expect([await size(t), read("one.log").replace(DA_REPLY, "")]).toEqual(["100x30", `@!${typed}zk`]);

    const attachesBefore = screen.attaches.length;
    expect(stoppedCleanly(await first.stop())).toBe(true);
    await until("offline", () => screen.link.state.kind === "Offline" && screen.state(t) === "Waiting(offline)");
    const refused = [...screen.type("rm -rf everything"), screen.key("ENTER"), screen.paste("typed while the core was gone\n")];
    expect([refused.map((r) => r.sent), refused.filter((r) => !r.sent && r.notice).length]).toEqual([Array(refused.length).fill(false), 1]);

    for (const sub of ["home", "state", "config", "run"]) mkdirSync(join(folder.root, sub), { recursive: true, mode: 0o700 });
    const second = new IsolatedCore(bin!, folder);
    cores.push(second);
    await second.start();
    expect(second.socket).toBe(first.socket);
    const control = await connect(second.socket);
    mkdirSync(scripts, { recursive: true });
    writeFileSync(program, PROGRAM);
    expect((await control.call("terminal.run", { argv: ["python3", program, join(scripts, "two.log")] })).address).toBe(t);
    await until("two.log start", () => logged("two.log").startsWith("R\n"));
    for (let attempt = 0; attempt < 8 && screen.link.state.kind !== "Online"; attempt++) {
      const s = screen.link.state;
      if (s.kind === "Offline" && s.retryAt !== null) await stage.advance(Math.max(0, s.retryAt - stage.clock.now));
      else await stage.settle();
    }
    expect(screen.link.state).toEqual({ kind: "Online", epoch: 2 });
    await live(t);
    expect([screen.view(t).gen, screen.attaches.length, screen.asked(t).at(-1), screen.type("n")])
      .toEqual([5, attachesBefore + 1, { terminal: t, cols: 100, rows: 30, history: 2000, resumed: true }, [{ sent: true }]]);
    await until("two.log receives n", () => read("two.log").length > 0);
    await stage.settle();
    expect([read("two.log"), frames(t).slice(-(automatic ? 1 : 2)), (await stopAll()).map(stoppedCleanly)])
      .toEqual(["n", [...(automatic ? [] : ["FOCUS 1"]), "DATA 6e"], [true, true]]);
  }, TEST_MS);
});
