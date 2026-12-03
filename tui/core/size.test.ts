import { afterEach, describe, expect, it } from "bun:test";
import { FRAME_CLOSE, FRAME_DATA, FRAME_FACTS, FRAME_FOCUS, FRAME_RESIZE } from "../../server/herdr-core/connection.ts";
import { type FakeCoreOptions, FakeHcCore, FEATURES_0_1_17, HEADLESS } from "../../server/herdr-core/core.fake.ts";
import { REATTACH_SETTLE_MS, RESIZE_SETTLE_MS } from "../model/deadlines.ts";
import { type Rival, type Screen, Stage } from "../testing/pane-harness.ts";
import type { PaneView } from "./pane.ts";
import { attachSent, attachSize, clipTop, detached, newPaneSize, overtaken, type PaneSize, reattachDue, reattaching, rectangleChanged, replied, sizedBy, sizeHeard, sizeTold, took } from "./size.ts";

const stages: Stage[] = [];
afterEach(async () => { for (const stage of stages.splice(0)) await stage.close(); });

const OLD = { version: "0.1.17", features: FEATURES_0_1_17 } as const;
const SIZE_FRAMES = [FRAME_RESIZE, FRAME_FOCUS, FRAME_FACTS, FRAME_DATA];
const HEADLESS_TEXT = `${HEADLESS.cols}x${HEADLESS.rows}`;
const sz = (cols: number, rows: number) => ({ cols, rows });
const [S80, S100, S110, S120] = [sz(80, 24), sz(100, 30), sz(110, 35), sz(120, 40)];

async function scene(options: FakeCoreOptions & { terminals?: number } = {}) {
  const core = new FakeHcCore(options);
  const stage = new Stage(core);
  stages.push(stage);
  const terminals = Array.from({ length: options.terminals ?? 1 }, () => core.spawn().address);
  const screen = await stage.screen();
  screen.panes.focus(terminals[0]!);
  return { core, stage, screen, t: terminals[0]!, terminals };
}

const bothCores = async (fn: (options: FakeCoreOptions) => Promise<void>) => { for (const options of [{}, OLD]) await fn(options); };
const traffic = (core: FakeHcCore) => ({
  attaches: core.calls().filter((c) => c.method === "terminal.attach").length,
  closes: core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.kind === FRAME_CLOSE).length,
  resizes: core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.kind === FRAME_RESIZE).length,
  sizes: core.log.filter((e) => e.what === "event" && e.type === "size").length,
});
const asked = (screen: Screen, terminal: string) => screen.asked(terminal).map((p) => `${String(p["cols"])}x${String(p["rows"])}`);
const settlePass = async (stage: Stage) => { await stage.settle(); await stage.pass(); };
const stepPass = async (stage: Stage, ms = REATTACH_SETTLE_MS) => { await stage.advance(ms); await stage.pass(); };
const releasePass = async (stage: Stage, screen: Screen) => { screen.release(); await settlePass(stage); };

const rest = async (stage: Stage, seen?: () => void) => {
  for (let step = 0; step < 10; step++) { await stepPass(stage); seen?.(); }
};

async function reconnect(stage: Stage, screen: Screen): Promise<void> {
  const waiting = screen.link.state;
  if (waiting.kind !== "Offline" || waiting.retryAt === null) throw new Error(`the link is ${waiting.kind}`);
  await stepPass(stage, waiting.retryAt - stage.clock.now);
}

async function attachRival(stage: Stage, t: string, cols = 120, rows = 40, opts: { type?: boolean; resumed?: boolean; settle?: boolean } = {}): Promise<Rival> {
  const rival = stage.rival();
  await rival.attach(t, cols, rows, opts.resumed);
  if (opts.type) rival.type("x");
  if (opts.settle !== false) await stage.settle();
  return rival;
}

async function rivalSwitch(stage: Stage, rival: Rival, t: string, cols: number, rows: number, resumed = true): Promise<void> {
  await rival.detach();
  await rival.attach(t, cols, rows, resumed);
  await stage.settle();
}

describe("the size rules of a pane", () => {
  it("attach never stamps", async () => {
    const { core, stage, screen, terminals } = await scene({ terminals: 3 });
    await stage.live(screen, [terminals[0]!, 80, 24], [terminals[1]!, 60, 20], [terminals[2]!, 40, 10]);
    screen.show([terminals[0]!, 90, 30], [terminals[1]!, 60, 20], [terminals[2]!, 40, 10]);
    await stage.advance(REATTACH_SETTLE_MS);
    const attaches = core.calls().filter((c) => c.method === "terminal.attach").map((c) => c.params);
    expect([attaches.length, attaches.map((p) => [p["resumed"], "observe" in p, "resize_notifications" in p]), core.viewers().map((v) => [v.stamped, v.observe])])
      .toEqual([4, Array(4).fill([true, false, false]), Array(3).fill([false, false])]);
  });

  it("alone fits", async () => {
    const { core, stage, screen, terminals } = await scene({ terminals: 3 });
    await stage.live(screen, [terminals[0]!, 100, 50], [terminals[1]!, 50, 25], [terminals[2]!, 49, 24]);
    expect([terminals.map((t) => core.size(t)), terminals.map((t) => screen.sent(t)), terminals.map((t) => screen.view(t).sizedBy)])
      .toEqual([["100x50", "50x25", "49x24"], [[], [], []], [null, null, null]]);
  });

  it("beside an active viewer", async () => {
    const { core, stage, screen, terminals: [, t2] } = await scene({ terminals: 3 });
    await attachRival(stage, t2!, 120, 40, { type: true, settle: false });
    await stage.live(screen, [t2!, 80, 24]);
    core.program(t2!).output("\x1b[?1004h");
    await stage.settle();
    screen.show([t2!, 70, 20]);
    await stepPass(stage);
    screen.panes.focus(t2!);
    screen.panes.focus(null);
    await stage.advance(10_000);
    expect([core.size(t2!), screen.sent(t2!, SIZE_FRAMES), screen.state(t2!), screen.view(t2!).sizedBy, screen.view(t2!).actual, screen.emulators.at(-1)!.cols, screen.emulators.at(-1)!.rows, core.program(t2!).sizes])
      .toEqual(["120x40", [], "Live", S120, S120, 120, 40, ["200x120", "120x40"]]);
  });

  it("host resize of a pane", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    for (let step = 1; step <= 5; step++) { screen.show([t, 80 + step, 24]); await stage.advance(25); }
    expect([screen.attaches.length, screen.sent(t), core.size(t)]).toEqual([1, [], "80x24"]);
    await stage.advance(RESIZE_SETTLE_MS - 26);
    expect(screen.attaches.length).toBe(1);
    await stepPass(stage, 1);
    expect([screen.state(t), screen.did(t), screen.sent(t), core.size(t), asked(screen, t)]).toEqual(["Live", ["CLOSE"], [], "85x24", ["80x24", "85x24"]]);
    await stage.advance(10_000);
    expect(screen.attaches.length).toBe(2);
  });

  it("take order", async () => {
    const old = await scene({ ...OLD, terminals: 2 });
    const [, p2] = old.terminals;
    await old.stage.live(old.screen, [old.t, 80, 24], [p2!, 80, 24]);
    await attachRival(old.stage, p2!, 120, 40, { type: true, settle: false });
    await stepPass(old.stage);
    expect([old.core.size(p2!), old.screen.view(p2!).advertised]).toEqual(["120x40", S120]);
    old.screen.panes.focus(p2!);
    expect(old.screen.type("a")).toEqual([{ sent: true }]);
    await old.stage.settle();
    expect([old.screen.sent(p2!), old.core.size(p2!), old.screen.type("b"), old.screen.sent(p2!)])
      .toEqual([["RESIZE 80x24", "FOCUS 1", "DATA 61"], "80x24", [{ sent: true }], ["RESIZE 80x24", "FOCUS 1", "DATA 61", "DATA 62"]]);

    const { core, stage, screen, terminals: [, q2] } = await scene({ terminals: 2 });
    await stage.live(screen, [q2!, 80, 24]);
    await attachRival(stage, q2!, 120, 40, { type: true, settle: false });
    await stepPass(stage);
    screen.panes.focus(q2!);
    expect(screen.type("a")).toEqual([{ sent: true }]);
    await stage.settle();
    expect([screen.sent(q2!), core.size(q2!)]).toEqual([["RESIZE 80x24", "DATA 61"], "80x24"]);
  });

  it("no idle RESIZE", async () => {
    const { core, stage, screen, terminals } = await scene({ terminals: 2 });
    await stage.live(screen, [terminals[0]!, 80, 24], [terminals[1]!, 60, 20]);
    const before = traffic(core);
    for (let pass = 0; pass < 100; pass++) {
      screen.show([terminals[0]!, 80, 24], [terminals[1]!, 60, 20]);
      screen.pass();
      await stage.advance(REATTACH_SETTLE_MS);
    }
    expect([traffic(core), terminals.map((t) => screen.sent(t))]).toEqual([before, [[], []]]);
  });

  it("focus reports on a pane switch", async () => {
    const { core, stage, screen, terminals: [p1, p2] } = await scene({ terminals: 2 });
    await stage.live(screen, [p1!, 80, 24], [p2!, 80, 24]);
    for (const p of [p1!, p2!]) core.program(p).output("\x1b[?1004h");
    await stage.settle();
    const before = traffic(core);
    screen.panes.focus(p2!);
    screen.panes.focus(p2!);
    expect([screen.sent(p1!), screen.sent(p2!), core.program(p1!).receivedHex(), core.program(p2!).receivedHex()])
      .toEqual([["AUTOMATIC_INPUT 1b5b4f"], ["AUTOMATIC_INPUT 1b5b49"], "1b5b4f", "1b5b49"]);
    await stage.advance(10_000);
    expect([traffic(core), core.size(p1!), core.size(p2!)]).toEqual([before, "80x24", "80x24"]);
    core.program(p1!).output("\x1b[?1004l");
    await stage.settle();
    screen.panes.focus(p1!);
    expect([screen.sent(p1!), screen.sent(p2!)]).toEqual([["AUTOMATIC_INPUT 1b5b4f"], ["AUTOMATIC_INPUT 1b5b49", "AUTOMATIC_INPUT 1b5b4f"]]);

    const old = await scene({ ...OLD, terminals: 2 });
    const [o1, o2] = old.terminals;
    await old.stage.live(old.screen, [o1!, 80, 24], [o2!, 80, 24]);
    for (const o of [o1!, o2!]) old.core.program(o).output("\x1b[?1004h");
    await old.stage.settle();
    for (const o of [o2!, o1!, o2!]) old.screen.panes.focus(o);
    await old.stage.advance(10_000);
    expect([old.screen.sent(o1!), old.screen.sent(o2!)]).toEqual([[], []]);
    old.screen.type("ab");
    expect([old.screen.sent(o1!), old.screen.sent(o2!), old.core.program(o2!).receivedHex()]).toEqual([[], ["FOCUS 1", "DATA 61", "DATA 62"], "1b5b496162"]);
    old.screen.show();
    await old.stage.settle();
    expect([old.screen.sent(o1!), old.screen.sent(o2!)]).toEqual([[], ["FOCUS 1", "DATA 61", "DATA 62", "FOCUS 0"]]);
  });

  it("foreign resize resyncs once", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    const browser = await attachRival(stage, t, 120, 40, { settle: false });
    for (let step = 1; step <= 4; step++) { await stage.advance(25); browser.resize(120 + step, 40); await stage.settle(); }
    expect([core.events(t, "size").length, screen.attaches.length]).toEqual([6, 1]);
    await stage.advance(REATTACH_SETTLE_MS - 1);
    expect(screen.attaches.length).toBe(1);
    await stepPass(stage, 1);
    expect([screen.state(t), screen.did(t), core.size(t), core.events(t, "size").length, screen.view(t).advertised, screen.view(t).sizedBy])
      .toEqual(["Live", ["CLOSE"], "124x40", 6, sz(124, 40), sz(124, 40)]);
    expect(screen.asked(t).at(-1)).toMatchObject({ cols: 124, rows: 40, resumed: true });
    await stage.advance(10_000);
    expect([screen.attaches.length, screen.type("a")]).toEqual([2, [{ sent: true }]]);
    await stage.advance(10_000);
    expect([core.size(t), screen.attaches.length, screen.view(t).sizedBy]).toEqual(["80x24", 2, null]);
  });

  it("shown tab only", async () => {
    const { core, stage, screen, terminals } = await scene({ terminals: 5 });
    const [a, b, c, d, e] = terminals as [string, string, string, string, string];
    await stage.live(screen, [a, 80, 24], [b, 40, 12], [c, 40, 12]);
    expect(core.viewers().map((v) => v.terminal)).toEqual([a, b, c]);
    screen.show([a, 80, 24], [b, 40, 12, true], [c, 40, 12, true]);
    const covered = screen.calls.length;
    core.program(b).output("\x1b[5n hidden output\r\n");
    await stepPass(stage, 10_000);
    expect([screen.calls.slice(covered).filter((c) => c.attach.terminal !== a), core.viewers().length, screen.type("x")]).toEqual([[], 3, [{ sent: true }]]);
    screen.show([a, 80, 24], [b, 40, 12], [c, 40, 12]);
    await stage.pass();
    expect(screen.calls.slice(covered).filter((c) => c.attach.terminal === b).map((c) => c.op)).toEqual(["credit"]);
    screen.show([d, 80, 24], [e, 80, 24]);
    await settlePass(stage);
    expect([screen.did(a), screen.did(b), screen.did(c), core.viewers().map((v) => v.terminal), terminals.map((t) => screen.state(t)), screen.emulators.map((r) => r.disposed), core.size(a), core.size(d)])
      .toEqual([["DATA 78", "CLOSE"], ["CLOSE"], ["CLOSE"], [d, e], ["gone", "gone", "gone", "Live", "Live"], [true, true, true, false, false], HEADLESS_TEXT, "80x24"]);
  });

  it("two screens", async () => {
    const { core, stage, screen, t } = await scene();
    const second = await stage.screen();
    second.panes.focus(t);
    await stage.live(screen, [t, 80, 24]);
    await stage.live(second, [t, 120, 40]);
    await stepPass(stage);
    const before = traffic(core);
    for (let elapsed = 0; elapsed < 10; elapsed++) await stepPass(stage, 1_000);
    expect([traffic(core), screen.sent(t), second.sent(t)]).toEqual([before, [], []]);
    screen.type("a");
    await stepPass(stage);
    expect(core.size(t)).toBe("80x24");
    second.type("b");
    await stepPass(stage);
    expect([core.size(t), screen.view(t).sizedBy, second.view(t).sizedBy]).toEqual(["120x40", S120, null]);
  });

  it("grid follows the record", async () => {
    const { core, stage, screen, terminals } = await scene({ terminals: 2 });
    const [a, b] = terminals as [string, string];
    await stage.live(screen, [a, 80, 24], [b, 60, 20]);
    const browser = await attachRival(stage, a, 100, 30, { settle: false });
    const follows = async () => {
      await stage.settle();
      return terminals.every((t) => {
        const rec = screen.emulators.filter((m) => !m.disposed).find((m) => m.emulator === screen.view(t).emulator)!;
        return `${rec.cols}x${rec.rows}` === core.size(t) && `${screen.view(t).actual!.cols}x${screen.view(t).actual!.rows}` === core.size(t);
      });
    };
    const held: boolean[] = [await follows()];
    for (const [cols, rows] of [[101, 30], [90, 31], [132, 43], [20, 5], [100, 30]] as const) {
      browser.resize(cols, rows);
      core.program(a).output(`after ${cols}x${rows}\r\n`);
      held.push(await follows());
    }
    await browser.detach();
    held.push(await follows());
    await stepPass(stage);
    held.push(await follows());
    expect([held, screen.state(a), screen.state(b)]).toEqual([Array(8).fill(true), "Live", "Live"]);
  });

  it("two idle screens settle", async () => {
    const { core, stage, screen: first, t } = await scene();
    const second = await stage.screen();
    second.panes.focus(t);
    await stage.live(first, [t, 80, 24]);
    await stage.live(second, [t, 120, 40]);
    const after: ReturnType<typeof traffic>[] = [];
    await rest(stage, () => after.push(traffic(core)));
    expect([after.slice(1), after[0], core.size(t), first.view(t).advertised, first.view(t).sizedBy, first.state(t), second.view(t).advertised, second.view(t).sizedBy])
      .toEqual([Array(9).fill(after[0]), { attaches: 3, closes: 1, resizes: 0, sizes: 2 }, "120x40", S120, S120, "Live", S120, null]);
    expect([first.type("k"), first.sent(t)]).toEqual([[{ sent: true }], ["RESIZE 80x24", "DATA 6b"]]);
    await rest(stage);
    expect([asked(second, t), core.size(t), traffic(core).attaches, first.attaches.length, second.sent(t)]).toEqual([["120x40", "80x24"], "80x24", 4, 2, []]);
  });

  it("take during a waiting reattach advertises first", async () => {
    const { core, stage, screen, t } = await scene(OLD);
    await stage.live(screen, [t, 80, 24]);
    await attachRival(stage, t, 120, 40, { type: true });
    screen.show([t, 120, 40]);
    await stage.advance(RESIZE_SETTLE_MS - 10);
    expect([screen.view(t).advertised, screen.panes.deadlines().has("reattach"), screen.type("k")]).toEqual([S80, true, [{ sent: true }]]);
    await stage.settle();
    expect([screen.sent(t), core.program(t).sizes, screen.panes.deadlines().has("reattach")]).toEqual([["RESIZE 120x40", "FOCUS 1", "DATA 6b"], ["200x120", "80x24", "120x40"], false]);
    await stage.advance(10_000);
    expect([screen.attaches.length, core.size(t), screen.view(t).sizedBy]).toEqual([1, "120x40", null]);
  });

  it("same size is not ownership", () => bothCores(async (options) => {
    const { core, stage, screen, terminals: [t, elsewhere] } = await scene({ ...options, terminals: 2 });
    await attachRival(stage, t!, 80, 24, { type: true, settle: false });
    await stage.live(screen, [t!, 80, 24], [elsewhere!, 40, 10]);
    core.program(t!).output("\x1b[?1004h");
    await stage.settle();
    for (const [cols, rows] of [[100, 30], [90, 28]] as const) { screen.show([t!, cols, rows], [elsewhere!, 40, 10]); await stepPass(stage); }
    screen.panes.focus(elsewhere!);
    screen.panes.focus(t!);
    await stage.advance(10_000);
    expect([screen.sent(t!, [FRAME_RESIZE, FRAME_FOCUS]), core.size(t!), core.program(t!).sizes, screen.state(t!), screen.view(t!).sizedBy])
      .toEqual([[], "80x24", ["200x120", "80x24"], "Live", S80]);
  }));

  it("focus pass-through takes nothing", () => bothCores(async (options) => {
    const { core, stage, screen, terminals } = await scene({ ...options, terminals: 3 });
    await attachRival(stage, terminals[1]!, 120, 40, { type: true, settle: false });
    await stage.live(screen, [terminals[0]!, 60, 20], [terminals[1]!, 60, 20], [terminals[2]!, 60, 20]);
    for (const t of terminals) core.program(t).output("\x1b[?1004h");
    await stage.settle();
    const before = terminals.map((t) => core.size(t));
    for (const t of [...terminals, ...[...terminals].reverse(), null]) screen.panes.focus(t);
    await stage.advance(10_000);
    expect([terminals.map((t) => screen.sent(t, SIZE_FRAMES)), terminals.map((t) => core.size(t)), before[1]]).toEqual([[[], [], []], before, "120x40"]);
  }));

  it("host focus-in takes nothing", async () => {
    const { core, stage, screen, t } = await scene();
    await attachRival(stage, t, 120, 40, { type: true, settle: false });
    await stage.live(screen, [t, 80, 24]);
    core.program(t).output("\x1b[?1004h");
    await stage.settle();
    for (const f of [false, false, true]) screen.panes.hostFocus(f);
    await stage.advance(10_000);
    expect([screen.sent(t), core.size(t), screen.attaches.length]).toEqual([["AUTOMATIC_INPUT 1b5b4f", "AUTOMATIC_INPUT 1b5b49"], "120x40", 1]);

    const old = await scene(OLD);
    await attachRival(old.stage, old.t, 120, 40, { type: true, settle: false });
    await old.stage.live(old.screen, [old.t, 80, 24]);
    old.core.program(old.t).output("\x1b[?1004h");
    await old.stage.settle();
    old.screen.panes.hostFocus(false);
    old.screen.panes.hostFocus(true);
    await old.stage.advance(10_000);
    expect([old.screen.sent(old.t), old.core.size(old.t)]).toEqual([[], "120x40"]);
  });

  it("sends changed FACTS without another key or a size take on both cores", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    screen.panes.setDisplay({ fg: "#123456", bg: "#abcdef", cell: [9, 20] });
    await stage.live(screen, [t, 80, 24]);
    screen.panes.setDisplay({ fg: "#123456", bg: "#234567", cell: [9, 20] });
    screen.panes.setDisplay({ fg: "#123456", bg: "#234567", cell: [9, 20] });
    await stage.settle();
    expect([screen.sent(t), core.size(t), screen.attaches.length]).toEqual([['FACTS {"fg":"#123456","bg":"#234567","cell":[9,20]}'], "80x24", 1]);
  }));

  it("FACTS beside an active viewer leaves its size alone", async () => {
    const { core, stage, screen, t } = await scene();
    screen.panes.setDisplay({ fg: "#ffffff", bg: "#000000" });
    await stage.live(screen, [t, 80, 24]);
    expect(screen.asked(t)[0]).toMatchObject({ display: { fg: "#ffffff", bg: "#000000" }, resumed: true });
    await attachRival(stage, t, 120, 40, { type: true, settle: false });
    await stepPass(stage);
    screen.panes.setDisplay({ fg: "#000000", bg: "#ffffff" });
    await stepPass(stage, 10_000);
    const update = `FACTS ${JSON.stringify({ fg: "#000000", bg: "#ffffff" })}`;
    expect([screen.sent(t), core.size(t)]).toEqual([[update], "120x40"]);
    screen.type("ab");
    expect(screen.sent(t)).toEqual([update, "RESIZE 80x24", "DATA 61", "DATA 62"]);
  });
});

describe("a pane forgets what no longer waits", () => {
  it("a rectangle that came back inside the wait leaves nothing behind", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    screen.show([t, 90, 24]);
    await stage.advance(RESIZE_SETTLE_MS - 10);
    screen.show([t, 80, 24]);
    await stage.advance(5_000);
    expect(asked(screen, t)).toEqual(["80x24"]);
    await attachRival(stage, t, 120, 40, { type: true });
    await rest(stage);
    expect([asked(screen, t), screen.view(t).advertised, core.size(t)]).toEqual([["80x24", "120x40"], S120, "120x40"]);
  }));

  it("two idle screens settle after a rectangle flickered", () => bothCores(async (options) => {
    const { core, stage, screen: first, t } = await scene(options);
    const second = await stage.screen();
    second.panes.focus(t);
    await stage.live(first, [t, 80, 24]);
    first.show([t, 81, 24]);
    await stage.advance(RESIZE_SETTLE_MS - 10);
    first.show([t, 80, 24]);
    await stage.advance(5_000);
    await stage.live(second, [t, 120, 40]);
    const seen: string[] = [];
    await rest(stage, () => seen.push(`${traffic(core).attaches}/${core.size(t)}`));
    expect([seen, asked(first, t), asked(second, t), core.events(t, "size"), first.view(t).sizedBy, second.view(t).sizedBy])
      .toEqual([Array(10).fill("3/120x40"), ["80x24", "120x40"], ["120x40"], ["size 80x24", "size 120x40"], S120, null]);
  }));

  it("a take inside the wait leaves nothing behind", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    screen.show([t, 100, 30]);
    await stage.advance(RESIZE_SETTLE_MS - 10);
    expect(screen.type("k")).toEqual([{ sent: true }]);
    await stage.advance(5_000);
    expect([asked(screen, t), core.size(t)]).toEqual([["80x24"], "100x30"]);
    await attachRival(stage, t, 120, 40, { type: true });
    await rest(stage);
    expect([asked(screen, t), screen.view(t).advertised, core.size(t)]).toEqual([["80x24", "120x40"], S120, "120x40"]);
  }));

  it("a size event that was undone inside the wait leaves nothing behind", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t, 120, 40, { type: true });
    await rest(stage);
    expect([asked(screen, t), screen.view(t).advertised]).toEqual([["80x24", "120x40"], S120]);
    rival.resize(100, 30);
    await stage.settle();
    await stage.advance(50);
    rival.resize(80, 24);
    await stage.settle();
    await stepPass(stage, 5_000);
    expect([asked(screen, t), core.size(t), screen.view(t).sizedBy]).toEqual([["80x24", "120x40"], "80x24", null]);
    screen.show([t, 120, 40]);
    await rest(stage);
    expect([asked(screen, t), core.size(t), screen.view(t).sizedBy]).toEqual([["80x24", "120x40"], "80x24", S80]);
  });

  it("a repaint that waits is not owed to a new shell", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    await attachRival(stage, t, 120, 40, { type: true });
    screen.faults.holdCloses = true;
    await stage.advance(REATTACH_SETTLE_MS);
    expect([screen.state(t), asked(screen, t)]).toEqual(["Closing", ["80x24"]]);
    core.lose(t);
    core.restartTerminal(t);
    await stage.settle();
    await releasePass(stage, screen);
    expect([screen.state(t), asked(screen, t), core.size(t), screen.view(t).sizedBy]).toEqual(["Live", ["80x24", "80x24"], "80x24", null]);
  });

  it("a repaint that waits is not owed to a new line, to a pane shown again or to a new shell", async () => {
    const line = await scene();
    await line.stage.live(line.screen, [line.t, 80, 24]);
    await attachRival(line.stage, line.t, 120, 40, { type: true });
    expect(line.screen.panes.deadlines().has("reattach")).toBe(true);
    line.core.restart();
    await line.stage.settle();
    expect(line.screen.view(line.t).advertised).toBeNull();
    await reconnect(line.stage, line.screen);
    expect([line.screen.state(line.t), asked(line.screen, line.t), line.core.size(line.t)]).toEqual(["Live", ["80x24", "80x24"], "80x24"]);

    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    await attachRival(stage, t, 120, 40, { type: true });
    screen.show();
    screen.show([t, 80, 24]);
    await settlePass(stage);
    expect([screen.state(t), asked(screen, t), core.size(t), screen.view(t).sizedBy]).toEqual(["Live", ["80x24", "80x24"], "120x40", S120]);
    await rest(stage);
    expect(asked(screen, t)).toEqual(["80x24", "80x24"]);

    const shell = await scene();
    await shell.stage.live(shell.screen, [shell.t, 80, 24]);
    await attachRival(shell.stage, shell.t, 120, 40, { type: true });
    shell.core.emit("restarted", shell.t, shell.core.terminal(shell.t));
    await settlePass(shell.stage);
    expect([shell.screen.state(shell.t), asked(shell.screen, shell.t)]).toEqual(["Live", ["80x24", "80x24"]]);
  });

  it("the program of a new core is told the focus anew", async () => {
    const { core, stage, screen, t } = await scene();
    core.setPaint(t, { body: "\x1b[?1004h" });
    await stage.live(screen, [t, 80, 24]);
    expect(screen.sent(t)).toEqual(["AUTOMATIC_INPUT 1b5b49"]);
    core.stop();
    await stage.settle();
    const next = new FakeHcCore();
    const again = next.spawn().address;
    next.setPaint(again, { body: "\x1b[?1004h" });
    stage.core = next;
    await reconnect(stage, screen);
    expect([again, screen.state(again), screen.sent(again), next.program(again).receivedHex()]).toEqual([t, "Live", ["AUTOMATIC_INPUT 1b5b49"], "1b5b49"]);
  });
});

describe("a repaint changes no terminal's size", () => {
  const alone = async (stage: Stage, core: FakeHcCore, terminal: string) => {
    const seen: string[] = [];
    await rest(stage, () => seen.push(`${traffic(core).attaches}/${core.size(terminal)}/${core.viewers(terminal).length}`));
    return seen;
  };
  const sizes = (view: PaneView) => [view.actual, view.advertised, view.sizedBy];
  const takesBack = async (stage: Stage, core: FakeHcCore, screen: Screen, terminal: string, focusFirst: boolean) => {
    const attaches = screen.attaches.length;
    expect(screen.type("k")).toEqual([{ sent: true }]);
    await stage.settle();
    await rest(stage);
    expect([screen.sent(terminal, SIZE_FRAMES), core.size(terminal), screen.view(terminal).sizedBy, screen.attaches.length - attaches])
      .toEqual([["RESIZE 80x24", ...(focusFirst ? ["FOCUS 1"] : []), "DATA 6b"], "80x24", null, 0]);
  };

  it("the other viewer took the pane's own size and left: nothing is repainted, and the terminal keeps what this attach advertises", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t);
    await rest(stage);
    expect(asked(screen, t)).toEqual(["80x24", "120x40"]);
    rival.resize(80, 24);
    await stage.settle();
    await rest(stage);
    await rival.detach();
    await stage.settle();
    expect([await alone(stage, core, t), asked(screen, t), core.events(t, "size"), core.events(t, "size").includes(`size ${HEADLESS_TEXT}`), screen.sent(t, SIZE_FRAMES), screen.state(t), ...sizes(screen.view(t))])
      .toEqual([Array(10).fill("3/120x40/1"), ["80x24", "120x40"], ["size 80x24", "size 120x40", "size 80x24", "size 120x40"], false, [], "Live", S120, S120, S120]);
    await takesBack(stage, core, screen, t, "version" in options);
  }));

  it("two idle screens, one takes the other's size and leaves: the one left repaints nothing", () => bothCores(async (options) => {
    const { core, stage, screen: a, t } = await scene(options);
    const b = await stage.screen();
    b.panes.focus(t);
    await stage.live(a, [t, 80, 24]);
    await stage.live(b, [t, 120, 40]);
    await rest(stage);
    b.show([t, 80, 24]);
    await rest(stage);
    expect([asked(a, t), asked(b, t), core.size(t)]).toEqual([["80x24", "120x40"], ["120x40", "80x24"], "80x24"]);
    b.show();
    await stage.settle();
    expect([await alone(stage, core, t), asked(a, t), core.events(t, "size"), a.state(t), ...sizes(a.view(t))])
      .toEqual([Array(10).fill("4/120x40/1"), ["80x24", "120x40"], ["size 80x24", "size 120x40", "size 80x24", "size 120x40"], "Live", S120, S120, S120]);
    await takesBack(stage, core, a, t, "version" in options);
  }));

  it("the other viewer resized and left while the pane was under a zoom: nothing waits when the zoom ends", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t);
    await rest(stage);
    expect(asked(screen, t)).toEqual(["80x24", "120x40"]);
    screen.show([t, 80, 24, true]);
    rival.resize(100, 30);
    await stage.settle();
    await stage.advance(2 * REATTACH_SETTLE_MS);
    await rival.detach();
    await stage.settle();
    await stage.advance(2 * REATTACH_SETTLE_MS);
    screen.show([t, 80, 24]);
    expect([await alone(stage, core, t), asked(screen, t), core.events(t, "size"), screen.state(t), ...sizes(screen.view(t))])
      .toEqual([Array(10).fill("3/120x40/1"), ["80x24", "120x40"], ["size 80x24", "size 120x40", "size 100x30", "size 120x40"], "Live", S120, S120, S120]);
    await takesBack(stage, core, screen, t, "version" in options);
  }));

  it("a repaint by the only viewer left puts the terminal back where it was when the repaint was decided", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t);
    screen.faults.holdCloses = true;
    await stage.advance(REATTACH_SETTLE_MS);
    expect([screen.state(t), core.size(t)]).toEqual(["Closing", "120x40"]);
    await rival.detach();
    await stage.settle();
    expect([core.size(t), core.viewers(t).length, ...sizes(screen.view(t))]).toEqual([HEADLESS_TEXT, 0, S120, S80, S120]);
    await releasePass(stage, screen);
    expect([await alone(stage, core, t), asked(screen, t), core.events(t, "size"), screen.state(t), ...sizes(screen.view(t)), screen.sent(t, SIZE_FRAMES)])
      .toEqual([Array(10).fill("3/120x40/1"), ["80x24", "120x40"], ["size 80x24", "size 120x40", `size ${HEADLESS_TEXT}`, "size 120x40"], "Live", S120, S120, S120, []]);
    await takesBack(stage, core, screen, t, "version" in options);
  }));

  it("a window resize by the only viewer passes the terminal through the size nobody chose, and the pane never shows it", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    screen.faults.holdCloses = true;
    screen.show([t, 90, 30]);
    await stage.advance(REATTACH_SETTLE_MS);
    expect([screen.state(t), core.size(t), screen.view(t).actual, screen.view(t).sizedBy]).toEqual(["Closing", HEADLESS_TEXT, S80, S80]);
    await releasePass(stage, screen);
    expect([screen.state(t), asked(screen, t), core.size(t), screen.view(t).sizedBy, core.program(t).sizes.slice(-3)])
      .toEqual(["Live", ["80x24", "90x30"], "90x30", null, ["80x24", HEADLESS_TEXT, "90x30"]]);
    await rest(stage);
    expect(asked(screen, t)).toEqual(["80x24", "90x30"]);
  });

  it("a size event behind the first bytes of an attach is newer than its reply, and the pane takes it", async () => {
    const { core, stage, screen, t } = await scene();
    const rival = await attachRival(stage, t, 120, 40, { settle: false });
    screen.faults.holdReplies = true;
    screen.show([t, 80, 24]);
    await stage.settle();
    expect([screen.state(t), screen.attaches[0]!.reply, screen.attaches[0]!.received.length > 0]).toEqual(["Opening", "120x40", true]);
    rival.resize(100, 30);
    await stage.settle();
    await releasePass(stage, screen);
    expect([screen.state(t), screen.view(t).actual, core.size(t)]).toEqual(["Live", S100, "100x30"]);
    await rest(stage);
    expect([asked(screen, t), screen.emulators.at(-1)!.cols, core.size(t)]).toEqual([["80x24", "100x30"], 100, "100x30"]);
  });

  it("the size a pane's own CLOSE left behind is not advertised when it is heard after the core's answer either", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    await attachRival(stage, t);
    let told = 0;
    screen.hooks.notice = () => {
      if (screen.state(t) !== "Opening" || screen.attaches.length !== 1 || told++ > 0) return;
      screen.panes.notice({ type: "event", epoch: 1, seq: null, event: { type: "size", terminal: t, data: { ...HEADLESS } }, changes: [] });
    };
    await stepPass(stage);
    expect(told).toBeGreaterThan(0);
    expect([screen.state(t), asked(screen, t), core.size(t), ...sizes(screen.view(t))]).toEqual(["Live", ["80x24", "120x40"], "120x40", S120, S120, S120]);
  });
});

describe("a repaint advertises the size the last viewer chose", () => {
  const told = (screen: Screen, terminal: string, data: Record<string, unknown>) =>
    screen.panes.notice({ type: "event", epoch: 1, seq: null, event: { type: "size", terminal, data }, changes: [] });
  const steady = async (stage: Stage, core: FakeHcCore, terminal: string) => {
    const seen: string[] = [];
    await rest(stage, () => seen.push(`${traffic(core).attaches}/${core.size(terminal)}`));
    return seen;
  };
  const inGap = async (options: FakeCoreOptions, resumed: boolean) => {
    const made = await scene(options);
    await made.stage.live(made.screen, [made.t, 80, 24]);
    const rival = await attachRival(made.stage, made.t, 120, 40, { resumed });
    made.screen.faults.holdCloses = true;
    await made.stage.advance(REATTACH_SETTLE_MS);
    expect([made.screen.state(made.t), asked(made.screen, made.t), made.core.size(made.t)]).toEqual(["Closing", ["80x24"], "120x40"]);
    return { ...made, rival };
  };

  it("two idle screens, one window changes twice 150 ms apart: the terminal rests at its last rectangle, whichever screen acts first", () => bothCores(async (options) => {
    for (const order of ["the changing screen fires first", "the repainting screen fires first"]) {
      const core = new FakeHcCore(options);
      const stage = new Stage(core);
      stages.push(stage);
      const t = core.spawn().address;
      const made = [await stage.screen(), await stage.screen()] as const;
      const [b, a] = order === "the changing screen fires first" ? made : [made[1], made[0]];
      a.panes.focus(t);
      b.panes.focus(t);
      await stage.live(a, [t, 80, 24]);
      await stage.live(b, [t, 120, 40]);
      await rest(stage);
      expect([asked(a, t), core.size(t)]).toEqual([["80x24", "120x40"], "120x40"]);
      b.show([t, 100, 30]);
      await stage.advance(REATTACH_SETTLE_MS);
      b.show([t, 110, 35]);
      await stepPass(stage);
      expect([await steady(stage, core, t), core.size(t), core.viewers(t).length, b.view(t).sizedBy, a.view(t).sizedBy, a.view(t).advertised])
        .toEqual([Array(10).fill(`${traffic(core).attaches}/110x35`), "110x35", 2, null, S110, S110]);
      expect([asked(b, t), asked(a, t).at(-1), a.state(t), b.state(t), a.sent(t, SIZE_FRAMES), b.sent(t, SIZE_FRAMES), core.events(t, "size").at(-1)])
        .toEqual([["120x40", "100x30", "110x35"], "110x35", "Live", "Live", [], [], "size 110x35"]);
    }
  }));

  it("an idle viewer attaches again with a new size inside the pane's gap: that size stays", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, true);
    await rivalSwitch(stage, rival, t, 100, 30);
    expect([core.size(t), screen.view(t).actual, screen.view(t).sizedBy]).toEqual(["100x30", S120, S120]);
    await releasePass(stage, screen);
    expect([await steady(stage, core, t), asked(screen, t), core.events(t, "size"), screen.state(t), screen.view(t).sizedBy, screen.view(t).advertised, screen.sent(t, SIZE_FRAMES)])
      .toEqual([Array(10).fill("4/100x30"), ["80x24", "100x30"], ["size 80x24", "size 120x40", `size ${HEADLESS_TEXT}`, "size 100x30"], "Live", S100, S100, []]);
  }));

  it("a viewed size heard inside the gap is not awaited as the repaint's own event: the other viewer taking another size and leaving makes nothing attach again", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, true);
    await rivalSwitch(stage, rival, t, 110, 35);
    screen.release();
    await stage.settle();
    expect([asked(screen, t), core.size(t)]).toEqual([["80x24", "110x35"], "110x35"]);
    await rivalSwitch(stage, rival, t, 100, 30);
    await rival.detach();
    await settlePass(stage);
    expect([await steady(stage, core, t), asked(screen, t), core.viewers(t).length, screen.state(t), screen.sent(t, SIZE_FRAMES), core.events(t, "size").slice(-3)])
      .toEqual([Array(10).fill("5/110x35"), ["80x24", "110x35"], 1, "Live", [], ["size 110x35", "size 100x30", "size 110x35"]]);
  }));

  it("a driving viewer's resize inside the gap stays, and the repaint advertises it", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, false);
    rival.resize(100, 30);
    await stage.settle();
    await releasePass(stage, screen);
    expect([await steady(stage, core, t), asked(screen, t), screen.attaches.at(-1)!.reply, screen.view(t).sizedBy, core.events(t, "size").at(-1)])
      .toEqual([Array(10).fill("3/100x30"), ["80x24", "100x30"], "100x30", S100, "size 100x30"]);
  }));

  it("a viewer that resizes and leaves inside the gap: the terminal ends at the size it chose last", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, false);
    rival.resize(100, 30);
    await rival.detach();
    await stage.settle();
    expect([core.size(t), core.viewers(t).length]).toEqual([HEADLESS_TEXT, 0]);
    await releasePass(stage, screen);
    expect([await steady(stage, core, t), asked(screen, t), core.viewers(t).length, screen.view(t).sizedBy, core.events(t, "size").slice(-3)])
      .toEqual([Array(10).fill("3/100x30"), ["80x24", "100x30"], 1, S100, ["size 100x30", `size ${HEADLESS_TEXT}`, "size 100x30"]]);
    expect(screen.type("k")).toEqual([{ sent: true }]);
    await stage.settle();
    expect([core.size(t), screen.sent(t, [FRAME_RESIZE])]).toEqual(["80x24", ["RESIZE 80x24"]]);
  }));

  it("a size chosen while the repaint was on its way is heard before its reply: the repaint is made again at once, with that size", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t, 120, 40, { resumed: true });
    screen.faults.holdSizes = true;
    await rivalSwitch(stage, rival, t, 100, 30);
    screen.hooks.attach = () => { screen.hooks.attach = undefined; screen.sizes(); };
    await stepPass(stage);
    expect([await steady(stage, core, t), asked(screen, t), core.events(t, "size").slice(-3), screen.view(t).sizedBy, screen.state(t), screen.sent(t, SIZE_FRAMES), screen.did(t)])
      .toEqual([Array(10).fill("5/100x30"), ["80x24", "120x40", "100x30"], ["size 100x30", "size 120x40", "size 100x30"], S100, "Live", [], ["CLOSE", "CLOSE"]]);
  }));

  it("another screen that repainted at the size a repaint is taking back does not make that repaint copy it", () => bothCores(async (options) => {
    const { core, stage, screen, t } = await scene(options);
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t, 120, 40, { resumed: true });
    screen.faults.holdSizes = true;
    await rivalSwitch(stage, rival, t, 100, 30);
    screen.hooks.attach = () => { screen.hooks.attach = undefined; screen.sizes(); screen.faults.holdCloses = true; };
    await stage.advance(REATTACH_SETTLE_MS);
    expect([screen.state(t), asked(screen, t), core.size(t)]).toEqual(["Closing", ["80x24", "120x40"], "100x30"]);
    await attachRival(stage, t, 120, 40, { resumed: true });
    expect(core.size(t)).toBe("120x40");
    await releasePass(stage, screen);
    expect([await steady(stage, core, t), asked(screen, t), screen.view(t).sizedBy, core.events(t, "size").slice(-2)])
      .toEqual([Array(10).fill("6/100x30"), ["80x24", "120x40", "100x30"], S100, ["size 120x40", "size 100x30"]]);
  }));

  it("a repaint that left a terminal nobody viewed hears a newer choice only behind its reply: made again at once", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, true);
    await rival.detach();
    await stage.settle();
    screen.faults.holdSizes = true;
    await rival.attach(t, 100, 30, true);
    await stage.settle();
    screen.release();
    await stage.settle();
    expect([asked(screen, t), core.size(t), screen.state(t)]).toEqual([["80x24", "120x40"], "120x40", "Painting"]);
    screen.sizes();
    await settlePass(stage);
    expect([await steady(stage, core, t), asked(screen, t), screen.view(t).sizedBy, core.events(t, "size").slice(-3)])
      .toEqual([Array(10).fill("5/100x30"), ["80x24", "120x40", "100x30"], S100, ["size 100x30", "size 120x40", "size 100x30"]]);
  }));

  it("a choice newer still, heard behind the repaint's own event before its reply was handed over, is the one the repaint is made again with", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, true);
    await rival.detach();
    await stage.settle();
    screen.faults.holdSizes = true;
    await rival.attach(t, 100, 30, true);
    await stage.settle();
    screen.release();
    screen.faults.holdReplies = true;
    await stage.settle();
    expect([screen.state(t), asked(screen, t), core.size(t), screen.attaches.at(-1)!.received.length > 0]).toEqual(["Opening", ["80x24", "120x40"], "120x40", true]);
    screen.sizes();
    await rivalSwitch(stage, rival, t, 110, 35);
    expect(core.size(t)).toBe("110x35");
    await releasePass(stage, screen);
    expect([await steady(stage, core, t), asked(screen, t), screen.view(t).sizedBy, screen.state(t)])
      .toEqual([Array(10).fill("6/110x35"), ["80x24", "120x40", "110x35"], S110, "Live"]);
  }));

  it("another viewer that comes and goes while a repaint is not shown yet makes nothing happen again", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, true);
    screen.release();
    await stage.settle();
    expect([screen.state(t), asked(screen, t), core.size(t)]).toEqual(["Painting", ["80x24", "120x40"], "120x40"]);
    await rivalSwitch(stage, rival, t, 100, 30);
    await rival.detach();
    await stage.settle();
    expect([core.size(t), core.events(t, "size").slice(-2), asked(screen, t)]).toEqual(["120x40", ["size 100x30", "size 120x40"], ["80x24", "120x40"]]);
    await stage.pass();
    expect([await steady(stage, core, t), asked(screen, t), screen.state(t), core.viewers(t).length]).toEqual([Array(10).fill("4/120x40"), ["80x24", "120x40"], "Live", 1]);
  }));

  it("the one order left open: a choice overtaken by the reply of a repaint that left beside another viewer is not seen", async () => {
    const { core, stage, screen, t } = await scene();
    await stage.live(screen, [t, 80, 24]);
    const rival = await attachRival(stage, t, 120, 40, { resumed: true });
    screen.faults.holdSizes = true;
    await rivalSwitch(stage, rival, t, 100, 30);
    await stage.advance(REATTACH_SETTLE_MS);
    screen.sizes();
    await settlePass(stage);
    expect([await steady(stage, core, t), asked(screen, t), core.viewers(t).map((v) => `${v.cols}x${v.rows}`)])
      .toEqual([Array(10).fill("4/120x40"), ["80x24", "120x40"], ["100x30", "120x40"]]);
    rival.type("x");
    await stage.settle();
    await rest(stage);
    expect([core.size(t), asked(screen, t).at(-1)]).toEqual(["100x30", "100x30"]);
  });

  it("the size of a terminal nobody views is not chosen when it is heard behind a lone repaint's reply", () => bothCores(async (options) => {
    const { core, stage, screen, t, rival } = await inGap(options, false);
    screen.faults.holdSizes = true;
    await rival.detach();
    await stage.settle();
    screen.release();
    await stage.settle();
    expect([asked(screen, t), core.size(t), screen.state(t)]).toEqual([["80x24", "120x40"], "120x40", "Painting"]);
    screen.sizes();
    await settlePass(stage);
    expect([await steady(stage, core, t), asked(screen, t), screen.view(t).actual, screen.view(t).sizedBy, core.viewers(t).length])
      .toEqual([Array(10).fill("3/120x40"), ["80x24", "120x40"], S120, S120, 1]);
  }));

  it("a viewer that really chose 200x120 is followed on a shown attach and beside a driver; an idle one inside the gap cannot be told from nobody", async () => {
    const shown = await scene();
    await shown.stage.live(shown.screen, [shown.t, 80, 24]);
    await attachRival(shown.stage, shown.t, HEADLESS.cols, HEADLESS.rows);
    await rest(shown.stage);
    expect([asked(shown.screen, shown.t), shown.core.size(shown.t), shown.screen.view(shown.t).sizedBy, shown.screen.state(shown.t)])
      .toEqual([["80x24", HEADLESS_TEXT], HEADLESS_TEXT, { ...HEADLESS }, "Live"]);

    const driven = await inGap({}, false);
    driven.rival.resize(HEADLESS.cols, HEADLESS.rows);
    await driven.stage.settle();
    await releasePass(driven.stage, driven.screen);
    expect([await steady(driven.stage, driven.core, driven.t), asked(driven.screen, driven.t), driven.screen.attaches.at(-1)!.reply, driven.screen.view(driven.t).sizedBy])
      .toEqual([Array(10).fill(`3/${HEADLESS_TEXT}`), ["80x24", "120x40"], HEADLESS_TEXT, { ...HEADLESS }]);

    const idle = await inGap({}, true);
    await rivalSwitch(idle.stage, idle.rival, idle.t, HEADLESS.cols, HEADLESS.rows);
    expect([idle.core.size(idle.t), idle.core.viewers(idle.t).length]).toEqual([HEADLESS_TEXT, 1]);
    await releasePass(idle.stage, idle.screen);
    expect([await steady(idle.stage, idle.core, idle.t), asked(idle.screen, idle.t), idle.core.viewers(idle.t).map((v) => `${v.cols}x${v.rows}`)])
      .toEqual([Array(10).fill("4/120x40"), ["80x24", "120x40"], [HEADLESS_TEXT, "120x40"]]);
  });

  it("a size event that names no size is ignored inside the gap, and a size no emulator takes fails the pane until the size comes back", async () => {
    const { core, stage, screen, t, rival } = await inGap({}, false);
    for (const data of [{ cols: 0, rows: 0 }, { cols: 100.5, rows: 30 }, { cols: "100", rows: "30" }, { cols: -5, rows: 30 }, { rows: 30 }, {}]) told(screen, t, data);
    await releasePass(stage, screen);
    expect([asked(screen, t), core.size(t), screen.state(t)]).toEqual([["80x24", "120x40"], "120x40", "Live"]);
    rival.resize(110, 35);
    await stage.settle();
    screen.faults.holdCloses = true;
    await stage.advance(REATTACH_SETTLE_MS);
    rival.resize(1200, 50);
    await stage.settle();
    screen.release();
    await stage.settle();
    expect([screen.state(t), asked(screen, t), core.size(t)]).toEqual(["Failed(size)", ["80x24", "120x40"], "1200x50"]);
    rival.resize(120, 40);
    await settlePass(stage);
    expect([screen.state(t), asked(screen, t), core.size(t), screen.view(t).sizedBy]).toEqual(["Live", ["80x24", "120x40", "80x24"], "120x40", S120]);
  });

  it("a size heard inside the gap is not owed to a pane shown again, to a new line or to a new core", async () => {
    const again = await inGap({}, true);
    await rivalSwitch(again.stage, again.rival, again.t, 100, 30);
    again.screen.show();
    again.screen.show([again.t, 80, 24]);
    await releasePass(again.stage, again.screen);
    expect([asked(again.screen, again.t), again.core.size(again.t), again.screen.view(again.t).sizedBy]).toEqual([["80x24", "80x24"], "80x24", null]);

    const lost = await inGap({}, false);
    lost.rival.resize(100, 30);
    lost.core.restart();
    await lost.stage.settle();
    await reconnect(lost.stage, lost.screen);
    expect([lost.screen.state(lost.t), asked(lost.screen, lost.t), lost.core.size(lost.t)]).toEqual(["Live", ["80x24", "80x24"], "80x24"]);
    const other = await attachRival(lost.stage, lost.t);
    lost.screen.faults.holdCloses = true;
    await lost.stage.advance(REATTACH_SETTLE_MS);
    other.resize(100, 30);
    await lost.stage.settle();
    lost.core.restart();
    await lost.stage.settle();
    await reconnect(lost.stage, lost.screen);
    expect([lost.screen.state(lost.t), asked(lost.screen, lost.t), lost.core.size(lost.t), lost.screen.sent(lost.t, SIZE_FRAMES)])
      .toEqual(["Live", ["80x24", "80x24", "80x24"], "80x24", []]);

    const stopped = await inGap({}, false);
    stopped.rival.resize(100, 30);
    await stopped.stage.settle();
    stopped.core.stop();
    await stopped.stage.settle();
    const next = new FakeHcCore();
    expect(next.spawn().address).toBe(stopped.t);
    stopped.stage.core = next;
    await reconnect(stopped.stage, stopped.screen);
    expect([stopped.screen.state(stopped.t), asked(stopped.screen, stopped.t).at(-1), next.size(stopped.t), stopped.screen.view(stopped.t).sizedBy])
      .toEqual(["Live", "80x24", "80x24", null]);
  });
});

describe("three screens on one terminal: what holds when two of them repaint in one turn", () => {
  const three = async (options: FakeCoreOptions, order: string) => {
    const core = new FakeHcCore(options);
    const stage = new Stage(core);
    stages.push(stage);
    const t = core.spawn().address;
    const made = new Map<string, Screen>();
    for (const name of order) made.set(name, await stage.screen());
    const [a, b, c] = ["A", "B", "C"].map((name) => made.get(name)!) as [Screen, Screen, Screen];
    for (const screen of [a, b, c]) screen.panes.focus(t);
    await stage.live(a, [t, 80, 24]);
    await stage.live(b, [t, 110, 35]);
    await stage.live(c, [t, 90, 28]);
    await stage.advance(1);
    a.type("f");
    a.show([t, 100, 30]);
    await stage.settle();
    await stage.advance(REATTACH_SETTLE_MS);
    for (let step = 0; step < 12; step++) await stepPass(stage);
    return { core, stage, t, a, b, c };
  };
  const rectangles = { A: "100x30", B: "110x35", C: "90x28" } as const;
  const owner = (size: string) => Object.entries(rectangles).find(([, rect]) => rect === size)?.[0] ?? "nobody";

  it.each([["ACB", "110x35"], ["CAB", "100x30"], ["CBA", "100x30"]] as const)(
    "fired %s: the terminal rests at its rectangle %s, never at the size of a terminal nobody views; the wire stays as it is; each screen's next key gives its rectangle back",
    (order, rests) => bothCores(async (options) => {
      expect(owner(rests)).not.toBe("nobody");
      const { core, stage, t, a, b, c } = await three(options, order);
      expect([core.size(t), core.viewers(t).length]).toEqual([rests, 3]);
      expect([a, b, c].flatMap((s) => asked(s, t))).not.toContain(HEADLESS_TEXT);
      expect(core.events(t, "size")).toContain(`size ${HEADLESS_TEXT}`);
      const wire = () => `${traffic(core).attaches} attaches, ${traffic(core).closes} CLOSE, ${traffic(core).sizes} size events, the terminal ${core.size(t)}`;
      const still = wire();
      for (let step = 0; step < 50; step++) { await stepPass(stage); expect(wire()).toBe(still); }
      expect([a.sent(t, SIZE_FRAMES).filter((f) => f !== "FOCUS 1"), b.sent(t, SIZE_FRAMES), c.sent(t, SIZE_FRAMES), [a, b, c].map((s) => s.state(t))])
        .toEqual([["DATA 66"], [], [], ["Live", "Live", "Live"]]);
      for (const [name, screen] of [["C", c], ["B", b], ["A", a]] as const) {
        const before = screen.sent(t, SIZE_FRAMES).length;
        const view = screen.view(t);
        const resize = view.advertised && view.advertised.cols === view.wanted.cols && view.advertised.rows === view.wanted.rows ? [] : [`RESIZE ${rectangles[name]}`];
        expect(screen.type("k")).toEqual([{ sent: true }]);
        await stage.settle();
        expect([screen.sent(t, SIZE_FRAMES).slice(before).filter((f) => f !== "FOCUS 1"), core.size(t)]).toEqual([[...resize, "DATA 6b"], rectangles[name]]);
      }
    }),
  );
});

describe("the size rules as values", () => {
  const UNVIEWED = HEADLESS;
  const at = (size: PaneSize) => reattachDue(size);
  const attached = (wanted: { cols: number; rows: number }, actual = wanted) => replied(attachSent(newPaneSize(wanted), wanted), actual);
  const [A, B, C] = [S80, S120, S100];

  it("an attach reply alone makes nothing wait, whatever size it reports", () => {
    expect([at(attached(A)), at(attached(A, B)), sizedBy(attached(A, B))]).toEqual([null, null, B]);
  });

  it("a changed rectangle waits from its last change and attaches with the rectangle", () => {
    const first = rectangleChanged(attached(A), C, 1000);
    const last = rectangleChanged(first, B, 1100);
    expect([at(first), at(last), attachSize(last), at(rectangleChanged(last, A, 1200)), rectangleChanged(last, B, 5000)])
      .toEqual([1000 + RESIZE_SETTLE_MS, 1100 + RESIZE_SETTLE_MS, B, null, last]);
  });

  it("another viewer's size event waits from the last one and repaints at the terminal's own size", () => {
    const one = sizeTold(attached(A), B, 2000);
    const two = sizeTold(one, C, 2100);
    const repainted = replied(attachSent(two, C), C);
    expect([at(one), at(two), attachSize(two), attachSize(attached(A, B)), at(sizeTold(two, A, 2200)), at(repainted), repainted.advertised, sizedBy(repainted)])
      .toEqual([2150, 2250, C, A, null, null, C, C]);
  });

  it("nothing is repainted when the terminal comes to the size this attach advertises", () => {
    const repainted = replied(attachSent(sizeTold(attached(A), B, 1000), B), B);
    const back = sizeTold(sizeTold(repainted, A, 2000), B, 3000);
    const away = sizeTold(repainted, C, 4000);
    expect([at(back), back.foreignAt, back.actual, sizedBy(back), at(away), attachSize(away), at(sizeTold(away, B, 4050))])
      .toEqual([null, null, B, B, 4150, C, null]);
  });

  it("both causes at once make one attach, with the rectangle; the take ends the wait", () => {
    const both = rectangleChanged(sizeTold(attached(A), B, 3000), C, 3050);
    const taken = took(both);
    expect([at(both), attachSize(both), taken.advertised, at(taken), at(sizeTold(taken, C, 3060)), at(sizeTold(taken, B, 3070))])
      .toEqual([3200, C, C, null, null, 3220]);
  });

  it("what was told, cancelled or ended no longer waits", () => {
    const flickered = rectangleChanged(rectangleChanged(attached(A), C, 1000), A, 1050);
    const repainted = replied(attachSent(sizeTold(flickered, B, 2000), B), B);
    const taken = took(rectangleChanged(attached(A), C, 1000));
    const afterTake = replied(attachSent(sizeTold(taken, B, 6000), B), B);
    const undone = sizeTold(sizeTold(repainted, C, 7000), A, 7050);
    const matched = rectangleChanged(sizeTold(attached(A), B, 1000), B, 1020);
    const ended = detached(rectangleChanged(sizeTold(attached(A), B, 1000), C, 1010));
    expect([at(flickered), flickered.ownAt, at(repainted), repainted.ownAt, taken.ownAt, at(sizeTold(taken, B, 6000)), at(afterTake)])
      .toEqual([null, null, null, null, null, 6150, null]);
    expect([undone.foreignAt, at(undone), at(rectangleChanged(undone, B, 9000)), at(matched), matched.foreignAt])
      .toEqual([null, null, null, 1020 + RESIZE_SETTLE_MS, null]);
    expect([ended.ownAt, ended.foreignAt, ended.advertised, at(ended), attachSize(ended), at(rectangleChanged(ended, A, 2000))])
      .toEqual([null, null, null, null, C, null]);
  });

  it("a repaint advertises the last size heard while somebody viewed the terminal, never the size of a terminal nobody views", () => {
    const decided = sizeTold(attached(A), B, 1000);
    const alone = sizeHeard(decided, UNVIEWED, 1100, "none");
    const gap = sizeHeard(alone, C, 1110, "none");
    const own = replied(sizeHeard(attachSent(rectangleChanged(attached(A), C, 1000), C), B, 1100, "sent"), C);
    expect([attachSize(decided), attachSize(alone), attachSize(gap), gap.actual, sizedBy(gap), alone.chosen, attachSize(sizeTold(attached(A), UNVIEWED, 1000)), own.chosen, overtaken(own, C), at(own), detached(gap).chosen, attachSize(detached(gap))])
      .toEqual([B, B, C, B, B, B, UNVIEWED, C, false, null, null, A]);
  });

  it("a repaint whose own size took the terminal from a newer choice is owed again at once, with that choice", () => {
    const sent = attachSent(sizeTold(attached(A), B, 1000), B);
    const answered = replied(sizeHeard(sent, C, 1200, "sent"), B);
    expect([at(answered), answered.chosen, sizedBy(answered), overtaken(answered, B), overtaken(answered, C)]).toEqual([null, C, B, true, false]);
    for (const t of [sizeHeard(answered, B, 1210, "unshown"), sizeTold(answered, B, 1210)]) expect([t.actual, attachSize(t), at(t), overtaken(t, B)]).toEqual([B, C, 1360, false]);
    const back = sizeHeard(sizeHeard(sizeTold(answered, B, 1210), UNVIEWED, 1215, "none"), B, 1220, "none");
    expect([attachSize(back), attachSize(sizeHeard(back, A, 1230, "none")), attachSent(back, C).again]).toEqual([C, A, false]);
    const same = sizeHeard(sizeHeard(sent, C, 1200, "sent"), B, 1201, "sent");
    expect([same.chosen, same.echo, at(same), overtaken(replied(same, B), B)]).toEqual([B, false, null, false]);
    const lone = attachSent(sizeHeard(sizeTold(attached(A), B, 1000), UNVIEWED, 1100, "none"), B);
    const late = sizeHeard(replied(lone, B), C, 1205, "unshown");
    const echoed = sizeHeard(replied(lone, B), B, 1210, "unshown");
    const beside = sizeHeard(replied(sent, B), C, 1205, "unshown");
    const unviewed = sizeHeard(replied(sent, B), UNVIEWED, 1205, "unshown");
    const led = replied(sizeHeard(sent, C, 1200, "sent"), C);
    expect([late.actual, overtaken(late, B), attachSize(sizeHeard(late, B, 1210, "unshown"))]).toEqual([C, true, C]);
    expect([overtaken(replied(lone, B), B), at(echoed), echoed.echo, overtaken(sizeHeard(echoed, C, 1300, "unshown"), B)]).toEqual([false, null, false, false]);
    expect([overtaken(beside, B), attachSize(beside), at(sizeHeard(beside, B, 1210, "unshown"))]).toEqual([false, C, null]);
    expect([unviewed.actual, attachSize(unviewed), unviewed.echo, at(sizeHeard(unviewed, B, 1210, "unshown"))]).toEqual([UNVIEWED, B, true, null]);
    expect([led.chosen, led.echo, overtaken(led, B)]).toEqual([C, false, false]);
    expect(attachSent(sizeHeard(sizeTold(attached(A), UNVIEWED, 1000), UNVIEWED, 1100, "none"), UNVIEWED).echo).toBe(false);
    expect([overtaken(sizeTold(attached(A), B, 1000), A), attachSize(sizeHeard(sizeTold(replied(attachSent(sizeTold(attached(A), B, 1000), B), B), C, 2000), B, 2100, "none"))]).toEqual([false, B]);
    expect([took(lone).echo, took(lone).repaint, detached(lone).echo, detached(lone).repaint, reattaching(replied(lone, B)).echo]).toEqual([false, false, false, false, false]);
    const next = replied(attachSent(reattaching(sizeTold(replied(lone, B), C, 2000)), C), C);
    expect([next.echo, overtaken(sizeHeard(next, A, 2300, "unshown"), C)]).toEqual([false, false]);
  });

  it("a clipped pane shows the part of the real grid that holds the cursor", () => {
    expect([clipTop(0, 40, 24), clipTop(23, 40, 24), clipTop(24, 40, 24), clipTop(39, 40, 24), clipTop(5, 10, 24)]).toEqual([0, 0, 1, 16, 0]);
  });
});
