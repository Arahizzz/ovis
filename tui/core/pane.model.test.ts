import { expect, it } from "bun:test";
import { FRAME_CLOSE, FRAME_DATA, FRAME_FOCUS, FRAME_RESIZE } from "../../server/herdr-core/connection.ts";
import { type FakeCoreOptions, type FakeEntry, FakeHcCore, FEATURES_0_1_17, HEADLESS } from "../../server/herdr-core/core.fake.ts";
import { typedKey } from "../input/decode.ts";
import { PANE_REOPEN_LIMIT, RESIZE_SETTLE_MS } from "../model/deadlines.ts";
import { type AttachRecord, type ChannelCall, type EmulatorRecord, type Rival, type Screen, Stage } from "../testing/pane-harness.ts";
import type { PaneInput } from "./pane.ts";

/**
 * Randomized oracle tests for the pane state machine:
 * 1. Single-screen sequences (`sequence`): checks invariants I1-I15 after every step and strong settle probes at rest.
 * 2. Multi-screen sequences (`pair`): 2 or 3 screens + driving rival vs. a core-size reference oracle (including late size-event order).
 * Env: OVIS_TUI_MODEL_SEED (23), OVIS_TUI_MODEL_SEQUENCES (200), OVIS_TUI_MODEL_PAIRS (150), OVIS_TUI_MODEL_ONLY, OVIS_TUI_MODEL_PAIR.
 */
const SEED = Number(process.env["OVIS_TUI_MODEL_SEED"] ?? 23);
const SEQUENCES = Number(process.env["OVIS_TUI_MODEL_SEQUENCES"] ?? 200);
const PAIRS = Number(process.env["OVIS_TUI_MODEL_PAIRS"] ?? process.env["OVIS_TUI_MODEL_SEQUENCES"] ?? 150);
const ONLY = process.env["OVIS_TUI_MODEL_ONLY"];
const PAIR = process.env["OVIS_TUI_MODEL_PAIR"];
const STEPS = 28;
const RECTANGLES = [[20, 6], [30, 8], [40, 10], [24, 7]] as const;
const OUTPUTS = [
  "a line of output\r\n", "\x1b[?1004h", "\x1b[?1004l", "\x1b[?1000h\x1b[?1006h", "\x1b[?1000l", "\x1b[5n", "\x1b[6n", "\x1b[?2004h", "\x1b[?2004l",
  "\x1b[2J\x1b[H", "\x1b[31mred\x1b[0m", "\x07", "\x1b[?2026h", "\x1b[?2026l", "\x1b]0;title\x07",
];
const HEADLESS_TEXT = `${HEADLESS.cols}x${HEADLESS.rows}`;
const fmtSize = (cols: unknown, rows: unknown) => `${String(cols)}x${String(rows)}`;
const paramsSize = (params: Record<string, unknown>) => fmtSize(params["cols"], params["rows"]);

function mulberry(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function rng(seed: number) {
  const random = mulberry(seed);
  return { random, chance: (share: number) => random() < share, pick: <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]! };
}

function weighted<T>(items: readonly (readonly [number, ...T[]])[], random: () => number) {
  const total = items.reduce((sum, [w]) => sum + w, 0);
  return () => { let at = random() * total; return items.find(([w]) => (at -= w) < 0)!; };
}

interface Totals { steps: number; attaches: number; lives: number; accepted: number; refused: number; takes: number; reattaches: number; lines: number; settled: number; handedBack: number; deep: number }

async function sequence(seed: number, totals: Totals, deep: boolean): Promise<void> {
  const { random, chance, pick } = rng(seed);
  const options: FakeCoreOptions = chance(0.4) ? { version: "0.1.17", features: FEATURES_0_1_17 } : {};
  const stage = new Stage(new FakeHcCore(options));
  let terminals = [1, 2, 3].map(() => stage.core.spawn().address);
  const screen: Screen = await stage.screen();
  const rival: Rival = stage.rival();

  const shown = new Map<string, { cols: number; rows: number; covered: boolean }>();
  let focus: string | null = null;
  let hostFocused = true;
  const liveAt = new Map<AttachRecord, number>();
  const gotFocus = new Set<AttachRecord>();
  const fedBy = new Map<EmulatorRecord, { attach: AttachRecord; next: number; bytes: number }>();
  const feeds = new Set<AttachRecord>();
  const broken: string[] = [];
  const trace: string[] = [];
  const latest = (t: string) => screen.attaches.filter((r) => r.terminal === t).at(-1);
  const open = (r: AttachRecord | undefined): r is AttachRecord => r !== undefined && r.state === "open" && !r.closeAsked && !r.closeHeard;
  const wantedOf = (t: string) => { const p = shown.get(t); return p ? `${p.cols}x${p.rows}` : null; };
  const alive = (t: string) => { try { const r = stage.core.terminal(t); return r.state === "live" && r.reason === null; } catch { return false; } };
  const isReply = (text: string) => screen.emulators.some((r) => r.replies.some((rep) => text.endsWith(` ${Buffer.from(rep).toString("hex")}`)));
  const toldSize = new Map<AttachRecord, string>();
  const closedAt = new Map<AttachRecord, { core: FakeHcCore; at: number }>();

  screen.hooks.link = (notice) => {
    if (notice.type !== "event" || notice.event.type !== "size" || notice.event.terminal === undefined) return;
    const attach = latest(notice.event.terminal);
    if (attach && attach.received.length > 0 && !attach.closeAsked && !attach.closeHeard) toldSize.set(attach, paramsSize(notice.event.data ?? {}));
  };

  screen.hooks.attach = (record) => {
    totals.attaches++;
    const { terminal, params } = record;
    if (params["resumed"] !== true || params["history"] !== 2000 || "observe" in params || "resize_notifications" in params) broken.push(`I8 attach params ${JSON.stringify(params)}`);
    const size = paramsSize(params);
    const past = screen.attaches.filter((o) => o !== record && o.terminal === terminal);
    const before = past.at(-1);
    const told = before ? toldSize.get(before) ?? before.reply : null;
    const since = [...past].reverse().find((o) => liveAt.has(o)) ?? past[0];
    const mark = since ? closedAt.get(since) : undefined;
    const said = mark && mark.core === stage.core
      ? stage.core.log.slice(mark.at).flatMap((e) => e.what === "event" && e.type === "size" && e.terminal === terminal ? [paramsSize(e.data as Record<string, unknown>)] : [])
      : [];
    if (size !== wantedOf(terminal) && (size === HEADLESS_TEXT || (size !== told && !said.includes(size)))) broken.push(`I8 ${terminal} attached at ${size}: neither ${wantedOf(terminal)}, ${told}, nor (${said.join(", ") || "none"})`);
    if (!shown.has(terminal)) broken.push(`I14 ${terminal} is not shown and was attached`);
    const earlier = screen.attaches.filter((o) => o !== record && o.terminal === terminal && o.state !== "refused" && !o.closeHeard);
    if (earlier.length > 0) broken.push(`I9 ${terminal} attached again while attach ${earlier.map((o) => o.index).join(",")} is not closed`);
    if (screen.attaches.filter((o) => o.terminal === terminal).length > 1) totals.reattaches++;
  };

  screen.hooks.write = (emulator, bytes) => {
    let feed = fedBy.get(emulator);
    if (!feed) {
      const attach = screen.attaches.find((r) => r.received[0] === bytes);
      if (!attach || feeds.has(attach)) { broken.push(`I4 emulator ${emulator.index} first bytes open no unused attach`); return; }
      feeds.add(attach);
      fedBy.set(emulator, feed = { attach, next: 0, bytes: 0 });
    }
    if (feed.attach.received[feed.next] !== bytes) broken.push(`I4 emulator ${emulator.index} got wrong frame ${feed.next} of attach ${feed.attach.index}`);
    feed.next++;
    feed.bytes += bytes.length;
  };

  screen.hooks.call = (call: ChannelCall) => {
    const { attach, op, text } = call;
    const { terminal } = attach;
    const where = `${op} ${text.slice(0, 40)} on attach ${attach.index} (${terminal})`;
    if (attach.closeAsked) broken.push(`I14 ${where} after our CLOSE`);
    if (op === "close") { closedAt.set(attach, { core: stage.core, at: stage.core.log.length }); return; }
    if (op === "facts") return;
    if (shown.get(terminal)?.covered) broken.push(`I6 ${where} while the pane is covered`);
    if (op === "credit") return;
    if (op === "focus" && text === "FOCUS 0") {
      if (!gotFocus.has(attach)) broken.push(`I6 ${where}: this channel never got FOCUS 1`);
      if (shown.has(terminal)) broken.push(`I6 ${where} while the pane is shown`);
      return;
    }
    if (!liveAt.has(attach)) broken.push(`I3 ${where} before the pane was live`);
    if (screen.panes.view(terminal)?.state.kind !== "Live") broken.push(`I3 ${where} in state ${screen.state(terminal)}`);
    const typing = call.input !== null;
    if (op === "writeAutomatic") {
      if (!attach.automaticInput) broken.push(`I6 ${where} on a channel without automatic input`);
      if (text !== "AUTOMATIC_INPUT 1b5b49" && text !== "AUTOMATIC_INPUT 1b5b4f" && !isReply(text)) broken.push(`I2 ${where} is neither focus report nor reply`);
      return;
    }
    if (op === "write" && !typing) {
      if (attach.automaticInput || !isReply(text)) broken.push(`I1 ${where} outside the user's input`);
      if (focus !== terminal || !hostFocused || !gotFocus.has(attach)) broken.push(`I6 ${where} from a pane the user does not drive`);
    }
    if (op !== "write" && !typing) broken.push(`I6 ${where} without the user's input`);
    if (typing && focus !== terminal) broken.push(`I1 ${where} is not the focused pane`);
    const told = screen.advertisedTo(attach);
    if (op === "resize") {
      if (text !== `RESIZE ${wantedOf(terminal)}`) broken.push(`I6 ${where}: not ${wantedOf(terminal)}`);
      if (told === wantedOf(terminal)) broken.push(`I6 ${where}: already advertised`);
      totals.takes++;
    }
    if (op === "focus") {
      if (attach.automaticInput || gotFocus.has(attach)) broken.push(`I6 ${where}: duplicate or automatic FOCUS 1`);
      gotFocus.add(attach);
    }
    if (op === "write" && told !== null && told !== wantedOf(terminal)) broken.push(`I7 ${where} while channel advertises ${told}, not ${wantedOf(terminal)}`);
  };

  const input = (event: PaneInput): void => {
    const terminal = focus;
    const attach = terminal === null ? undefined : latest(terminal);
    const allowed = terminal !== null && open(attach) && liveAt.has(attach) && event.at > liveAt.get(attach)! && screen.link.state.kind === "Online" && shown.get(terminal)?.covered === false;
    const before = screen.calls.length;
    const result = screen.input(event);
    const made = screen.calls.slice(before).filter((c) => c.op !== "close");
    if (result.sent) totals.accepted++; else totals.refused++;
    if (result.sent && !allowed) broken.push(`I1 input ${event.type} at ${event.at} sent to ${terminal} (${terminal === null ? "none" : screen.state(terminal)})`);
    if (!result.sent && made.length > 0) broken.push(`I1 refused input (${result.code}) made ${made.map((c) => c.text).join(", ")}`);
    if (result.sent && !/^(resize )?(focus )?write $/.test(made.map((c) => `${c.op} `).join(""))) broken.push(`I2 accepted input made ${made.map((c) => c.text).join(", ")}`);
    if (event.type === "paste" && !event.complete && result.sent) broken.push("I1 a cut paste was sent");
  };
  const stamp = () => (chance(0.15) ? stage.clock.now - Math.floor(random() * 400) : screen.stamp());
  const someInput = (): PaneInput => {
    const at = stamp();
    const kind = random();
    if (kind < 0.55) return { ...typedKey(pick(["a", "b", "Z", "1", " "]), {}), at };
    if (kind < 0.62) return { ...typedKey("q", {}, "release"), at };
    if (kind < 0.7) return { type: "text", text: pick(["x", "한", "é"]), at };
    if (kind < 0.8) return { type: "paste", text: pick(["pasted", "two\nlines"]), complete: !chance(0.2), at };
    if (kind < 0.85) return { type: "key", key: pick(["ENTER", "ESCAPE", "ARROW_UP", "UNIDENTIFIED"]), mods: {}, action: "press", at };
    return { type: "mouse", action: pick(["press", "press", "release", "motion"] as const), button: pick(["left", "wheelUp"] as const), mods: {}, col: 2, row: 1, at };
  };

  const drop = (r: AttachRecord | undefined) => { if (!open(r)) return; r.closeHeard = true; r.state = "closed"; r.handlers.onClose(null); };
  const apply = () => screen.show(...[...shown].map(([t, p]) => [t, p.cols, p.rows, p.covered] as [string, number, number, boolean]));
  const tick = (ms: number) => { stage.clock.now += ms; screen.fire(); };
  const pass = (budget: number) => {
    for (const view of screen.panes.views()) {
      view.emulator?.frame(() => {});
      screen.panes.credit(view.terminal, budget);
      if (!view.ready) continue;
      const attach = latest(view.terminal);
      if (attach) liveAt.set(attach, stage.clock.now);
      if (screen.panes.live(view.terminal)) {
        if (!open(attach)) broken.push(`I3 ${view.terminal} went live without an open attach`);
        totals.lives++;
      } else if (attach) liveAt.delete(attach);
    }
  };
  const reconnect = async () => {
    for (let i = 0; i < 12 && screen.link.state.kind === "Offline" && screen.link.state.retryAt !== null; i++) {
      await stage.advance(Math.max(0, screen.link.state.retryAt - stage.clock.now));
    }
  };
  const turns = async (count: number, each?: (turn: number) => void) => {
    for (let turn = 0; turn < count; turn++) {
      tick(150);
      await stage.settle();
      pass(512 * 1024);
      await stage.settle();
      each?.(turn);
    }
  };

  const draw = weighted([
    [10, "show", () => {
      shown.clear();
      for (const t of terminals) if (chance(0.6)) { const [cols, rows] = pick(RECTANGLES); shown.set(t, { cols, rows, covered: chance(0.08) }); }
      apply();
    }],
    [8, "resize", () => { for (const p of shown.values()) if (chance(0.6)) [p.cols, p.rows] = pick(RECTANGLES); apply(); }],
    [4, "rectangle flickers inside the wait", () => {
      const panes = [...shown.values()];
      if (!panes.length) return;
      const p = pick(panes);
      const { cols, rows } = p;
      [p.cols, p.rows] = pick(RECTANGLES.filter(([c, r]) => c !== cols || r !== rows));
      apply();
      tick(RESIZE_SETTLE_MS - 10);
      Object.assign(p, { cols, rows });
      apply();
    }],
    [4, "take inside the wait", () => {
      const p = focus === null ? undefined : shown.get(focus);
      if (!p) return;
      [p.cols, p.rows] = pick(RECTANGLES);
      apply();
      tick(RESIZE_SETTLE_MS - 10);
      input({ ...typedKey("t", {}), at: screen.stamp() });
    }],
    [3, "cover", () => { for (const p of shown.values()) p.covered = chance(0.3); apply(); }],
    [7, "focus", () => { focus = chance(0.1) ? null : chance(0.8) && shown.size > 0 ? pick([...shown.keys()]) : pick(terminals); screen.panes.focus(focus); }],
    [2, "host focus", () => { hostFocused = !hostFocused; screen.panes.hostFocus(hostFocused); }],
    [30, "input", () => { for (let c = 1 + Math.floor(random() * 3); c > 0; c--) input(someInput()); }],
    [14, "output", () => {
      const t = pick(terminals);
      if (!alive(t)) return;
      const prog = stage.core.program(t);
      const kind = random();
      if (kind < 0.04) prog.output("x".repeat(300_000));
      else if (kind < 0.12) prog.output("0123456789".repeat(4_000));
      else if (kind < 0.25) {
        const whole = Buffer.from(pick(["한글 text\r\n", "\x1b[38;5;196mcolour\x1b[0m", "\x1b]0;a title\x07"]));
        const cut = 1 + Math.floor(random() * (whole.length - 1));
        prog.output(whole.subarray(0, cut));
        prog.output(whole.subarray(cut));
      } else prog.output(pick(OUTPUTS));
    }],
    [24, "pass", () => pass(chance(0.3) ? 2_000 : 512 * 1024)],
    [12, "clock", () => tick(pick([1, 50, 149, 150, 151, 1_000, 5_000]))],
    [5, "rival attaches", async () => {
      const t = pick(terminals);
      if (rival.attached || !alive(t)) return;
      const [cols, rows] = pick([...RECTANGLES, [120, 40], [1200, 50]] as const);
      await rival.attach(t, cols, rows, chance(0.4)).catch(() => {});
    }],
    [5, "rival types", () => rival.type("r")],
    [4, "rival resizes", () => { const [cols, rows] = pick(RECTANGLES); rival.resize(cols, rows); }],
    [3, "rival leaves", async () => { await rival.detach(); }],
    [3, "shell lost", () => { const t = pick(terminals); if (alive(t)) stage.core.lose(t); }],
    [3, "shell restarted", () => { const t = pick(terminals); try { const r = stage.core.terminal(t); if (r.state === "live" && r.reason !== null) stage.core.restartTerminal(t); } catch {} }],
    [2, "program ends", () => { const t = pick(terminals); if (alive(t)) stage.core.program(t).exit(Math.floor(random() * 4)); }],
    [1, "terminal removed", () => { try { stage.core.remove(pick(terminals)); } catch {} }],
    [2, "terminal made", () => { terminals = [...terminals, stage.core.spawn().address]; }],
    [4, "line lost", () => stage.core.restart()],
    [8, "reconnect", reconnect],
    [2, "core stopped and replaced", () => {
      stage.core.stop();
      stage.core = new FakeHcCore(options);
      terminals = [1, 2, 3].slice(0, 1 + Math.floor(random() * 3)).map(() => stage.core.spawn().address);
      totals.lines++;
    }],
    [2, "missed", () => stage.core.missed()],
    [1, "heartbeat", () => stage.core.heartbeat()],
    [3, "emulator fault", () => {
      const k = random();
      if (k < 0.5) screen.faults.write = pick(["trapped", "failed", "busy"] as const);
      else if (k < 0.65) screen.faults.resize = pick(["size", "failed"] as const);
      else if (k < 0.85) screen.faults.encode = pick(["busy", "failed"] as const);
      else screen.faults.create = true;
    }],
    [3, "attach fault", () => {
      const k = random();
      if (k < 0.45) screen.faults.attach = { reject: pick(["unavailable", "finished", "not_found", "timeout", "closed", "blocked"]) };
      else if (k < 0.6) screen.faults.attach = { reply: () => ({ channel: 1, terminal: {} }) };
      else if (k < 0.8) screen.faults.holdReplies = true;
      else screen.faults.holdCloses = true;
    }],
    [4, "held answers let go", () => screen.release()],
    [2, "stream dropped", () => drop(terminals.map(latest).find(open))],
    [2, "owner calls back from a draw", () => {
      const view = screen.panes.views().find((v) => v.emulator && v.state.kind === "Live");
      if (!view) return;
      stage.core.program(view.terminal).output("redraw\r\n");
      let done = false;
      const hide = () => { if (done) return; done = true; shown.delete(view.terminal); apply(); };
      view.emulator!.frame(hide);
      hide();
    }],
    [2, "owner calls back from a notice", () => {
      screen.hooks.notice = () => {
        screen.hooks.notice = undefined;
        input(someInput());
        for (const v of screen.panes.views()) screen.panes.credit(v.terminal, 1_000);
      };
    }],
    [2, "display changes", () => screen.panes.setDisplay(chance(0.3) ? undefined : { fg: pick(["#ffffff", "#000000"]), bg: "#101010" })],
    [2, "retry", () => screen.panes.retry(pick(terminals))],
  ] as [number, string, () => void | Promise<void>][], random);

  const check = (after: string) => {
    for (const attach of screen.attaches) {
      const consumed = [...fedBy.values()].find((f) => f.attach === attach)?.bytes ?? 0;
      if (attach.credited > consumed || consumed > attach.receivedBytes) broken.push(`I5 attach ${attach.index}: credited ${attach.credited}, consumed ${consumed}, received ${attach.receivedBytes}`);
    }
    for (const t of terminals) {
      if (alive(t) && stage.core.viewers(t).length > 0 && stage.core.size(t) === HEADLESS_TEXT) broken.push(`I15 ${t} is at ${HEADLESS_TEXT} with ${stage.core.viewers(t).length} viewer(s)`);
    }
    for (const em of screen.emulators) if (em.reentered.length > 0) broken.push(`I13 emulator ${em.index} reentered: ${em.reentered.join(", ")}`);
    for (const view of screen.panes.views()) {
      const { terminal, state } = view;
      if (!shown.has(terminal) && state.kind !== "Closing") broken.push(`I14 ${terminal} is not shown and is ${state.kind}`);
      if (state.kind !== "Painting" && state.kind !== "Live") continue;
      const attach = latest(terminal);
      if (!open(attach)) { broken.push(`I4 ${terminal} is ${state.kind} with no open attach`); continue; }
      const feed = [...fedBy.entries()].find(([, f]) => f.attach === attach);
      if (screen.link.state.kind === "Online" && alive(terminal)) {
        const size = stage.core.size(terminal);
        if (!view.actual || fmtSize(view.actual.cols, view.actual.rows) !== size) broken.push(`I10 ${terminal} holds ${JSON.stringify(view.actual)} vs ${size}`);
        if (feed && fmtSize(feed[0].cols, feed[0].rows) !== size) broken.push(`I10 ${terminal}'s emulator is ${feed[0].cols}x${feed[0].rows} vs ${size}`);
      }
      if (state.kind === "Live" && !liveAt.has(attach)) broken.push(`I3 ${terminal} is Live and its attach was never taken live`);
    }
    if (broken.length > 0) throw new Error(`after "${after}": ${broken.slice(0, 4).join(" | ")}`);
  };

  try {
    for (const t of terminals.slice(0, 2)) shown.set(t, { cols: 30, rows: 8, covered: false });
    apply();
    focus = terminals[0]!;
    screen.panes.focus(focus);
    await stage.settle();
    pass(512 * 1024);
    check("start");
    for (let step = 0; step < STEPS; step++) {
      const names: string[] = [];
      for (let part = 0, burst = chance(0.15) ? 3 : 1; part < burst; part++) {
        const [, name, run] = draw();
        names.push(name as string);
        await (run as () => void | Promise<void>)();
      }
      trace.push(names.join(" + "));
      await stage.settle();
      totals.steps++;
      check(names.join(" + "));
    }

    Object.assign(screen.faults, { attach: null, create: false, write: null, resize: null, encode: null });
    screen.release();
    screen.hooks.notice = undefined;
    await rival.detach();
    await stage.settle();
    await reconnect();
    const quiet = () => `${screen.attaches.length} attaches, ${screen.calls.filter((c) => c.op !== "credit").length} frames, terminals at ${terminals.filter(alive).map((t) => stage.core.size(t)).join(" ")}`;
    let rest = "";
    await turns(9, (turn) => {
      if (turn === 4) rest = quiet();
      if (turn > 4 && quiet() !== rest) broken.push(`I11 turn ${turn} of the quiet tail: ${quiet()}, after ${rest}`);
      trace.push("tail");
      check("the quiet tail");
    });

    const livePane = (t: string) => alive(t) && screen.panes.view(t)?.state.kind === "Live" && open(latest(t)) && shown.get(t)?.covered === false;
    let t = screen.link.state.kind === "Online" ? terminals.find(livePane) : undefined;
    if (!t && screen.link.state.kind === "Online") {
      const made = stage.core.spawn().address;
      terminals = [...terminals, made];
      await stage.settle();
      shown.set(made, { cols: 30, rows: 8, covered: false });
      apply();
      await turns(2);
      if (livePane(made)) t = made;
    }
    probes: if (t) {
      const pane = t;
      if (stage.core.viewers(pane).length !== 1) {
        stage.core.restart();
        await stage.settle();
        await reconnect();
        await turns(2);
        if (!livePane(pane) || stage.core.viewers(pane).length !== 1) break probes;
      }
      totals.settled++;
      const countOf = () => screen.attaches.filter((r) => r.terminal === pane).length;
      const sizeOf = (r: AttachRecord | undefined) => (r ? paramsSize(r.params) : "none");
      const watch = async (label: string, before: number, allowed: number, asks: string | null) => {
        const size = stage.core.size(pane);
        await turns(4, (turn) => { if (alive(pane) && stage.core.size(pane) !== size) broken.push(`I11 ${label}: ${size} -> ${stage.core.size(pane)} at turn ${turn}`); });
        const made = countOf() - before;
        if (made !== allowed) broken.push(`I11 ${label}: ${made} attach(es), allowed ${allowed}`);
        else if (asks !== null && allowed > 0 && sizeOf(latest(pane)) !== asks) broken.push(`I11 ${label}: asked ${sizeOf(latest(pane))}, not ${asks}`);
        check(label);
      };
      const left = (label: string, size: string | null) => {
        const viewers = stage.core.viewers(pane).length;
        if (viewers !== 1 || stage.core.size(pane) !== size) broken.push(`I11 ${label}: ${viewers} viewer(s), ${stage.core.size(pane)} vs ${size}`);
      };
      const reopenPane = () => { const saved = shown.get(pane)!; shown.delete(pane); apply(); shown.set(pane, saved); apply(); };

      for (const id of [...shown.keys()]) if (id !== pane) shown.delete(id);
      apply();
      focus = pane;
      screen.panes.focus(pane);
      hostFocused = true;
      screen.panes.hostFocus(true);
      await turns(2);

      let before = countOf();
      const [nextCols, nextRows] = RECTANGLES.find(([c, r]) => `${c}x${r}` !== wantedOf(pane))!;
      shown.set(pane, { cols: nextCols, rows: nextRows, covered: false });
      apply();
      tick(RESIZE_SETTLE_MS - 10);
      input({ ...typedKey("s", {}), at: screen.stamp() });
      await stage.settle();
      await watch("a take inside the wait", before, 0, null);

      before = countOf();
      const [awayCols, awayRows] = RECTANGLES.find(([c, r]) => c !== nextCols || r !== nextRows)!;
      shown.set(pane, { cols: awayCols, rows: awayRows, covered: false });
      apply();
      tick(RESIZE_SETTLE_MS - 10);
      shown.set(pane, { cols: nextCols, rows: nextRows, covered: false });
      apply();
      await stage.settle();
      await watch("the rectangle came back inside the wait", before, 0, null);
      const rectangle = wantedOf(pane)!;

      before = countOf();
      const sizeBefore = stage.core.size(pane);
      const driving = chance(0.5);
      await rival.attach(pane, 120, 40, !driving);
      if (driving) rival.type("r");
      await stage.settle();
      const taken = stage.core.size(pane);
      await watch("another viewer comes", before, taken !== sizeBefore && taken !== rectangle ? 1 : 0, taken);

      before = countOf();
      rival.resize(100, 30);
      await stage.settle();
      tick(50);
      await stage.settle();
      const [cols, rows] = rectangle.split("x").map(Number) as [number, number];
      rival.resize(cols, rows);
      await stage.settle();
      await watch("another viewer's resize undone inside the wait", before, 0, null);

      const told = screen.advertisedTo(latest(pane)!);
      before = countOf();
      if (told !== rectangle) totals.handedBack++;
      await rival.detach();
      await stage.settle();
      left("the other viewer leaves", told);
      await watch("the other viewer leaves", before, 0, null);

      before = countOf();
      await rival.attach(pane, 100, 30);
      await stage.settle();
      tick(50);
      await rival.detach();
      await stage.settle();
      left("the other viewer came and left inside the wait", told);
      await watch("the other viewer came and left inside the wait", before, 0, null);

      before = countOf();
      shown.set(pane, { ...shown.get(pane)!, covered: true });
      apply();
      await rival.attach(pane, 100, 30);
      await turns(2);
      rival.resize(90, 28);
      await turns(2);
      await rival.detach();
      await turns(2);
      shown.set(pane, { ...shown.get(pane)!, covered: false });
      apply();
      left("the other viewer left while the pane was covered", told);
      await watch("the other viewer left while the pane was covered", before, 0, null);

      if (told !== null && told !== rectangle) {
        before = countOf();
        const [toldCols, toldRows] = told.split("x").map(Number) as [number, number];
        shown.set(pane, { cols: toldCols, rows: toldRows, covered: false });
        apply();
        await watch("the rectangle becomes what the channel advertises", before, 0, null);
      }

      await rival.attach(pane, 100, 30);
      await stage.settle();
      screen.faults.holdCloses = true;
      tick(150);
      await stage.settle();
      const decided = stage.core.size(pane);
      before = countOf();
      await rival.detach();
      await stage.settle();
      if (stage.core.size(pane) !== HEADLESS_TEXT) broken.push(`I11 repaint by only viewer: ${stage.core.size(pane)} with 0 viewers`);
      const asked = screen.attaches.length;
      screen.hooks.notice = () => {
        if (screen.state(pane) === "Opening" && screen.attaches.length === asked) screen.panes.notice({ type: "event", epoch: 0, seq: null, event: { type: "size", terminal: pane, data: { ...HEADLESS } }, changes: [] });
      };
      screen.release();
      await turns(2);
      screen.hooks.notice = undefined;
      if (countOf() - before !== 1 || sizeOf(latest(pane)) !== decided || !livePane(pane)) broken.push(`I11 repaint by only viewer: ${countOf() - before} attach(es), ${sizeOf(latest(pane))} vs ${decided}, ${screen.state(pane)}`);
      left("a repaint by the only viewer left", decided);
      await watch("a repaint by the only viewer left", countOf(), 0, null);

      await rival.attach(pane, 100, 30);
      await stage.settle();
      const hidden = shown.get(pane)!;
      shown.delete(pane);
      apply();
      await rival.detach();
      await stage.settle();
      shown.set(pane, hidden);
      apply();
      await turns(2);
      if (sizeOf(latest(pane)) !== wantedOf(pane) || !livePane(pane)) broken.push(`I11 other left while hidden: ${screen.state(pane)}, ${sizeOf(latest(pane))} vs ${wantedOf(pane)}`);
      left("the other viewer left while the pane was hidden", wantedOf(pane));
      check("the other viewer left while the pane was hidden");

      if (!deep) break probes;
      totals.deep++;
      await rival.attach(pane, 120, 40);
      rival.type("r");
      await turns(2);

      screen.faults.holdCloses = true;
      rival.resize(90, 28);
      await stage.settle();
      tick(150);
      await stage.settle();
      stage.core.emit("restarted", pane, stage.core.terminal(pane));
      await stage.settle();
      screen.release();
      await turns(2);
      if (sizeOf(latest(pane)) !== wantedOf(pane) || !livePane(pane)) broken.push(`I11 new shell during repaint: ${screen.state(pane)}, ${sizeOf(latest(pane))} vs ${wantedOf(pane)}`);
      check("a new shell during a repaint");

      rival.resize(91, 28);
      await stage.settle();
      reopenPane();
      await turns(2);
      if (sizeOf(latest(pane)) !== wantedOf(pane) || !livePane(pane)) broken.push(`I11 shown again during repaint: ${screen.state(pane)}, ${sizeOf(latest(pane))} vs ${wantedOf(pane)}`);
      check("shown again during a waiting repaint");

      await rival.detach();
      await stage.settle();
      await rival.attach(pane, 100, 30);
      rival.type("r");
      await stage.settle();
      stage.core.restart();
      await stage.settle();
      await reconnect();
      await turns(2);
      if (sizeOf(latest(pane)) !== wantedOf(pane) || stage.core.size(pane) !== wantedOf(pane) || !livePane(pane)) broken.push(`I11 new line during repaint: ${screen.state(pane)}, ${sizeOf(latest(pane))}, ${stage.core.size(pane)} vs ${wantedOf(pane)}`);
      check("a new line during a waiting repaint");

      for (let round = 0; round < PANE_REOPEN_LIMIT; round++) { drop(latest(pane)); await stage.settle(); }
      reopenPane();
      await stage.settle();
      drop(latest(pane));
      await turns(2);
      if (!livePane(pane)) broken.push(`I11 shown again: ${screen.state(pane)}`);
      check("shown again");

      stage.core.stop();
      await stage.settle();
      stage.core = new FakeHcCore(options);
      let again = "";
      while (again !== pane) again = stage.core.spawn().address;
      stage.core.setPaint(pane, { body: "\x1b[?1004h" });
      terminals = [pane];
      await reconnect();
      await turns(2);
      const [heard, report] = [stage.core.program(pane).receivedHex(), options.features ? "" : "1b5b49"];
      if (!livePane(pane) || heard !== report) broken.push(`I6 new core: ${screen.state(pane)}, heard "${heard}" vs "${report}"`);
      check("a new core");

      before = countOf();
      screen.faults.holdCalls = true;
      drop(latest(pane));
      await stage.settle();
      stage.core.program(pane).exit(3);
      await stage.settle();
      screen.release();
      await stage.settle();
      const ended = screen.panes.view(pane)?.state;
      if (countOf() !== before || ended?.kind !== "Ended" || ended.code !== 3) broken.push(`I11 late answer: ${screen.state(pane)} and ${countOf() - before} attach(es)`);
      check("a late answer");
    }
    for (const [em, feed] of fedBy) if (open(feed.attach) && !em.disposed && feed.next !== feed.attach.received.length) broken.push(`I13 emulator ${em.index} fed ${feed.next}/${feed.attach.received.length}`);
    check("the end");
  } catch (error) {
    throw new Error(`sequence seed ${seed} failed (replay: OVIS_TUI_MODEL_ONLY=${seed}) ${error instanceof Error ? error.message : String(error)}\nsteps: ${trace.join(" > ")}`);
  } finally { await stage.close(); }
}

const PAIR_SIZES = [[80, 24], [100, 30], [110, 35], [120, 40], [90, 28], [60, 20]] as const;
const [PAIR_ROUNDS, THREE_SHARE, LATE_SHARE, PAIR_STEPS] = [3, 0.25, 0.3, 7];
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] as const;

interface PairTotals { steps: number; rests: number; attaches: number; repaints: number; unshownAgain: number; inGap: number; sameTurn: number; takes: number; threeScreens: number; late: number; heldEvents: number; weakRests: number; restored: number }

async function pair(seed: number, totals: PairTotals): Promise<void> {
  const { random, chance, pick } = rng(seed);
  const variant = mulberry(seed ^ 0x57_57_57);
  const three = variant() < THREE_SHARE;
  const lateOrder = variant() < LATE_SHARE;
  const held = mulberry(seed ^ 0x1a_7e_1a);
  const options: FakeCoreOptions = chance(0.4) ? { version: "0.1.17", features: FEATURES_0_1_17 } : {};
  const core = new FakeHcCore(lateOrder ? { ...options, late: () => { const h = held() < 0.5; if (h) totals.heldEvents++; return h; } } : options);
  const stage = new Stage(core);
  const t = core.spawn().address;
  const screens: Screen[] = [await stage.screen(), await stage.screen()];
  if (three) { screens.push(await stage.screen()); totals.threeScreens++; }
  if (lateOrder) totals.late++;
  const weak = three || lateOrder;
  const rival: Rival = stage.rival();
  const broken: string[] = [];
  const trace: string[] = [];
  const name = (s: Screen) => "ABC"[screens.indexOf(s)]!;
  const rectangles = new Set<string>();
  const own = new Map(screens.map((s) => [s, { rect: null as string | null, advertised: null as string | null, changed: false, between: false, mayCarry: false }]));
  const shown = new Set<AttachRecord>();

  interface Viewer { size: string; sent: string; stamp: number | null; attached: number }
  const viewers = new Map<string, Viewer>();
  let ticks = 0;
  let lastViewed: string | null = null;
  const leader = (): Viewer | null => {
    let lead: Viewer | null = null;
    for (const v of viewers.values()) if (!lead || (v.stamp ?? -1) > (lead.stamp ?? -1) || ((v.stamp ?? -1) === (lead.stamp ?? -1) && v.attached > lead.attached)) lead = v;
    return lead;
  };
  const chosen = () => leader()?.size ?? null;
  const asking = new Map<number, { repaint: boolean }>();
  const answering = new Map<number, { size: string; sent: string; resumed: boolean }>();
  const see = (entry: FakeEntry): void => {
    if (entry.what === "call" && entry.method === "terminal.attach" && entry.params["terminal"] === t) {
      const asked = asking.get(entry.line);
      asking.delete(entry.line);
      const sent = paramsSize(entry.params);
      const copies = asked?.repaint === true && leader()?.stamp == null;
      answering.set(entry.line, { size: copies ? chosen() ?? lastViewed ?? sent : sent, sent, resumed: entry.params["resumed"] === true });
    } else if (entry.what === "reply" && entry.method === "terminal.attach") {
      const attach = answering.get(entry.line);
      answering.delete(entry.line);
      const channel = (entry.result as { channel?: number } | undefined)?.channel;
      if (attach && channel !== undefined) viewers.set(`${entry.line}:${channel}`, { size: attach.size, sent: attach.sent, stamp: attach.resumed ? null : ++ticks, attached: ++ticks });
    } else if (entry.what === "frame" && entry.from === "viewer") {
      const key = `${entry.line}:${entry.channel}`;
      const viewer = viewers.get(key);
      if (!viewer) return;
      if (entry.kind === FRAME_CLOSE) viewers.delete(key);
      else if (entry.kind === FRAME_DATA || (entry.kind === FRAME_FOCUS && entry.payload[0] === 1)) Object.assign(viewer, { size: viewer.sent, stamp: ++ticks });
      else if (entry.kind === FRAME_RESIZE && entry.payload.length >= 4) {
        viewer.size = viewer.sent = `${Buffer.from(entry.payload).readUInt16LE(0)}x${Buffer.from(entry.payload).readUInt16LE(2)}`;
        viewer.stamp = ++ticks;
      }
    } else if (entry.what === "event" && entry.type === "size") trace.push(`[${paramsSize(entry.data as Record<string, unknown>)}]`);
    lastViewed = chosen() ?? lastViewed;
  };
  const log = core.log as FakeEntry[];
  const push = log.push.bind(log);
  log.push = (...entries: FakeEntry[]) => { for (const e of entries) see(e); return push(...entries); };

  for (const screen of screens) {
    screen.hooks.attach = (record) => {
      const mine = own.get(screen)!;
      const size = paramsSize(record.params);
      if (record.params["resumed"] !== true || "observe" in record.params || "resize_notifications" in record.params) broken.push(`I-c ${name(screen)} attached with ${JSON.stringify(record.params)}`);
      if (mine.rect === null) broken.push(`${name(screen)} attached while it shows no pane`);
      const repaint = mine.advertised !== null && !mine.changed && !(mine.mayCarry && size === mine.rect);
      if (!repaint && size !== mine.rect) broken.push(`I8 ${name(screen)} advertises ${size}, not ${mine.rect}`);
      if (!repaint) rectangles.add(size);
      if (repaint && size === HEADLESS_TEXT) broken.push(`I-b ${name(screen)} repaint advertises ${HEADLESS_TEXT}`);
      const before = screen.attaches.at(-2);
      if (repaint && before && !shown.has(before) && before.closeAsked) totals.unshownAgain++;
      asking.set(record.line, { repaint });
      trace.push(`[${name(screen)} ${repaint ? "repaints at" : "attaches with"} ${size}]`);
      Object.assign(mine, { changed: false, between: false, mayCarry: false, advertised: size });
      totals.attaches++;
      if (repaint) totals.repaints++;
    };
    screen.hooks.call = (call: ChannelCall) => {
      const mine = own.get(screen)!;
      if (call.op === "close") Object.assign(mine, { between: true, mayCarry: mine.changed });
      if (call.op === "close" || call.op === "credit" || call.op === "facts" || (call.text === "FOCUS 0" && mine.rect === null)) return;
      if (call.input === null && call.op !== "writeAutomatic") broken.push(`I-c ${name(screen)} sent ${call.text} without input`);
      if (call.op === "resize") {
        if (call.text !== `RESIZE ${mine.rect}`) broken.push(`I-c ${name(screen)} sent ${call.text}, not ${mine.rect}`);
        totals.takes++;
      }
    };
  }

  const show = (screen: Screen, rect: string | null): void => {
    const mine = own.get(screen)!;
    if (rect === null) { Object.assign(mine, { rect: null, advertised: null, changed: false, between: false, mayCarry: false }); screen.show(); return; }
    if (rect === mine.rect) return;
    if (mine.between) mine.mayCarry = true;
    mine.changed = mine.advertised !== null && rect !== mine.advertised;
    mine.rect = rect;
    const [cols, rows] = rect.split("x").map(Number) as [number, number];
    screen.show([t, cols, rows]);
  };
  const type = (screen: Screen): void => {
    const mine = own.get(screen)!;
    if (!screen.type("k")[0]!.sent) return;
    mine.advertised = mine.rect;
    if (mine.rect !== null) rectangles.add(mine.rect);
    mine.changed = false;
  };
  const pass = (): void => {
    for (const s of screens) { s.pass(); const r = s.attaches.at(-1); if (r && s.panes.view(t)?.state.kind === "Live") shown.add(r); }
  };
  const fire = (): void => {
    if (screens.filter((s) => s.panes.deadlines().has("reattach") && s.panes.deadlines().get("reattach")! <= stage.clock.now).length >= 2) totals.sameTurn++;
    const order = screens.length === 2 ? (chance(0.5) ? screens : [screens[1]!, screens[0]!]) : ORDERS[Math.floor(variant() * ORDERS.length)]!.map((at) => screens[at]!);
    for (const s of order) s.fire();
  };
  const size = () => pick(PAIR_SIZES).join("x");
  const between = () => screens.some((s) => { const k = s.panes.view(t)?.state.kind; return k === "Closing" || k === "Opening"; });

  const draw = weighted([
    [12, () => { const s = pick(screens); const r = size(); if (own.get(s)!.rect === null) return `${name(s)} is out`; if (between()) totals.inGap++; show(s, r); return `${name(s)}'s window ${r}`; }],
    [12, () => { const ms = pick([0, 50, 149, 150, 150, 151]); stage.clock.now += ms; fire(); return `${ms} ms`; }],
    [5, () => { pass(); return "pass"; }],
    [4, () => { const s = pick(screens); type(s); return `${name(s)} types`; }],
    [8, async () => {
      const [cols, rows] = pick(PAIR_SIZES);
      if (between()) totals.inGap++;
      if (!rival.attached) { rectangles.add(`${cols}x${rows}`); await rival.attach(t, cols, rows); return `driver attaches ${cols}x${rows}`; }
      const k = random();
      if (k < 0.45) { rectangles.add(`${cols}x${rows}`); rival.resize(cols, rows); return `driver resizes ${cols}x${rows}`; }
      if (k < 0.6) { rival.type("r"); return "driver types"; }
      await rival.detach();
      return "driver leaves";
    }],
    [2, () => { const s = pick(screens); if (own.get(s)!.rect === null) { show(s, size()); return `${name(s)} returns`; } show(s, null); return `${name(s)} leaves`; }],
    [4, () => { const s = pick(screens); s.faults.holdCloses = true; return `${name(s)} holds CLOSE`; }],
    [2, () => { const s = pick(screens); s.faults.holdReplies = true; return `${name(s)} holds replies`; }],
    [5, () => { const s = pick(screens); s.release(); return `${name(s)} releases`; }],
  ] as [number, () => string | Promise<string>][], random);

  const wire = () => `${core.calls().filter((c) => c.method === "terminal.attach").length} attaches, ${core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.kind !== 1).length} frames, ${core.events(t, "size").length} size events, ${core.size(t)}`;
  const fail = (after: string) => { if (broken.length > 0) throw new Error(`after "${after}": ${broken.slice(0, 4).join(" | ")}`); };

  const rest = async (label: string, counted = true): Promise<void> => {
    for (const s of screens) s.release();
    await stage.settle();
    let still = "";
    for (let turn = 0; turn < 10; turn++) {
      stage.clock.now += 150;
      for (const s of screens) s.fire();
      await stage.settle();
      pass();
      await stage.settle();
      if (turn === 4) still = wire();
      if (turn > 4 && wire() !== still) broken.push(`I-d ${label}, turn ${turn}: ${wire()} vs ${still}`);
    }
    const [expected, actual] = [chosen(), core.size(t)];
    if (weak && expected !== null && leader()?.stamp == null) {
      totals.weakRests++;
      if (!rectangles.has(actual)) broken.push(`I-a (weak) ${label}: ${actual} not in (${[...rectangles].join(", ")})`);
    } else if (expected !== null && actual !== expected) broken.push(`I-a ${label}: ${actual} vs ${expected}`);
    if (expected === null && actual !== HEADLESS_TEXT) broken.push(`I-a ${label}: 0 viewers at ${actual}`);
    if (expected !== null && actual === HEADLESS_TEXT) broken.push(`I-b ${label}: viewed at ${HEADLESS_TEXT}`);
    for (const s of screens) {
      if (own.get(s)!.rect === null) continue;
      const view = s.panes.view(t);
      if (view?.state.kind !== "Live") broken.push(`${label}: ${name(s)} is ${s.state(t)}`);
      else if (!view.actual || fmtSize(view.actual.cols, view.actual.rows) !== actual) broken.push(`I10 ${label}: ${name(s)} holds ${JSON.stringify(view.actual)} vs ${actual}`);
    }
    if (counted) totals.rests++;
    trace.push("rest");
    fail(label);
  };

  const restores = async (): Promise<void> => {
    const ready = screens.filter((s) => own.get(s)!.rect !== null && s.panes.view(t)?.state.kind === "Live");
    if (!ready.length) return;
    const s = ready[Math.floor(variant() * ready.length)]!;
    const rect = own.get(s)!.rect!;
    const view = s.view(t);
    const resize = view.advertised && fmtSize(view.advertised.cols, view.advertised.rows) === rect ? [] : [`RESIZE ${rect}`];
    const from = s.calls.length;
    type(s);
    const made = s.calls.slice(from).filter((c) => c.op !== "credit" && c.text !== "FOCUS 1").map((c) => c.text.startsWith("DATA ") ? "DATA" : c.text);
    if (JSON.stringify(made) !== JSON.stringify([...resize, "DATA"])) broken.push(`next key in ${name(s)} sent ${made.join(", ")}`);
    trace.push(`${name(s)} types`);
    await rest("after the next key", false);
    if (core.size(t) !== rect) broken.push(`next key in ${name(s)}: ${core.size(t)} vs ${rect}`);
    totals.restored++;
    fail("the next key");
  };

  try {
    for (const s of screens) { s.panes.focus(t); show(s, size()); }
    await stage.settle();
    pass();
    await stage.settle();
    for (let round = 0; round < PAIR_ROUNDS; round++) {
      for (let step = 0; step < PAIR_STEPS; step++) {
        const did = await (draw()[1] as () => string | Promise<string>)();
        trace.push(did);
        if (!chance(0.33)) await stage.settle();
        totals.steps++;
        fail(did);
      }
      await stage.settle();
      fail("the steps");
      await rest(`round ${round + 1}`);
    }
    if (weak) await restores();
  } catch (error) {
    throw new Error(`two-screen sequence seed ${seed} failed (replay: OVIS_TUI_MODEL_PAIR=${seed}) ${error instanceof Error ? error.message : String(error)}\nsteps: ${trace.join(" > ")}`);
  } finally { await stage.close(); }
}

it(`${PAIR ? 1 : PAIRS} seeded sequences of two screens on one terminal rest at the size the last viewer chose (seed ${PAIR ?? SEED})`, async () => {
  const totals: PairTotals = { steps: 0, rests: 0, attaches: 0, repaints: 0, unshownAgain: 0, inGap: 0, sameTurn: 0, takes: 0, threeScreens: 0, late: 0, heldEvents: 0, weakRests: 0, restored: 0 };
  const seeds = PAIR ? [Number(PAIR)] : Array.from({ length: PAIRS }, (_, index) => SEED * 1_000_003 + index);
  for (const seed of seeds) await pair(seed, totals);
  console.log(`pane model, two screens: seed ${PAIR ?? SEED}, ${seeds.length} sequences, ${JSON.stringify(totals)}`);
  if (!PAIR) {
    expect(totals.rests).toBe(PAIRS * PAIR_ROUNDS);
    expect(totals.repaints).toBeGreaterThan(PAIRS);
    expect(totals.inGap).toBeGreaterThan(PAIRS / 10);
    expect(totals.sameTurn).toBeGreaterThan(PAIRS / 10);
    expect(totals.unshownAgain).toBeGreaterThan(0);
    expect([totals.threeScreens, totals.late, totals.heldEvents, totals.weakRests, totals.restored].every((c) => c > 0)).toBe(true);
  }
}, 1_500_000);

it(`${ONLY ? 1 : SEQUENCES} seeded sequences keep every invariant after every step (seed ${ONLY ?? SEED})`, async () => {
  const totals: Totals = { steps: 0, attaches: 0, lives: 0, accepted: 0, refused: 0, takes: 0, reattaches: 0, lines: 0, settled: 0, handedBack: 0, deep: 0 };
  const seeds = ONLY ? [Number(ONLY)] : Array.from({ length: SEQUENCES }, (_, index) => SEED * 100_003 + index);
  for (const [index, seed] of seeds.entries()) await sequence(seed, totals, ONLY !== undefined || index % 4 === 0);
  console.log(`pane model: seed ${ONLY ?? SEED}, ${seeds.length} sequences, ${JSON.stringify(totals)}`);
  if (!ONLY) {
    expect(totals.steps).toBe(SEQUENCES * STEPS);
    expect(totals.lives).toBeGreaterThan(SEQUENCES * 2);
    expect(totals.accepted).toBeGreaterThan(SEQUENCES * 2);
    expect(totals.refused).toBeGreaterThan(SEQUENCES * 2);
    expect(totals.takes).toBeGreaterThan(SEQUENCES / 20);
    expect(totals.reattaches).toBeGreaterThan(SEQUENCES);
    expect(totals.settled).toBeGreaterThan(SEQUENCES * 0.9);
    expect(totals.handedBack).toBeGreaterThan(SEQUENCES * 0.2);
    expect(totals.deep).toBeGreaterThan(SEQUENCES * 0.2);
  }
}, 1_500_000);
