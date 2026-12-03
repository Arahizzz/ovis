import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAME_CLOSE, FRAME_CREDIT, FRAME_DATA } from "../../server/herdr-core/connection.ts";
import { CREDIT_WINDOW, type FakeCoreOptions, FakeHcCore, FEATURES_0_1_17 } from "../../server/herdr-core/core.fake.ts";
import { createEmulator } from "../emulator/ghostty.ts";
import { PAINT_QUIET_MS, PANE_REOPEN_LIMIT, REATTACH_SETTLE_MS } from "../model/deadlines.ts";
import { PASS_BUDGET, picture, type Screen, Stage } from "../testing/pane-harness.ts";
import type { InputResult } from "./pane.ts";

const stages: Stage[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const stage of stages.splice(0)) await stage.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function scene(options: FakeCoreOptions & { terminals?: number } = {}) {
  const core = new FakeHcCore(options);
  const stage = new Stage(core);
  stages.push(stage);
  const terminals = Array.from({ length: options.terminals ?? 1 }, () => core.spawn().address);
  const screen = await stage.screen();
  screen.panes.focus(terminals[0]!);
  return { core, stage, screen, t: terminals[0]!, terminals };
}

async function livePane(options: FakeCoreOptions & { terminals?: number } = {}) {
  const ctx = await scene(options);
  await ctx.stage.live(ctx.screen, [ctx.t, 80, 24]);
  return ctx;
}

const OLD = { version: "0.1.17", features: FEATURES_0_1_17 } as const;
const sentOf = (results: InputResult[]) => results.map((result) => result.sent);
const noticesOf = (results: InputResult[]) => results.filter((result) => !result.sent && result.notice).length;
const attachesOf = (core: FakeHcCore, terminal: string) => core.calls().filter((call) => call.method === "terminal.attach" && call.params["terminal"] === terminal).map((call) => call.params);
const dataBytes = (core: FakeHcCore, terminal: string) => core.log.reduce((sum, entry) => sum + (entry.what === "frame" && entry.from === "core" && entry.kind === FRAME_DATA && entry.terminal === terminal ? entry.payload.length : 0), 0);

async function settlePass(stage: Stage, passes = 1): Promise<void> {
  await stage.settle();
  for (let i = 0; i < passes; i++) await stage.pass();
}

async function release(stage: Stage, screen: Screen, passes = 0): Promise<void> {
  screen.release();
  await settlePass(stage, passes);
}

async function reconnect(stage: Stage, screen: Screen): Promise<void> {
  const state = screen.link.state;
  if (state.kind !== "Offline" || state.retryAt === null) throw new Error(`the link is ${state.kind}, not waiting to retry`);
  await stage.advance(state.retryAt - stage.clock.now);
}

function reopen(screen: Screen, t: string, cols = 80, rows = 24): void {
  screen.show();
  screen.show([t, cols, rows]);
}

function modes(screen: Screen, terminal: string) {
  const read = screen.view(terminal).emulator!.modes();
  if (!read.ok) throw new Error(read.error.kind);
  return read.value;
}

describe("the pane attach machine", () => {
  it("attach params", async () => {
    const { core, stage, screen, terminals: [a, b] } = await scene({ terminals: 2 });
    await stage.live(screen, [a!, 80, 24], [b!, 100, 30]);
    screen.show([a!, 90, 28], [b!, 100, 30]);
    await stage.advance(REATTACH_SETTLE_MS);
    await stage.rival().attach(b!, 120, 40);
    await stage.settle();
    await stage.advance(REATTACH_SETTLE_MS);
    expect(attachesOf(core, a!)).toEqual([
      { terminal: a, cols: 80, rows: 24, history: 2000, resumed: true },
      { terminal: a, cols: 90, rows: 28, history: 2000, resumed: true },
    ]);
    expect(attachesOf(core, b!).filter((params) => params["resumed"] === true)).toEqual([
      { terminal: b, cols: 100, rows: 30, history: 2000, resumed: true },
      { terminal: b, cols: 120, rows: 40, history: 2000, resumed: true },
    ]);
  });

  it("paint by position", async () => {
    const { core, stage, screen, terminals: [t, cut] } = await scene({ terminals: 2 });
    core.setPaint(t!, { body: "x".repeat(CREDIT_WINDOW + 5000), after: "$ " });
    screen.show([t!, 80, 24]);
    await stage.settle();
    expect([screen.state(t!), screen.view(t!).ready, screen.type("a")]).toEqual(["Painting", false, [{ sent: false, code: "painting", notice: true }]]);
    await stage.pass();
    expect([screen.state(t!), screen.view(t!).ready, screen.type("b")]).toEqual(["Painting", true, [{ sent: false, code: "painting", notice: false }]]);
    await stage.pass();
    expect([screen.state(t!), screen.type("c"), screen.sent(t!)]).toEqual(["Live", [{ sent: true }], ["DATA 63"]]);

    core.setPaint(cut!, { body: "y".repeat(16 * 1024 - 1 - 4 - 3) });
    screen.show([t!, 80, 24], [cut!, 80, 24]);
    await stage.settle();
    expect([core.dataTo(cut!).map((frame) => frame.slice(-3)), screen.state(cut!), screen.view(cut!).ready]).toEqual([["\x1b[?", "01l"], "Painting", true]);
  });

  it("paint quiet fallback", async () => {
    const { stage, screen, t } = await scene();
    screen.faults.stripMark = true;
    screen.show([t, 80, 24]);
    await stage.settle();
    await stage.advance(PAINT_QUIET_MS * 5);
    expect([screen.state(t), screen.view(t).ready, screen.panes.deadlines().has("paint")]).toEqual(["Painting", false, false]);
    await stage.pass();
    await stage.advance(PAINT_QUIET_MS - 1);
    expect([screen.state(t), screen.view(t).ready, screen.panes.deadlines().get("paint")]).toEqual(["Painting", false, stage.clock.now + 1]);
    await stage.advance(1);
    expect([screen.state(t), screen.view(t).ready]).toEqual(["Painting", true]);
    await stage.pass();
    expect([screen.state(t), screen.type("a")]).toEqual(["Live", [{ sent: true }]]);
  });

  it("read before live, handled after", async () => {
    const { stage, screen, t } = await scene();
    screen.show([t, 80, 24]);
    await stage.settle();
    const read = screen.stamp();
    await stage.advance(1);
    await stage.pass();
    expect([screen.state(t), screen.key("ESCAPE", {}, read), screen.type("a", read), screen.sent(t)])
      .toEqual(["Live", { sent: false, code: "early", notice: true }, [{ sent: false, code: "early", notice: false }], []]);
    expect([screen.type("b"), screen.sent(t)]).toEqual([[{ sent: true }], ["DATA 62"]]);
  });

  it("failed open then retry", async () => {
    const { core, stage, screen, t } = await scene();
    screen.faults.attach = { reject: "unavailable" };
    screen.show([t, 80, 24]);
    expect([screen.state(t), screen.type("a")]).toEqual(["Opening", [{ sent: false, code: "opening", notice: true }]]);
    await stage.settle();
    expect([screen.state(t), screen.type("b")]).toEqual(["Waiting(lost)", [{ sent: false, code: "lost", notice: true }]]);
    core.lose(t);
    core.restartTerminal(t);
    await settlePass(stage);
    expect([screen.state(t), screen.sent(t), core.program(t).receivedHex()]).toEqual(["Live", [], ""]);
    expect([screen.type("c"), core.program(t).receivedHex()]).toEqual([[{ sent: true }], "63"]);
  });

  it("down means refused", async () => {
    const folder = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "ovis-pn-"));
    folders.push(folder);
    const core = new FakeHcCore();
    const stage = new Stage(core);
    stages.push(stage);
    const t = core.spawn().address;
    const server = await core.listen(join(folder, "c.sock"));
    try {
      const screen = await stage.screen({ socket: join(folder, "c.sock") });
      screen.panes.focus(t);
      await stage.live(screen, [t, 80, 24]);
      core.program(t).output("\x1b[?1000h\x1b[?1006h");
      await stage.settle();
      core.restart();
      await stage.settle();
      expect([screen.link.state.kind, screen.state(t)]).toEqual(["Offline", "Waiting(offline)"]);
      const refused = [...screen.type("ls"), screen.key("ENTER"), screen.paste("rm -rf scratch\n"), screen.mouse("press", 3, 3)];
      expect([sentOf(refused), refused.map((r) => !r.sent && r.code), noticesOf(refused)]).toEqual([Array(5).fill(false), Array(5).fill("offline"), 1]);
      await reconnect(stage, screen);
      await stage.pass();
      expect([screen.link.state, screen.state(t), core.sentOn(t, { kinds: [FRAME_DATA] }), core.program(t).receivedHex()])
        .toEqual([{ kind: "Online", epoch: 2 }, "Live", [], ""]);
      expect(screen.type("k")).toEqual([{ sent: true }]);
      await stage.settle();
      expect(core.sentOn(t, { kinds: [FRAME_DATA] })).toEqual(["DATA 6b"]);
    } finally {
      await server.close();
    }

    const old = await livePane();
    old.core.stop();
    await old.stage.settle();
    expect([old.screen.link.state.kind, old.screen.state(old.t), sentOf([...old.screen.type("make deploy"), old.screen.key("ENTER")])])
      .toEqual(["Offline", "Waiting(offline)", Array(12).fill(false)]);
    const next = new FakeHcCore();
    const reused = next.spawn().address;
    old.stage.core = next;
    await reconnect(old.stage, old.screen);
    await old.stage.pass();
    expect([reused, old.screen.link.state, old.screen.state(old.t), old.core.program(old.t).receivedHex(), next.program(reused).receivedHex(), next.sentOn(reused)])
      .toEqual([old.t, { kind: "Online", epoch: 2 }, "Live", "", "", []]);
  });

  it("stale generation", async () => {
    const { stage, screen, t } = await scene();
    screen.faults.holdReplies = true;
    screen.show([t, 80, 24]);
    await stage.settle();
    expect([screen.state(t), screen.attaches[0]!.receivedBytes > 0]).toEqual(["Opening", true]);
    reopen(screen, t);
    expect([screen.state(t), screen.attaches.length]).toEqual(["Closing", 1]);
    await release(stage, screen, 1);
    expect(screen.state(t)).toBe("Live");
    const [first, second] = screen.attaches;
    expect(screen.calls.filter((call) => call.attach === first).map((call) => call.text)).toEqual(["CLOSE"]);
    expect(screen.emulators.map((r) => [r.writtenBytes > 0, r.disposed])).toEqual([[false, true], [true, false]]);
    expect(Buffer.concat(screen.emulators[1]!.written).equals(Buffer.concat(second!.received))).toBe(true);
  });

  it("close before attach", async () => {
    const { stage, screen, t } = await livePane();
    const heardWhenAsked: boolean[] = [];
    screen.hooks.attach = () => heardWhenAsked.push(screen.attaches.at(-2)!.closeHeard);
    reopen(screen, t);
    expect([screen.state(t), screen.attaches.length]).toEqual(["Closing", 1]);
    await stage.settle();
    expect([heardWhenAsked, screen.did(t)]).toEqual([[true], ["CLOSE"]]);
    await stage.pass();
    expect(screen.state(t)).toBe("Live");

    screen.faults.holdCloses = true;
    screen.show([t, 90, 28]);
    await stage.advance(REATTACH_SETTLE_MS + 10_000);
    expect([screen.state(t), screen.attaches.length]).toEqual(["Closing", 2]);
    await release(stage, screen, 1);
    expect([screen.state(t), screen.attaches.length, screen.asked(t).at(-1)]).toEqual(["Live", 3, { terminal: t, cols: 90, rows: 28, history: 2000, resumed: true }]);
    screen.faults.holdCloses = true;
    reopen(screen, t, 90, 28);
    await stage.advance(10_000);
    expect([screen.state(t), screen.attaches.length]).toEqual(["Closing", 3]);
    await release(stage, screen);
    expect([screen.attaches.length, heardWhenAsked]).toEqual([4, [true, true, true]]);
  });

  it("credit", async () => {
    const { core, stage, screen, t } = await livePane();
    core.program(t).output("a line of output\r\n".repeat(70_000));
    await stage.settle();
    const within: boolean[] = [];
    for (let before = -1; before !== core.credited(t);) {
      before = core.credited(t);
      await stage.pass({ budget: 100_000 });
      within.push(core.credited(t) <= dataBytes(core, t) && screen.view(t).owed === screen.attaches[0]!.receivedBytes - core.credited(t));
    }
    expect(dataBytes(core, t)).toBeGreaterThan(1_190_000);
    expect([core.credited(t), screen.view(t).owed, within.length > 5, within.every(Boolean)]).toEqual([dataBytes(core, t), 0, true, true]);
    core.program(t).output("z".repeat(50_000));
    await stage.settle();
    expect(screen.view(t).owed).toBe(50_000);
    screen.faults.holdCloses = true;
    screen.show();
    expect(screen.panes.credit(t, PASS_BUDGET)).toBe(0);
    await stage.pass();
    expect(screen.calls.slice(screen.calls.findIndex((call) => call.op === "close")).map((call) => call.text)).toEqual(["CLOSE"]);
    await release(stage, screen);
    const frames = core.log.flatMap((entry) => entry.what === "frame" && entry.from === "viewer" ? [entry] : []);
    const closed = frames.findIndex((entry) => entry.kind === FRAME_CLOSE && entry.terminal === t);
    expect(closed).toBeGreaterThan(-1);
    expect(frames.slice(closed + 1).filter((entry) => entry.channel === frames[closed]!.channel && entry.kind === FRAME_CREDIT)).toEqual([]);
    expect(core.credited(t)).toBeLessThan(dataBytes(core, t));
  });

  it("replies", async () => {
    const confirmed = await scene();
    confirmed.core.setPaint(confirmed.t, { body: "\x1b[5n" });
    confirmed.screen.show([confirmed.t, 80, 24]);
    await confirmed.stage.settle();
    expect(confirmed.screen.emulators[0]!.replies.map((reply) => Buffer.from(reply).toString("latin1"))).toEqual(["\x1b[0n"]);
    await confirmed.stage.pass();
    expect([confirmed.screen.state(confirmed.t), confirmed.screen.sent(confirmed.t)]).toEqual(["Live", []]);
    confirmed.core.program(confirmed.t).output("\x1b[5n");
    await confirmed.stage.settle();
    expect(confirmed.screen.sent(confirmed.t)).toEqual(["AUTOMATIC_INPUT 1b5b306e"]);

    const { core, stage, screen, terminals: [driven, other] } = await scene({ ...OLD, terminals: 2 });
    await stage.live(screen, [driven!, 80, 24], [other!, 80, 24]);
    for (const id of [driven!, other!]) core.program(id).output("\x1b[5n");
    await stage.settle();
    expect([screen.sent(driven!), screen.sent(other!)]).toEqual([[], []]);
    screen.type("x");
    for (const id of [driven!, other!]) core.program(id).output("\x1b[5n");
    await stage.settle();
    expect([screen.sent(driven!), screen.sent(other!)]).toEqual([["FOCUS 1", "DATA 78", "DATA 1b5b306e"], []]);
  });

  it("lost then restarted", async () => {
    const { core, stage, screen, t } = await livePane();
    core.program(t).output("\x1b[?2004h");
    await stage.settle();
    expect(modes(screen, t).bracketedPaste).toBe(true);
    core.emit("lost", t, { exit_code: null, finished_ms: null, reason: "signaled", signal: 9 });
    await stage.settle();
    expect([screen.state(t), screen.attaches[0]!.closeHeard, screen.type("a")]).toEqual(["Waiting(lost)", false, [{ sent: false, code: "lost", notice: true }]]);
    core.lose(t);
    await stage.settle();
    expect([screen.state(t), screen.attaches.length, screen.attaches[0]!.closeHeard]).toEqual(["Waiting(lost)", 1, true]);
    const docs = core.calls().filter(({ method }) => method === "doc.get").length;
    core.missed();
    await stage.settle();
    expect([core.calls().filter(({ method }) => method === "doc.get").slice(docs).map(({ params }) => params["name"]), screen.state(t), screen.attaches.length])
      .toEqual([["herdr-app", "ovis-layout"], "Waiting(lost)", 1]);
    expect(screen.type("b")).toMatchObject([{ sent: false, code: "lost" }]);
    core.restartTerminal(t);
    await settlePass(stage);
    expect([screen.state(t), screen.attaches.length, modes(screen, t).bracketedPaste, screen.emulators.length, screen.emulators[0]!.disposed, screen.sent(t)])
      .toEqual(["Live", 2, false, 2, true, []]);
  });

  it("finished drains", async () => {
    const { core, stage, screen, t } = await livePane();
    core.emit("finished", t, { exit_code: 3, finished_ms: 1, reason: "exited", signal: null });
    await stage.settle();
    expect([screen.state(t), screen.type("a")]).toEqual(["Ended(exited 3)", [{ sent: false, code: "ended", notice: true }]]);
    core.program(t).output(`${"more\r\n".repeat(60_000)}last words`);
    await stage.settle();
    for (let before = -1; before !== core.credited(t);) { before = core.credited(t); await stage.pass(); }
    expect([picture(screen.view(t).emulator!).join("\n").includes("last words"), core.credited(t)]).toEqual([true, dataBytes(core, t)]);
    core.program(t).exit(3);
    await stage.settle();
    expect([screen.state(t), screen.attaches[0]!.closeHeard, screen.did(t), picture(screen.view(t).emulator!).join("\n").includes("last words")])
      .toEqual(["Ended(exited 3)", true, [], true]);
  });

  it("typed before live, read after", async () => {
    const { stage, screen, t } = await scene();
    screen.show([t, 80, 24]);
    await stage.settle();
    expect([screen.state(t), screen.view(t).ready]).toEqual(["Painting", true]);
    let read = 0;
    const drained: InputResult[] = [];
    screen.pass({ drain: () => { read = screen.stamp(); drained.push(...screen.type("ls", read), screen.key("ENTER", {}, read)); } });
    expect([screen.state(t), sentOf(drained), noticesOf(drained)]).toEqual(["Live", [false, false, false], 1]);
    expect(screen.key("ESCAPE", {}, read)).toMatchObject({ sent: false, code: "early" });
    expect([screen.sent(t), screen.type("x"), screen.sent(t)]).toEqual([[], [{ sent: true }], ["DATA 78"]]);
  });
});

describe("the pane attach machine under hostile conditions", () => {
  it("every other answer to an attach is a state with a code", async () => {
    const { stage, screen, terminals } = await scene({ terminals: 5 });
    const shown: [string, number, number][] = [];
    const states: string[] = [];
    for (const [at, kind] of ["finished", "timeout", "closed", "blocked", "not_found"].entries()) {
      screen.faults.attach = { reject: kind };
      shown.push([terminals[at]!, 80, 24]);
      screen.show(...shown);
      await stage.settle();
      states.push(screen.state(terminals[at]!));
    }
    expect([states, screen.notices.filter((n) => n.type === "gone").map((n) => n.terminal), screen.calls])
      .toEqual([["Ended(finished null)", "Waiting(offline)", "Waiting(offline)", "Failed(attach)", "gone"], [terminals[4]!], []]);
    for (const terminal of terminals.slice(1, 4)) screen.panes.retry(terminal);
    await settlePass(stage);
    expect(terminals.slice(0, 4).map((terminal) => screen.state(terminal))).toEqual(["Ended(finished null)", "Live", "Live", "Live"]);
  });

  it("the snapshot of a new line decides what a waiting pane is", async () => {
    const { core, stage, screen, terminals } = await scene({ terminals: 4 });
    const [finished, missing, slow, broken] = terminals as [string, string, string, string];
    await stage.live(screen, [finished, 80, 24], [missing, 80, 24], [slow, 80, 24], [broken, 80, 24]);
    core.restart();
    await stage.settle();
    expect(terminals.map((id) => screen.state(id))).toEqual(Array(4).fill("Waiting(offline)"));
    core.program(finished).exit(7);
    core.remove(missing);
    core.lose(slow);
    await reconnect(stage, screen);
    await stage.pass();
    expect([terminals.map((id) => screen.state(id)), screen.attaches.filter((r) => r.terminal === broken).length])
      .toEqual([["Ended(exited 7)", "gone", "Waiting(lost)", "Live"], 2]);
  });

  it("an attach answer of the wrong shape fails the pane and closes the channel it came with", async () => {
    const { stage, screen, t } = await scene();
    screen.faults.attach = { reply: () => ({ channel: 1, terminal: { cols: "wide", rows: 24 } }) };
    screen.show([t, 80, 24]);
    await stage.settle();
    expect([screen.state(t), screen.did(t), screen.emulators[0]!.writtenBytes, screen.emulators[0]!.disposed]).toEqual(["Failed(bad_reply)", ["CLOSE"], 0, true]);
    screen.panes.retry(t);
    await settlePass(stage);
    expect(screen.state(t)).toBe("Live");
  });

  it("a stream cut inside a character or a sequence, a megabyte in one frame and a megabyte pasted", async () => {
    const { core, stage, screen, t } = await livePane();
    const text = Buffer.from("\x1b[31mred \x1b[0m한글 and \x1b]0;a title\x07done\r\n");
    const whole = await createEmulator({ cols: 80, rows: 24, events: {} });
    if (!whole.ok) throw new Error(whole.error.kind);
    whole.value.write(Buffer.concat(screen.emulators[0]!.written));
    for (let cut = 1; cut < text.length; cut++) {
      core.program(t).output(text.subarray(0, cut));
      core.program(t).output(text.subarray(cut));
      whole.value.write(text);
    }
    await stage.pass();
    expect(picture(screen.view(t).emulator!)).toEqual(picture(whole.value));
    whole.value.dispose();

    const owed = screen.view(t).owed;
    screen.attaches[0]!.handlers.onData(new Uint8Array(1024 * 1024).fill(0x61));
    expect(screen.view(t).owed).toBe(owed + 1024 * 1024);
    screen.pass();
    expect(screen.view(t).owed).toBe(owed + 512 * 1024);
    expect([screen.paste("p".repeat(1024 * 1024)), core.program(t).receivedHex().length, screen.paste("cut", { complete: false }), screen.sent(t).length])
      .toEqual([{ sent: true }, 2 * 1024 * 1024, { sent: false, code: "paste_cut", notice: true }, 1]);
  });

  it("an old line's channel, an old reply and a dead emulator's answer change nothing", async () => {
    const { core, stage, screen, t } = await livePane();
    const [old, dead] = [screen.attaches[0]!, screen.emulators[0]!];
    core.restart();
    await stage.settle();
    await reconnect(stage, screen);
    await stage.pass();
    expect([screen.state(t), screen.view(t).gen]).toEqual(["Live", 2]);
    const before = { written: screen.emulators[1]!.writtenBytes, notices: screen.notices.length, calls: screen.calls.length };
    old.handlers.onData(Buffer.from("stale bytes \x1b[5n"));
    old.handlers.onClose({ reason: "connection_lost" });
    old.handlers.onClose({ exit_code: 0, finished_ms: 1, reason: "exited", signal: null });
    dead.events.onReply?.(Buffer.from("\x1b[0n"));
    await stage.settle();
    expect([screen.state(t), dead.disposed, dead.writtenBytes === Buffer.concat(old.received).length]).toEqual(["Live", true, true]);
    expect({ written: screen.emulators[1]!.writtenBytes, notices: screen.notices.length, calls: screen.calls.length }).toEqual(before);
  });

  it("a line lost at every step of an attach, twice in a row", async () => {
    for (const step of ["opening", "painting", "painted", "live"] as const) {
      const { core, stage, screen, t } = await scene();
      core.setPaint(t, { body: "x".repeat(step === "painting" ? CREDIT_WINDOW + 100 : 10) });
      for (let round = 0; round < 2; round++) {
        screen.faults.holdReplies = step === "opening";
        screen.show([t, 80, 24]);
        await stage.settle();
        if (step === "live") await stage.pass();
        expect([screen.state(t), screen.view(t).ready]).toEqual([step === "opening" ? "Opening" : step === "live" ? "Live" : "Painting", step === "painted"]);
        core.restart();
        await release(stage, screen);
        expect([step, round, screen.state(t)]).toEqual([step, round, "Waiting(offline)"]);
        expect(screen.type("typed while down")[0]).toMatchObject({ sent: false, code: "offline" });
        screen.faults.holdReplies = step === "opening";
        await reconnect(stage, screen);
      }
      await release(stage, screen, 2);
      expect([step, screen.state(t), screen.view(t).gen, screen.calls.filter((c) => c.op !== "credit").map((c) => c.text), screen.emulators.map((r) => r.disposed), core.program(t).receivedHex()])
        .toEqual([step, "Live", 3, step === "opening" ? ["CLOSE", "CLOSE"] : [], [true, true, false], ""]);
    }
  });

  it("leaving and coming back in the middle of a replay, and a terminal removed in the middle of an attach", async () => {
    const { core, stage, screen, terminals: [t, removed] } = await scene({ terminals: 2 });
    core.setPaint(t!, { body: "x".repeat(CREDIT_WINDOW + 100) });
    screen.show([t!, 80, 24]);
    await stage.settle();
    expect([screen.state(t!), screen.view(t!).ready]).toEqual(["Painting", false]);
    reopen(screen, t!);
    await settlePass(stage, 2);
    expect([screen.state(t!), screen.attaches.length, screen.did(t!), screen.emulators.map((r) => r.disposed)]).toEqual(["Live", 2, ["CLOSE"], [true, false]]);
    expect(Buffer.concat(screen.emulators[1]!.written).equals(Buffer.concat(screen.attaches[1]!.received))).toBe(true);

    screen.faults.holdReplies = true;
    screen.show([t!, 80, 24], [removed!, 80, 24]);
    await stage.settle();
    core.remove(removed!);
    await stage.settle();
    expect(screen.state(removed!)).toBe("gone");
    await release(stage, screen);
    expect([screen.state(removed!), screen.did(removed!), screen.emulators[2]!.disposed, screen.emulators[2]!.writtenBytes]).toEqual(["gone", ["CLOSE"], true, 0]);
  });

  it("a pane hidden from inside its own draw, and a set closed from inside a notice", async () => {
    const { core, stage, screen, terminals: [a, b] } = await scene({ terminals: 2 });
    await stage.live(screen, [a!, 80, 24], [b!, 80, 24]);
    core.program(a!).output("draw me\r\n");
    await stage.settle();
    let drawn = 0;
    const framed = screen.view(a!).emulator!.frame(() => { if (drawn++ === 0) screen.show([b!, 80, 24]); });
    expect([framed.ok, drawn > 0, screen.state(a!)]).toEqual([true, true, "Closing"]);
    await stage.settle();
    expect([screen.state(a!), screen.emulators[0]!.disposed, screen.did(a!)]).toEqual(["gone", true, ["CLOSE"]]);
    let closing: Promise<void> | null = null;
    screen.hooks.notice = (notice) => { if (notice.type === "output") closing ??= screen.panes.close(); };
    core.program(b!).output("the last output\r\n");
    await stage.settle();
    await closing;
    expect([screen.panes.views(), screen.did(b!), screen.emulators[1]!.disposed, screen.emulators.flatMap((r) => r.reentered)]).toEqual([[], ["CLOSE"], true, []]);
  });

  it("only a trapped emulator is rebuilt, a bounded number of times; a failed write was applied; a busy one loses nothing", async () => {
    const { core, stage, screen, t } = await livePane();
    screen.faults.write = "failed";
    core.program(t).output("applied\r\n");
    await stage.settle();
    screen.faults.write = "busy";
    core.program(t).output("waited\r\n");
    await stage.settle();
    expect([screen.emulators.length, screen.attaches.length, screen.state(t), screen.view(t).owed])
      .toEqual([1, 1, "Live", screen.attaches[0]!.receivedBytes - core.credited(t) - "waited\r\n".length]);
    screen.faults.write = "busy";
    screen.pass();
    await stage.settle();
    expect([core.credited(t), screen.view(t).owed]).toEqual([dataBytes(core, t) - "waited\r\n".length, 0]);
    await stage.pass();
    expect([Buffer.concat(screen.emulators[0]!.written).equals(Buffer.concat(screen.attaches[0]!.received)), picture(screen.view(t).emulator!).filter((row) => row.trim() !== ""), core.credited(t)])
      .toEqual([true, ["applied", "waited"], dataBytes(core, t)]);

    screen.faults.write = "trapped";
    core.program(t).output("boom");
    await settlePass(stage);
    expect([screen.state(t), screen.emulators.length, screen.attaches.length, screen.emulators[0]!.disposed]).toEqual(["Live", 2, 2, true]);
    for (let round = 0; round <= PANE_REOPEN_LIMIT; round++) {
      screen.faults.write = "trapped";
      core.program(t).output("boom");
      await stage.settle();
    }
    expect([screen.state(t), screen.attaches.length, screen.emulators.every((r) => r.disposed), screen.type("a")])
      .toEqual(["Failed(emulator)", 2 + PANE_REOPEN_LIMIT, true, [{ sent: false, code: "failed", notice: true }]]);
    screen.panes.retry(t);
    await settlePass(stage);
    expect(screen.state(t)).toBe("Live");
  });

  it("a terminal sized beyond what an emulator takes fails the pane until its size comes back", async () => {
    const { core, stage, screen, t } = await livePane();
    const rival = stage.rival();
    await rival.attach(t, 1200, 50);
    await stage.settle();
    expect([core.size(t), screen.state(t), screen.did(t)]).toEqual(["1200x50", "Failed(size)", ["CLOSE"]]);
    rival.resize(120, 40);
    await settlePass(stage);
    expect([core.size(t), screen.state(t), screen.view(t).actual, screen.emulators.at(-1)!.cols]).toEqual(["120x40", "Live", { cols: 120, rows: 40 }, 120]);
    const flat = core.spawn().address;
    await stage.settle();
    screen.show([t, 80, 24], [flat, 0, 24]);
    await stage.settle();
    expect([screen.state(flat), screen.asked(flat)]).toEqual(["Failed(emulator)", []]);
  });

  it("a new attach told a larger size before its first paint is complete: the picture drawn keeps its own grid", async () => {
    const { stage, screen, t } = await livePane();
    screen.faults.stripMark = true;
    screen.show([t, 120, 40]);
    await stage.advance(REATTACH_SETTLE_MS);
    const view = screen.view(t);
    expect([screen.state(t), screen.attaches.at(-1)!.reply, view.actual, view.emulator === screen.emulators[0]!.emulator, view.grid])
      .toEqual(["Painting", "120x40", { cols: 120, rows: 40 }, true, { cols: 80, rows: 24 }]);
  });

  it("a size refused before a new attach's first paint keeps the grid of the picture still shown", async () => {
    const { stage, screen, t } = await livePane();
    screen.faults.stripMark = true;
    screen.show([t, 100, 30]);
    await stage.advance(REATTACH_SETTLE_MS);
    expect([screen.state(t), screen.attaches.length, screen.view(t).emulator === screen.emulators[0]!.emulator, screen.emulators[1]!.cols]).toEqual(["Painting", 2, true, 100]);
    await stage.rival().attach(t, 1200, 50);
    await stage.settle();
    expect([screen.state(t), screen.view(t).emulator === screen.emulators[0]!.emulator, screen.view(t).actual]).toEqual(["Failed(size)", true, { cols: 80, rows: 24 }]);
  });

  it("a stream the core closes without a reason is asked about once, attached again a bounded number of times, then failed", async () => {
    const { core, stage, screen, t } = await livePane();
    for (let round = 1; round <= PANE_REOPEN_LIMIT; round++) {
      screen.attaches.at(-1)!.handlers.onClose(null);
      expect(screen.state(t)).toBe("Waiting(closed)");
      await stage.settle();
      expect([round, screen.state(t), screen.attaches.length]).toEqual([round, "Painting", round + 1]);
    }
    screen.attaches.at(-1)!.handlers.onClose(null);
    await stage.settle();
    expect([screen.state(t), screen.attaches.length, core.calls().filter((c) => c.method === "terminal.get").length])
      .toEqual(["Failed(closed)", PANE_REOPEN_LIMIT + 1, PANE_REOPEN_LIMIT + 1]);
    screen.panes.retry(t);
    await settlePass(stage);
    screen.attaches.at(-1)!.handlers.onClose(null);
    await stage.settle();
    expect(screen.state(t)).toBe("Painting");
  });

  it("an answer about a dropped stream that comes after the program ended is not used", async () => {
    const { core, stage, screen, t } = await livePane();
    screen.faults.holdCalls = true;
    screen.attaches[0]!.handlers.onClose(null);
    await stage.settle();
    expect(screen.state(t)).toBe("Waiting(closed)");
    core.program(t).exit(3);
    await stage.settle();
    expect(screen.state(t)).toBe("Ended(exited 3)");
    await release(stage, screen);
    expect([screen.state(t), screen.attaches.length]).toEqual(["Ended(exited 3)", 1]);
  });

  it("a pane shown again counts its re-attaches anew", async () => {
    const { stage, screen, t } = await livePane();
    for (let round = 1; round <= PANE_REOPEN_LIMIT; round++) {
      screen.attaches.at(-1)!.handlers.onClose(null);
      await stage.settle();
    }
    expect([screen.state(t), screen.attaches.length]).toEqual(["Painting", PANE_REOPEN_LIMIT + 1]);
    reopen(screen, t);
    await stage.settle();
    screen.attaches.at(-1)!.handlers.onClose(null);
    await stage.settle();
    expect([screen.state(t), screen.attaches.length]).toEqual(["Painting", PANE_REOPEN_LIMIT + 3]);
  });

  it("the gate asks the link as well: a live pane takes no input while the link is not online", async () => {
    const { screen, t } = await livePane();
    screen.faults.linkState = { kind: "Offline", code: "closed", retryAt: null, reason: "said by the test" };
    expect([screen.state(t), screen.type("a"), screen.sent(t)]).toEqual(["Live", [{ sent: false, code: "offline", notice: true }], []]);
    screen.faults.linkState = null;
    expect([screen.type("b"), screen.sent(t)]).toEqual([[{ sent: true }], ["DATA 62"]]);
  });

  it("what the owner's notify throws is kept and thrown by the next fire, once", async () => {
    const { core, stage, screen, t } = await livePane();
    screen.hooks.notice = (notice) => { if (notice.type === "output") throw new Error("the owner failed"); };
    core.program(t).output("x");
    await stage.settle();
    expect(screen.panes.deadlines().get("failure")).toBe(stage.clock.now);
    expect(() => screen.panes.fire()).toThrow("the owner failed");
    expect(screen.panes.deadlines().has("failure")).toBe(false);
    screen.hooks.notice = undefined;
    expect(() => screen.panes.fire()).not.toThrow();
    expect(screen.state(t)).toBe("Live");
  });
});
