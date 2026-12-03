import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAME_AUTOMATIC_INPUT, FRAME_CLOSE, FRAME_CREDIT, FRAME_DATA, FRAME_RESIZE, HcConnection, HcError, HcReplyError } from "../server/herdr-core/connection.ts";
import { CREDIT_WINDOW, FakeHcCore } from "../server/herdr-core/core.fake.ts";
import { type OvisLayout, OVIS_LAYOUT_DOC, OVIS_LAYOUT_SCHEMA } from "../server/herdr-core/layout-doc.ts";
import { WORKSPACE_NAME_LABEL } from "../server/herdr-core/snapshot.ts";
import { REATTACH_DEADLINE } from "./core/pane.ts";
import { type LoopEnd, startLoop } from "./loop.ts";
import { BEHIND_WRITE_BYTES, BEHIND_WRITE_EVENTS, FIRST_CLAIM_MS, FRAME_PASS_MS, HOLD_RELEASE_MS, LAYOUT_SHOWN_WAIT_MS, NOTICE_SHOW_MS, PASS_CREDIT_BYTES, PASTE_ABANDON_MS, PASTE_LIMIT_BYTES, QUIT_BOUND_MS, RECONNECT_MOST_MS, RESIZE_SETTLE_MS } from "./model/deadlines.ts";
import { focused } from "./model/focus.ts";
import { ending, EXIT_FAILED } from "./start.ts";
import { demo } from "./testing/fixtures/demo.ts";
import { place } from "./testing/fixtures/fixture.ts";
import { SCALE_LARGEST_TAB, SCALE_TERMINALS, SCALE_WORKSPACES, scale } from "./testing/fixtures/scale.ts";
import { HeadlessHost } from "./testing/headless-host.ts";
import { ManualClock, Run, type RunOptions } from "./testing/run.ts";
import { ViewStore } from "./view-store.ts";

const TEST_MS = 120_000;
const SOAK_MS = 600_000;
const OWN_HEAP_GROWTH_BYTES = 2 * 1024 * 1024;
const OFFLINE_CODE = "no_core";
const SETTLE_TURNS = 2_000;
const NEW_WORKSPACE = "\x02N";
const encoder = new TextEncoder();

const runs: Run[] = [];
afterEach(async () => { for (const run of runs.splice(0)) await run.close(); });

async function start(options: RunOptions): Promise<Run> {
  const run = await Run.start(options);
  runs.push(run);
  return run;
}

async function liveRun(options: RunOptions = { fixture: demo }, advance = 1): Promise<Run> {
  const run = await start(options);
  await run.live();
  if (advance > 0) await run.advance(advance);
  return run;
}

async function withRun<T>(options: RunOptions, fn: (run: Run) => Promise<T>): Promise<T> {
  const run = await Run.start(options);
  try { return await fn(run); } finally { await run.close(); }
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), prefix));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const hex = (text: string): string => Buffer.from(text).toString("hex");
const zoomDoc = (zoomed: string | null, panes = ["t1", "t2"]) => {
  const root = panes.slice(1).reduce<unknown>((tree, leaf) => ({ split: "right", ratio: 0.5, first: tree, second: { leaf } }), { leaf: panes[0] });
  return { schema: 1, workspaces: [{ id: "w", tabs: [{ id: "t", root, zoomed }] }] };
};

function oneTab(count: number, zoomed = false): FakeHcCore {
  const core = new FakeHcCore();
  const panes = Array.from({ length: count }, (_, n) => place(core, { space: "w", spaceName: "w", tab: "t", tabName: "t" }, `pane ${n}\r\n`));
  if (zoomed) core.docs.set(OVIS_LAYOUT_DOC, { value: zoomDoc(panes[0]!, panes), version: 1 });
  return core;
}

function agentPair(): FakeHcCore {
  const core = oneTab(2);
  for (const t of ["t1", "t2"]) core.reportStatus(t, { state: "idle", app: "claude" });
  return core;
}

function zoomedElsewhere(): FakeHcCore {
  const core = new FakeHcCore();
  place(core, { space: "a", spaceName: "a", tab: "atab", tabName: "atab" }, "a\r\n");
  for (const n of [0, 1]) place(core, { space: "b", spaceName: "b", tab: "btab", tabName: "btab" }, `b ${n}\r\n`);
  core.reportStatus("t3", { state: "blocked", app: "claude" });
  const beside = { split: "right", ratio: 0.5, first: { leaf: "t2" }, second: { leaf: "t3" } };
  core.docs.set(OVIS_LAYOUT_DOC, { value: { schema: 1, workspaces: [{ id: "a", tabs: [{ id: "atab", root: { leaf: "t1" }, zoomed: null }] }, { id: "b", tabs: [{ id: "btab", root: beside, zoomed: "t2" }] }] }, version: 1 });
  return core;
}

const claimedEmpty = (claim: Record<string, unknown> = { opening: true, until: FIRST_CLAIM_MS }): FakeHcCore => {
  const core = new FakeHcCore();
  core.docs.set(OVIS_LAYOUT_DOC, { value: { schema: OVIS_LAYOUT_SCHEMA, workspaces: [], first_workspace: claim }, version: 1 });
  return core;
};

async function endTurn(run: Run, terminal: string): Promise<void> {
  run.core.reportStatus(terminal, { state: "working", app: "claude" });
  run.core.reportStatus(terminal, { state: "idle", app: "claude" });
  await run.advance(20);
}

async function seenLabels(run: Run): Promise<Record<string, string | null>> {
  const client = new HcConnection(() => run.core.transport());
  try {
    const { terminals } = await client.call("terminal.list", { all: true });
    return Object.fromEntries(terminals.map((t) => [t.address, t.labels?.["herdr.seen"] ?? null]));
  } finally { client.close(); }
}

const channelOf = (run: Run, terminal: string): number => run.core.viewers(terminal).at(-1)!.channel;
const sentTo = (run: Run, terminal: string): string => Buffer.concat(run.core.log.flatMap((e) =>
  e.what === "frame" && e.from === "viewer" && e.terminal === terminal && (e.kind === FRAME_DATA || e.kind === FRAME_AUTOMATIC_INPUT) ? [e.payload] : [])).toString("hex");
const received = (run: Run): Record<string, string> => Object.fromEntries([...new Set(run.core.log.flatMap((e) =>
  e.what === "frame" && e.from === "viewer" && (e.kind === FRAME_DATA || e.kind === FRAME_AUTOMATIC_INPUT) && e.terminal !== null ? [e.terminal] : []))].sort().map((t) => [t, sentTo(run, t)]));
const clipsOf = (run: Run): string[] => [...run.host.output().matchAll(/\x1b]52;c;([A-Za-z0-9+/=]+)\x1b\\/g)].map((m) => Buffer.from(m[1]!, "base64").toString());
const framesOf = (run: Run, kind: number, from = 0) => run.sent.slice(from).filter((f) => f.kind === kind && f.channel !== 0);
const megabyte = (fill: string) => fill.repeat(1024 * 1024 / fill.length);
const callsOf = (run: Run, ...methods: string[]) => run.core.calls().filter(({ method }) => methods.includes(method));
const noticeCodes = (run: Run) => run.loop.model().notices.map(({ code }) => code);
const noticeReasons = (run: Run) => run.loop.model().notices.map(({ code, data }) => [code, data["reason"]]);
const droppedReasons = (run: Run) => run.loop.model().notices.filter(({ code }) => code === "input_dropped").map(({ data }) => data["reason"]);
const focusedId = (run: Run) => { const m = run.loop.model(); return focused(m.world, m.focus).pane?.id ?? null; };
const select = (run: Run, kind: "workspace" | "tab" | "pane", id: string) => run.loop.dispatch({ type: "select", target: { kind, id }, at: run.clock.current });
const setKeys = (run: Run, keys: Record<string, string>) => run.loop.dispatch({ type: "keys", keys, at: run.clock.current });
const trackDone = (run: Run) => { let how: LoopEnd | null = null; void run.loop.done.then((end) => { how = end; }); return { ended: () => how !== null, how: () => how }; };

async function settled(run: Run): Promise<void> {
  await run.advance(200);
  await run.settle();
  const drawn = () => !run.loop.panes.deadlines().has(REATTACH_DEADLINE) &&
    run.loop.panes.views().filter((v) => !v.covered).every((v) => v.state.kind !== "Opening" && v.state.kind !== "Painting");
  for (let waited = 0; !drawn() && waited < 2_000; waited += FRAME_PASS_MS) { await run.advance(FRAME_PASS_MS); await run.settle(); }
  expect(drawn()).toBe(true);
  await run.advance(FRAME_PASS_MS);
  await run.settle();
  await run.advance(1);
}

async function checkByteSplits<T>(bytes: Uint8Array, run: (reads: Uint8Array[]) => Promise<T>, label: Record<string, unknown>, joined: T, project: (v: T) => unknown = (v) => v): Promise<void> {
  const want = project(joined);
  expect({ ...label, outcome: project(await run([...bytes].map((b) => Uint8Array.of(b)))) }).toEqual({ ...label, outcome: want });
  for (let cut = 1; cut < bytes.length; cut++) expect({ ...label, cut, outcome: project(await run([bytes.slice(0, cut), bytes.slice(cut)])) }).toEqual({ ...label, cut, outcome: want });
}

async function checkStrSplits<T>(text: string, run: (reads: string[]) => Promise<T>, label: Record<string, unknown>, joined: Awaited<T>): Promise<void> {
  expect({ ...label, outcome: await run([...text]) }).toEqual({ ...label, outcome: joined });
  for (let cut = 1; cut < text.length; cut++) expect({ ...label, cut, outcome: await run([text.slice(0, cut), text.slice(cut)]) }).toEqual({ ...label, cut, outcome: joined });
}

it("a refused picker jump under another tab's zoom does not become the last pane", async () => {
  const run = await liveRun({ core: zoomedElsewhere() }, 0);
  setKeys(run, { last_pane: "prefix+y" });
  await run.advance(1);
  run.core.conflictNext(2);
  run.type("\x02g/claude\r\r");
  await run.settle();
  expect([noticeCodes(run).includes("layout_conflict"), focusedId(run), run.loop.model().focus.previous]).toEqual([true, "t2", null]);
  await run.advance(1);
  await run.keys("ctrl+b,y");
  expect(focusedId(run)).toBe("t2");
}, TEST_MS);

it("a refused picker jump preserves the previous pane even when the destination zoom shows it", async () => {
  const run = await liveRun({ core: zoomedElsewhere() }, 0);
  for (const id of ["t2", "t1"]) { select(run, "pane", id); await run.settle(); }
  expect(run.loop.model().focus.previous).toBe("t2");
  run.core.conflictNext(2);
  run.type("\x02g/claude\r\r");
  await run.settle();
  expect([noticeCodes(run).includes("layout_conflict"), focusedId(run), run.loop.model().focus.previous]).toEqual([true, "t2", "t2"]);
}, TEST_MS);

describe("the loop", () => {
  it("nothing in, nothing out: an idle screen writes nothing and keeps only the line's silence watch", async () => {
    const run = await liveRun({ fixture: demo }, 1_000);
    const written = run.host.bytes().length;
    const panes = new Set(run.core.viewers().map((v) => v.channel));
    const frames = run.sent.filter((f) => panes.has(f.channel)).length;
    await run.advance(10 * 60_000);
    expect([run.host.bytes().length, run.sent.filter((f) => panes.has(f.channel)).length, run.clock.armed(), run.loop.report().due, run.clock.maxArmed])
      .toEqual([written, frames, 1, ["link:silence"], 1]);
  }, TEST_MS);

  it("nothing in, nothing out: with no core it ends at once, with no timer and nothing written", () => withTempDir("loop-", async (folder) => {
    const [host, clock] = [new HeadlessHost(), new ManualClock()];
    const end = await startLoop({ host, clock, socket: join(folder, "none.sock"), keys: undefined }).done;
    expect(end).toMatchObject({ kind: "no_core", code: "no_core" });
    expect([clock.armed(), clock.maxArmed, host.log()]).toEqual([0, 0, []]);
  }), TEST_MS);

  it("rate: a pane that never stops writing gets a frame pass at most every 8 ms", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    const [from, passes] = [run.writeTimes.length, run.loop.report().passes];
    for (let n = 0; n < 200; n++) { run.core.program("t1").output(`line ${n}\r\n`); await run.advance(1); }
    const times = run.writeTimes.slice(from);
    expect(times.length).toBeGreaterThan(10);
    for (let at = 1; at < times.length; at++) expect(times[at]! - times[at - 1]!).toBeGreaterThanOrEqual(FRAME_PASS_MS);
    expect(run.loop.report().passes - passes).toBeLessThanOrEqual(Math.ceil(200 / FRAME_PASS_MS) + 1);
    expect([run.clock.maxArmed, FRAME_PASS_MS, PASS_CREDIT_BYTES, QUIT_BOUND_MS]).toEqual([1, 8, 512 * 1024, 2_000]);
  }, TEST_MS);

  it("credit follows passes: none between passes, none past the window, then at most 512 KiB a pass", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    const [credited, recv] = [run.core.credited("t1"), run.core.dataTo("t1").join("").length];
    run.core.program("t1").output(megabyte("abcdefgh\r\n"));
    await run.settle();
    expect(run.core.credited("t1")).toBe(credited);
    expect(run.core.dataTo("t1").join("").length - recv).toBeLessThanOrEqual(CREDIT_WINDOW);
    for (let pass = 0; pass < 8; pass++) {
      const [before, sent] = [run.core.credited("t1"), run.sent.length];
      await run.advance(FRAME_PASS_MS);
      expect(framesOf(run, FRAME_CREDIT, sent).length).toBeLessThanOrEqual(1);
      expect(run.core.credited("t1") - before).toBeLessThanOrEqual(PASS_CREDIT_BYTES);
    }
    expect(run.core.credited("t1")).toBeGreaterThan(credited);
  }, TEST_MS);

  it("credit follows passes: the focused pane first, and no pass hands out more than 512 KiB", async () => {
    const run = await liveRun({ core: oneTab(3) }, 0);
    select(run, "pane", "t3");
    await run.advance(1);
    for (const t of ["t1", "t2", "t3"]) run.core.program(t).output(megabyte("0123456789abcde\n"));
    await run.settle();
    const [focusedCh, sent] = [channelOf(run, "t3"), run.sent.length];
    await run.advance(FRAME_PASS_MS);
    const credits = framesOf(run, FRAME_CREDIT, sent);
    expect(credits[0]?.channel).toBe(focusedCh);
    expect(credits.reduce((sum, f) => sum + Buffer.from(f.payload).readUInt32LE(0), 0)).toBeLessThanOrEqual(PASS_CREDIT_BYTES);
    expect(credits.length).toBeLessThan(3);
  }, TEST_MS);

  it("credit follows passes: a pane covered by a zoom gets none, and none leaves while the frame's write is in progress", async () => {
    const run = await liveRun({ core: oneTab(2, true) }, 0);
    expect(run.loop.panes.view("t2")?.covered).toBe(true);
    run.core.program("t2").output(megabyte("covered!\r\n"));
    run.core.program("t1").output("shown\r\n");
    await run.advance(100);
    expect(run.core.credited("t2")).toBe(0);
    let during = -1;
    const [before, credits] = [run.core.credited("t1"), framesOf(run, FRAME_CREDIT).length];
    run.host.duringNextWrite(() => { during = framesOf(run, FRAME_CREDIT).length; });
    run.core.program("t1").output("more\r\n");
    await run.advance(FRAME_PASS_MS * 2);
    expect(during).toBe(credits);
    expect(run.core.credited("t1")).toBeGreaterThan(before);
  }, TEST_MS);

  it("hold: a pane inside its program's synchronized update keeps its picture until the hold ends or 1 s passed; others draw; credit flows", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    const credited = run.core.credited("t1");
    run.core.program("t1").output("\x1b[?2026hHELD-A");
    run.core.program("t2").output("FREE-B");
    await run.advance(50);
    expect([run.grid().join("\n").includes("FREE-B"), run.grid().join("\n").includes("HELD-A"), run.core.credited("t1") > credited]).toEqual([true, false, true]);
    await run.advance(HOLD_RELEASE_MS);
    expect(run.grid().join("\n")).toContain("HELD-A");
    run.core.program("t2").output("\x1b[?2026hHELD-B");
    await run.advance(50);
    expect(run.grid().join("\n")).not.toContain("HELD-B");
    run.core.program("t2").output("\x1b[?2026l");
    await run.advance(50);
    expect(run.grid().join("\n")).toContain("HELD-B");
  }, TEST_MS);

  it("a paste over the limit is refused; the input layer is reset only once no read brought an event for the named wait", async () => {
    const run = await liveRun();
    run.type(`\x1b[200~${"a".repeat(PASTE_LIMIT_BYTES + 10)}`);
    await run.settle();
    expect(noticeCodes(run)).toContain("paste_refused");
    for (let piece = 0; piece < 3; piece++) { await run.advance(PASTE_ABANDON_MS - 500); run.type("bbbb"); await run.settle(); }
    await run.advance(PASTE_ABANDON_MS - 1);
    expect([run.loop.report().actions.includes("paste_reset"), run.core.program("t1").receivedHex()]).toEqual([false, ""]);
    await run.advance(1);
    expect(run.loop.report().actions).toContain("paste_reset");
    await run.keys("k");
    await run.advance(20);
    expect(run.core.program("t1").receivedHex()).toBe(hex("k"));
  }, TEST_MS);

  it("a paste begun in the read that ends a refused paste is framed whole, however long it pauses", async () => {
    const run = await liveRun();
    run.type(`\x1b[200~${"a".repeat(PASTE_LIMIT_BYTES + 10)}`);
    await run.settle();
    expect(noticeCodes(run)).toContain("paste_refused");
    run.type("aaa\x1b[201~\x1b[200~first ");
    await run.advance(PASTE_ABANDON_MS * 2);
    run.type("second\x1b[201~");
    await run.advance(20);
    expect([run.loop.report().actions.includes("paste_reset"), Buffer.from(run.core.program("t1").receivedHex(), "hex").toString()]).toEqual([false, "first second"]);
  }, TEST_MS);

  it("the loop draws for the host's colour depth: an RGB cell leaves as RGB on a truecolour host, as a palette colour on a 256-colour one", async () => {
    for (const [colorTerm, written, never] of [["truecolor", "38;2;95;135;175", "38;5;67"], ["", "38;5;67", "38;2;"]] as const) {
      const run = await liveRun({ fixture: demo, colorTerm }, 0);
      const checkRgb = async (tag: string) => {
        const from = run.host.output().length;
        run.core.program("t1").output(`\x1b[38;2;95;135;175m${tag}\x1b[0m\r\n`);
        await run.advance(50);
        const frame = run.host.output().slice(from);
        expect([colorTerm, tag, frame.includes(tag), frame.includes(written), frame.includes(never)]).toEqual([colorTerm, tag, true, true, false]);
      };
      await checkRgb("RGB-CELL");
      run.host.resize(100, 30);
      await run.advance(1_000);
      await run.live();
      await checkRgb("RGB-AGAIN");
    }
  }, TEST_MS);

  it("quit detaches: CLOSE on every channel, no terminal killed or removed, the terminal given back", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    await run.keys("ctrl+b,q");
    await run.advance(100);
    expect([
      await run.loop.done,
      run.core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.kind === FRAME_CLOSE).length,
      callsOf(run, "terminal.kill", "terminal.rm"),
      ["t1", "t2", "t3", "t4"].map((t) => run.core.terminal(t).state),
      run.host.log().at(-1),
    ]).toEqual([{ kind: "quit" }, 3, [], ["live", "live", "live", "live"], "raw off"]);
  }, TEST_MS);

  it("a refused clipboard write ends the screen as gone without recording or drawing a copied notice", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    await run.keys("press@27:2,drag@30:2");
    await run.advance(FRAME_PASS_MS);
    const [writes, drawn] = [run.host.writeAttempts(), run.host.output()];
    run.host.failWrites("EIO");
    await run.keys("release@30:2");
    await run.advance(QUIT_BOUND_MS);
    expect([await run.loop.done, run.host.writeAttempts(), run.host.output(), noticeCodes(run).includes("copied")])
      .toEqual([{ kind: "gone", why: "write-failed" }, writes + 1, drawn, false]);
  }, TEST_MS);

  it("quit detaches when giving the terminal back fails: done settles within the bound, a quit with the write's code", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    const done = trackDone(run);
    run.host.failWrites("EBADF");
    run.type("\x02q");
    await run.advance(QUIT_BOUND_MS);
    expect([done.how(), run.loop.report().leaveError, run.sent.filter((f) => f.kind === FRAME_CLOSE).length, callsOf(run, "terminal.kill", "terminal.rm"), ["t1", "t2", "t3", "t4"].map((t) => run.core.terminal(t).state)])
      .toEqual([{ kind: "quit", leaveError: "EBADF" }, "EBADF", 3, [], ["live", "live", "live", "live"]]);
  }, TEST_MS);

  it("a detach behind a layout write leaves within the quit bound: with the core silent mid-close, the prefix and q", async () => {
    const run = await liveRun();
    run.muted = true;
    const done = trackDone(run);
    run.type("\x02x");
    await run.advance(20);
    run.type("\x02q");
    await run.advance(QUIT_BOUND_MS + 100);
    expect([done.ended(), await run.loop.done, callsOf(run, "terminal.kill", "terminal.rm")]).toEqual([true, { kind: "quit" }, []]);
  }, TEST_MS);

  it("a detach behind an action in the same read leaves within the quit bound behind a layout write too", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    setKeys(run, { prefix: "-" });
    await run.advance(1);
    run.muted = true;
    const done = trackDone(run);
    run.type("-x");
    await run.advance(20);
    run.type("-z-q");
    await run.advance(QUIT_BOUND_MS + 100);
    expect([done.ended(), await run.loop.done]).toEqual([true, { kind: "quit" }]);
  }, TEST_MS);

  it("a menu choice passes the rest of its read on: an entry chosen by Enter, then text and Enter, alike read whole, split and a byte at a time", async () => {
    const outcome = (reads: string[]) => withRun({ fixture: demo }, async (run) => {
      await run.live();
      await run.advance(1);
      for (const read of reads) {
        run.type(read);
        await run.advance(200);
        await run.settle();
        await run.advance(FRAME_PASS_MS);
        await run.settle();
        await run.advance(1);
      }
      const m = run.loop.model();
      return { focus: m.focus, overlays: m.overlays.map((o) => o.kind), received: ["t1", "t2", "t3", "t4"].map((t) => run.core.program(t).receivedHex()) };
    });
    const bytes = "\x02\r\rz\r";
    const joined = await outcome([bytes]);
    expect(joined.received).toEqual([hex("z\r"), "", "", ""]);
    await checkStrSplits(bytes, outcome, {}, joined);
  }, TEST_MS);

  it("a second layout action read while one is under way is refused as busy: a close pressed twice ends only the pane it was pressed on", async () => {
    const run = await liveRun();
    run.type("\x02x");
    run.type("\x02x");
    await settled(run);
    expect([callsOf(run, "terminal.kill").map(({ params }) => params["terminal"]), run.core.terminal("t2").state, run.loop.model().notices.map(({ code, data }) => [code, data["action"]])])
      .toEqual([["t1"], "live", [["layout_busy", "close_pane"]]]);
  }, TEST_MS);

  it("a refused layout action's keys are taken, not replayed: with two panes, close twice, then Enter reaches the survivor", async () => {
    for (const [reads, answerFirst] of [[["\x02x\x02x"], false], [["\x02x", "\x02x"], false], [["\x02x\x02x"], true], [["\x02x", "\x02x"], true]] as const) {
      const run = await liveRun({ core: oneTab(2) });
      run.core.holdingEvents = answerFirst;
      for (const read of reads) run.type(read);
      await settled(run);
      run.core.releaseEvents();
      await settled(run);
      run.type("\r");
      await settled(run);
      expect([reads, callsOf(run, "terminal.kill").map(({ params }) => params["terminal"]), run.loop.report().mode.overlays, sentTo(run, "t2"), noticeCodes(run).includes("layout_busy")])
        .toEqual([reads, ["t1"], [], hex("\r"), true]);
    }
  }, TEST_MS);

  it("refusing a dialog or mode opener leaves its plain tail for the survivor", async () => {
    for (const [keys, tail, refused] of [[["\x02Dy"], "y", "close_workspace"], [["\x02D", "y"], "y", "close_workspace"], [["\x02wm"], "m", "workspace_picker"], [["\x02w", "m"], "m", "workspace_picker"], [["\x02[y"], "y", "copy_mode"], [["\x02[", "y"], "y", "copy_mode"]] as const) {
      for (const answerFirst of [false, true]) {
        const label = { keys, answerFirst };
        const run = await liveRun({ core: oneTab(2) });
        run.core.holdingEvents = answerFirst;
        run.type("\x02x");
        for (const key of keys) run.type(key);
        await settled(run);
        run.core.releaseEvents();
        await settled(run);
        expect([label, run.loop.report().mode.overlays, run.loop.model().mode.name, run.loop.model().notices.filter(({ code }) => code === "layout_busy").map(({ data }) => data["action"])])
          .toEqual([label, [], "terminal", [refused]]);
        run.type("\r");
        await settled(run);
        expect([label, callsOf(run, "terminal.kill").map(({ params }) => params["terminal"]), sentTo(run, "t2")]).toEqual([label, ["t1"], hex(tail + "\r")]);
        await run.close();
      }
    }
  }, TEST_MS);

  it("input behind a close goes to the pane focus moves to once the closed pane left the world, whichever came first", async () => {
    for (const panes of [2, 3]) for (const answerFirst of [false, true]) for (const reads of [["\x02xabc"], ["\x02x", "abc"]]) {
      const run = await liveRun({ core: oneTab(panes) });
      const label = { panes, answerFirst, reads };
      run.core.holdingEvents = answerFirst;
      for (const read of reads) run.type(read);
      await settled(run);
      expect([label, callsOf(run, "terminal.rm").length, sentTo(run, "t1")]).toEqual([label, 1, ""]);
      run.core.releaseEvents();
      await settled(run);
      expect([label, run.loop.model().focus.panes["t"], sentTo(run, "t1"), sentTo(run, "t2"), noticeCodes(run)]).toEqual([label, "t2", "", hex("abc"), []]);
      await run.close();
    }
  }, TEST_MS);

  it("input behind a close whose pane never leaves the world is refused once the wait ends, and reaches no pane", async () => {
    const run = await liveRun({ core: oneTab(2) });
    run.core.holdingEvents = true;
    run.type("\x02xabc");
    await settled(run);
    await run.advance(LAYOUT_SHOWN_WAIT_MS);
    expect([sentTo(run, "t1"), sentTo(run, "t2"), noticeReasons(run)]).toEqual(["", "", [["input_dropped", "not_closed"]]]);
    run.core.releaseEvents();
    await settled(run);
    run.type("d");
    await settled(run);
    expect([sentTo(run, "t1"), sentTo(run, "t2")]).toEqual(["", hex("d")]);
  }, TEST_MS);

  it("a close preflight timeout releases held text to the original pane without ending any terminal", async () => {
    for (const reads of [["\x02xabc"], ["\x02x", "abc"]]) {
      const run = await liveRun({ core: oneTab(2) });
      const call = run.loop.link.call.bind(run.loop.link);
      run.loop.link.call = async (method, params, timeout) => {
        if (method === "terminal.list") { run.loop.link.call = call; throw new HcError("timeout", "no answer to the preflight read"); }
        return call(method, params, timeout);
      };
      for (const read of reads) run.type(read);
      await settled(run);
      expect([callsOf(run, "terminal.kill", "terminal.rm"), received(run), run.loop.link.state.kind, noticeReasons(run)])
        .toEqual([[], { t1: hex("abc") }, "Online", [["layout_refused", "timeout"]]]);
      await run.close();
    }
  }, TEST_MS);

  it.each(["removed", "already gone", "rm refused", "answer lost", "remote timeout"] as const)("a partial close with a sibling %s routes held input independently of event order", async (third) => {
    for (const answerFirst of [false, true]) {
      const run = await liveRun({ core: oneTab(3) });
      run.core.holdingEvents = answerFirst;
      const call = run.loop.link.call.bind(run.loop.link);
      run.loop.link.call = async (method, params, timeout) => {
        if ("terminal" in params) {
          if (method === "terminal.kill" && params.terminal === "t2") throw new HcReplyError("blocked", "kill refused");
          if (method === "terminal.kill" && params.terminal === "t3" && third === "remote timeout") throw new HcReplyError("timeout", "machine did not answer");
          if (method === "terminal.rm" && params.terminal === "t3") {
            if (third === "rm refused") throw new HcReplyError("blocked", "remove refused");
            if (third === "already gone") await call(method, params, timeout);
            if (third === "answer lost") { await call(method, params, timeout); throw new HcError("timeout", "no answer"); }
          }
        }
        return call(method, params, timeout);
      };
      run.type("\x02Dyabc");
      await settled(run);
      if (answerFirst) expect(received(run)).toEqual({});
      run.core.releaseEvents();
      await settled(run);
      const reason = third === "answer lost" || third === "remote timeout" ? "layout_unknown" : third === "rm refused" ? "not_closed" : null;
      expect([received(run), noticeReasons(run)]).toEqual([
        reason ? {} : { t2: hex("abc") },
        [reason === "layout_unknown" ? ["layout_unknown", undefined] : ["layout_refused", "blocked"], ...(reason ? [["input_dropped", reason]] : [])],
      ]);
      await run.close();
    }
  }, TEST_MS);

  it("input behind a write that makes a pane waits until the screen shows that pane, and never reaches the pane before", async () => {
    const focusOf = (run: Run) => { const s = run.loop.model(); return s.focus.panes[s.focus.tabs[s.focus.workspace!]!]; };
    for (const shown of [true, false]) {
      const run = await liveRun();
      run.type("\x02c");
      await settled(run);
      run.core.holdingEvents = true;
      run.type("logs\rabc");
      await settled(run);
      expect([shown, "answered", callsOf(run, "terminal.run").length > 0, focusOf(run), sentTo(run, "t1")]).toEqual([shown, "answered", true, "t1", ""]);
      if (!shown) await run.advance(LAYOUT_SHOWN_WAIT_MS);
      run.core.releaseEvents();
      await settled(run);
      expect([shown, focusOf(run), sentTo(run, "t1"), sentTo(run, "t5"), noticeReasons(run)])
        .toEqual([shown, "t5", "", "", [shown ? ["input_refused", "opening"] : ["input_dropped", "not_shown"]]]);
    }
  }, TEST_MS);

  it.each([[true, "joined"], [true, "split"], [false, "joined"], [false, "split"]] as const)(
    "empty-core creation classifies pane input before any pane exists: shown=%p, %s", async (shown, ordering) => {
      const run = await start({ core: claimedEmpty() });
      await run.advance(FRAME_PASS_MS);
      expect(run.loop.model().world.workspaces).toEqual([]);
      run.core.holdingEvents = true;
      if (ordering === "joined") run.type(NEW_WORKSPACE + "abc");
      else { run.type(NEW_WORKSPACE); run.type("abc"); }
      await settled(run);
      expect([callsOf(run, "terminal.run").length > 0, run.loop.model().focus.workspace, received(run)]).toEqual([true, null, {}]);
      if (!shown) await run.advance(LAYOUT_SHOWN_WAIT_MS);
      run.core.releaseEvents();
      await settled(run);
      expect([received(run), noticeReasons(run)]).toEqual([{}, [[shown ? "input_refused" : "input_dropped", shown ? "opening" : "not_shown"]]]);
      await run.live();
      run.type("z");
      await settled(run);
      expect(received(run)).toEqual({ t1: "7a" });
    }, TEST_MS);

  it.each([["refused", "joined"], ["refused", "split"], ["unknown", "joined"], ["unknown", "split"], ["success", "joined"], ["success", "split"]] as const)(
    "empty-core input belongs to its creation when another client arrives first: %s, %s", async (outcome, ordering) => {
      const run = await start({ core: claimedEmpty() });
      await run.advance(FRAME_PASS_MS);
      const [entered, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const call = run.loop.link.call.bind(run.loop.link);
      let [requests, created, destination] = [0, null as string | null, null as string | null];
      const [focusPane, inputPane] = [run.loop.panes.focus.bind(run.loop.panes), run.loop.panes.input.bind(run.loop.panes)];
      const attempts: (string | null)[] = [];
      run.loop.panes.focus = (pane) => { destination = pane; focusPane(pane); };
      run.loop.panes.input = (input) => { if (input.type === "text" && input.text === "abc") attempts.push(destination); return inputPane(input); };
      run.loop.link.call = async (method, params, timeout) => {
        if (method === "terminal.run") {
          run.loop.link.call = call;
          requests++;
          entered.resolve();
          await answer.promise;
          if (outcome === "refused") throw new HcReplyError("blocked", "create refused");
          if (outcome === "unknown") throw new HcError("timeout", "create answer lost");
          const result = await call(method, params, timeout);
          if (!("address" in result) || typeof result.address !== "string") throw new Error("creation returned no address");
          created = result.address;
          return result;
        }
        return call(method, params, timeout);
      };
      try {
        if (ordering === "joined") run.type(NEW_WORKSPACE + "abc");
        else { run.type(NEW_WORKSPACE); run.type("abc"); }
        await entered.promise;
        expect(run.loop.model().focus.workspace).toBeNull();
        const rival = place(run.core, { space: "rival", spaceName: "rival", tab: "rival-tab", tabName: "rival" }, "$ ");
        await run.live();
        await settled(run);
        expect([run.loop.model().focus.panes["rival-tab"], run.core.program(rival).receivedHex()]).toEqual([rival, ""]);
        answer.resolve();
        await settled(run);
        expect([requests, run.core.program(rival).receivedHex(), attempts]).toEqual([1, "", outcome === "success" ? [created] : []]);
        expect(noticeReasons(run)).toEqual(outcome === "success" ? [["input_refused", "opening"]] : outcome === "unknown"
          ? [["layout_unknown", undefined], ["input_dropped", "layout_unknown"]]
          : [["layout_refused", "blocked"], ["input_dropped", "not_shown"]]);
        if (outcome === "success") expect([created !== null, created !== rival]).toEqual([true, true]);
        await run.live();
        run.type("z");
        await settled(run);
        expect(received(run)).toEqual({ [outcome === "success" ? created! : rival]: "7a" });
      } finally { answer.resolve(); }
    }, TEST_MS);

  it("what waits behind a layout write is bounded: past its bytes or events nothing more waits, no paste is cut, and a detach still leaves", async () => {
    const bytes = await liveRun();
    bytes.type("\x02x");
    bytes.type("xyz");
    bytes.type(`\x1b[200~${"a".repeat(BEHIND_WRITE_BYTES - 2)}\x1b[201~`);
    bytes.type("b");
    await settled(bytes);
    expect([sentTo(bytes, "t1"), sentTo(bytes, "t2"), droppedReasons(bytes)]).toEqual(["", hex("xyz"), ["full"]]);

    const events = await liveRun();
    events.type("\x02x");
    for (let n = 0; n < BEHIND_WRITE_EVENTS; n++) events.type("a");
    events.type("c");
    await settled(events);
    expect([sentTo(events, "t1"), sentTo(events, "t2") === hex("a".repeat(BEHIND_WRITE_EVENTS)), droppedReasons(events)]).toEqual(["", true, ["full"]]);

    for (const overflow of ["events", "first text"]) {
      const full = await liveRun();
      full.muted = true;
      const done = trackDone(full);
      full.type("\x02x");
      if (overflow === "events") for (let n = 0; n <= BEHIND_WRITE_EVENTS; n++) full.type("a");
      else full.type("a".repeat(BEHIND_WRITE_BYTES + 1));
      full.type("\x02");
      full.type("q");
      await full.advance(QUIT_BOUND_MS + 100);
      expect([overflow, droppedReasons(full), done.ended()]).toEqual([overflow, ["full"], true]);
    }
  }, TEST_MS);

  it("a key's own text counts against the bytes that wait: a paste at the bound fits, a kitty key with text after it does not", async () => {
    const run = await liveRun();
    run.type("\x02x");
    run.type(`\x1b[200~${"a".repeat(BEHIND_WRITE_BYTES)}\x1b[201~`);
    run.type("\x1b[98;1;98u");
    await settled(run);
    const sent = sentTo(run, "t2");
    expect([sent.length / 2, sent.endsWith(hex("b")), droppedReasons(run)]).toEqual([BEHIND_WRITE_BYTES, false, ["full"]]);
  }, TEST_MS);

  it("a prefix read once the queue is full leaves no prefix armed: alone, before a focus loss or before a refused key, and q after the release is typed", async () => {
    for (const after of ["", "\x1b[O", "z"]) {
      const run = await liveRun({ core: oneTab(2) });
      const done = trackDone(run);
      run.type("\x02x");
      for (let n = 0; n <= BEHIND_WRITE_EVENTS; n++) run.type("a");
      run.type("\x02");
      if (after !== "") run.type(after);
      await settled(run);
      expect([after, run.loop.model().armed, droppedReasons(run)]).toEqual([after, false, ["full"]]);
      run.type("q");
      await settled(run);
      expect([after, done.ended(), sentTo(run, "t2") === hex(`${"a".repeat(BEHIND_WRITE_EVENTS)}q`)]).toEqual([after, false, true]);
    }
  }, TEST_MS);

  it("a focus loss behind a layout write disarms the prefix in order: q after it is typed, not a detach; without it, q detaches", async () => {
    for (const focus of [true, false]) {
      const run = await liveRun();
      const done = trackDone(run);
      run.type("\x02x");
      run.type("\x02");
      if (focus) { run.type("\x1b[O"); run.type("\x1b[I"); }
      run.type("q");
      await settled(run);
      expect([focus, done.ended()]).toEqual([focus, !focus]);
      if (focus) expect([sentTo(run, "t1"), sentTo(run, "t2")]).toEqual(["", hex("q")]);
    }
  }, TEST_MS);

  it("random key sequences route alike read whole, split at every byte, and a byte at a time", async () => {
    const ACTIONS = ["l", "h", "z", "x", "?", "q", "w", "r", "P", "c", "["];
    const TEXT = ["a", "q", "/", "f", "1", "e\u0301", "\u0301", "\u{1F469}\u200D\u{1F4BB}", "한", "中", "\uFF21", "\r"];
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    interface Scene { readonly options: () => RunOptions; readonly given?: (run: Run) => Promise<void>; readonly then?: string }
    const DEMO: Scene = { options: () => ({ fixture: demo }) };
    const ZOOMED: Scene = { options: () => ({ core: oneTab(3, true) }) };
    const history = Array.from({ length: 60 }, (_, n) => `https://example.org/${n}`).join("\r\n") + "\r";
    const HISTORY: Scene = { options: () => ({ fixture: { build: (core: FakeHcCore) => void place(core, { space: "w", spaceName: "w", tab: "t", tabName: "t" }, history) } }) };

    const outcome = (prefix: string, reads: Uint8Array[], scene = DEMO, settleBetween = scene === DEMO, glued: ReadonlySet<number> = new Set()) =>
      withRun(scene.options(), async (run) => {
        await run.live();
        if (prefix !== "\x02") setKeys(run, { prefix });
        await run.advance(1);
        await scene.given?.(run);
        const done = trackDone(run);
        let offset = 0;
        for (const [at, read] of reads.entries()) {
          run.host.feed(read);
          offset += read.length;
          const inside = (reads[at + 1]?.[0] ?? 0) >> 6 === 0b10 || glued.has(offset);
          if (settleBetween || at === reads.length - 1) { if (inside) await run.advance(1); else await settled(run); }
        }
        if (scene.then !== undefined) { run.type(scene.then); await settled(run); }
        const model = run.loop.model();
        const layout = run.core.docs.get(OVIS_LAYOUT_DOC)?.value as OvisLayout | undefined;
        const made = new Map<string, string>();
        const named = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/ovis-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
          if (!made.has(id)) made.set(id, `made-${made.size}`);
          return made.get(id)!;
        }));
        return named({
          ended: done.ended(), busy: model.notices.some((n) => n.code === "layout_busy"), focus: model.focus, shown: focused(model.world, model.focus).pane?.id ?? null, mode: model.mode.name,
          panes: model.world.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.panes.map((p) => p.id))).sort(),
          zoomed: layout?.workspaces.flatMap((w) => w.tabs.map((t) => t.zoomed)) ?? [],
          clips: clipsOf(run),
          tops: Object.fromEntries(run.loop.panes.views().map((v) => { const s = v.emulator?.history(); return [v.terminal, s?.ok ? s.value.viewportTop : null]; })),
          overlays: model.overlays.map((o) => ("field" in o ? `${o.kind}:${o.field.graphemes.join("|")}` : o.kind)),
          received: received(run),
          seen: await seenLabels(run),
        });
      });

    type Outcome = Awaited<ReturnType<typeof outcome>>;
    const compared = (seen: Outcome, framesBetween = false) => (seen.ended ? { ended: true, received: seen.received } : framesBetween ? { ...seen, seen: null } : seen);
    const report = (code: number, col: number, row: number, press = true) => `\x1b[<${code};${col};${row}${press ? "M" : "m"}`;
    const click = (code: number, col: number, row: number) => report(code, col, row) + report(code, col, row, false);
    const MOUSE = { right: click(2, 51, 6), first: click(0, 52, 7), second: click(0, 52, 8), hover: report(35, 53, 8), sidebar: click(0, 5, 4) };
    const pointer = (token: string) => token.startsWith("\x1b[<");
    const gluedIn = (tokens: readonly string[]): Set<number> => {
      const glued = new Set<number>();
      let at = 0;
      for (const token of tokens) {
        if (!pointer(token)) { at += encoder.encode(token).length; continue; }
        for (const one of token.match(/\x1b\[<[^Mm]*[Mm]/g)!) { for (let inner = 1; inner < one.length; inner++) glued.add(at + inner); at += one.length; }
      }
      return glued;
    };
    const refusesInHold = (picked: readonly string[], prefix: string) => {
      let [resize, wrote, menu, shown] = [false, false, false, false];
      return picked.some((token) => {
        if (shown) return true;
        shown = token === MOUSE.sidebar;
        if (wrote && ((token.startsWith(prefix) && token !== `${prefix}q`) || pointer(token))) return true;
        if (token === `${prefix}r`) resize = true;
        menu ||= token === MOUSE.right;
        wrote ||= token === `${prefix}z` || token === `${prefix}x` || token === "\r" || (resize && (token === `${prefix}h` || token === `${prefix}l`)) || (menu && (token === MOUSE.first || token === MOUSE.second));
        return false;
      });
    };
    const [FOCUS_IN, FOCUS_OUT] = ["\x1b[I", "\x1b[O"];
    const hostFocus = async (run: Run, r: string) => { run.type(r); await run.advance(20); };
    const markUnread = async (run: Run, terminal: string) => {
      const other = new HcConnection(() => run.core.transport());
      await other.call("terminal.label", { terminal, labels: { "herdr.seen": "0" } });
      other.close();
      await run.advance(20);
    };
    const agents = (given: (run: Run) => Promise<void>): Scene => ({ options: () => ({ core: agentPair() }), given });
    const UNREAD = agents(async (run) => { await hostFocus(run, FOCUS_IN); await endTurn(run, "t2"); await run.keys("ctrl+b,w"); });

    for (const [prefix, scene, runsCount, tokens] of [
      ["\x02", DEMO, 10, [...ACTIONS.map((a) => "\x02" + a), ...TEXT]],
      ["-", DEMO, 10, [...ACTIONS.map((a) => "-" + a), ...TEXT]],
      ["\x02", ZOOMED, 30, ["\x02w", "\x02l", "\x02h", "\x02z", "\x02x", "l", "h", "a", "Z", "\r"]],
      ["\x02", UNREAD, 15, ["l", "h", "l", "h", "\x02?", "q", "\r", "\x02w", "a"]],
      ["-", HISTORY, 30, ["-[", "q", "g", "k", "j", "f", "1", "v", "y", "/", "e", "\r", "Z"]],
      ["\x02", DEMO, 30, [MOUSE.right, MOUSE.first, MOUSE.second, MOUSE.hover, MOUSE.sidebar, "\x02\r", "\r", "a", "\x02w"]],
    ] as [string, Scene, number, string[]][]) {
      for (let n = 0; n < runsCount; n++) {
        const picked = Array.from({ length: 3 + Math.floor(random() * 4) }, () => tokens[Math.floor(random() * tokens.length)]!);
        const text = picked.join("");
        const settleBetween = (scene === DEMO || scene === HISTORY) && !refusesInHold(picked, prefix);
        const bytes = encoder.encode(text);
        const glued = gluedIn(picked);
        const whole = await outcome(prefix, [bytes], scene, undefined, glued);
        if (settleBetween) expect({ text, busy: whole.busy }).toEqual({ text, busy: false });
        await checkByteSplits(bytes, (r) => outcome(prefix, r, scene, settleBetween, glued), { text }, whole, (o) => compared(o, settleBetween));
      }
    }
    for (const pinned of ["\x02wll\rZ", "\x02l\x02lZ", "\x02ll\x02lh", "\x02lab\x02hcd", "\x02l\x02xZ", "\x02l\x02zZ"]) {
      const gate = encoder.encode(pinned);
      const result = await outcome("\x02", [gate], ZOOMED);
      expect({ pinned, busy: result.busy }).toEqual({ pinned, busy: true });
      await checkByteSplits(gate, (r) => outcome("\x02", r, ZOOMED), { pinned }, result, (o) => compared(o));
    }
    const rested = await outcome("-", [], HISTORY, true);
    const atBottom = await outcome("-", [encoder.encode("-[f1")], HISTORY, true);
    expect(atBottom.clips).toHaveLength(1);
    for (const pinned of ["-[gq-[f1", "-[gq-[f1Z", "-[gqZ"]) {
      const gate = encoder.encode(pinned);
      const seen = await outcome("-", [gate], HISTORY, true);
      expect({ pinned, tops: seen.tops, clips: seen.clips }).toEqual({ pinned, tops: rested.tops, clips: pinned.includes("f1") ? atBottom.clips : [] });
      await checkByteSplits(gate, (r) => outcome("-", r, HISTORY, true), { pinned }, seen, (o) => compared(o, true));
    }
    const told: [name: string, scene: Scene, typed: string, leaves: Record<string, unknown>][] = [
      ["a pane passed over in navigate mode was never shown focused: its turn stays unread", UNREAD, "lh", { shown: "t1", mode: "navigate", seen: { t1: "0", t2: null } }],
      ["the help closed and opened again uncovered nothing: the turn that ended under it stays unread",
        agents(async (run) => { await hostFocus(run, FOCUS_IN); await run.keys("ctrl+b,?"); await endTurn(run, "t1"); }), "\r\x02?", { overlays: ["help"], seen: { t1: "0", t2: null } }],
      ["a look neither ends nor begins again between two frames: a turn another client marked unread stays unread through a move away and back",
        agents(async (run) => { await hostFocus(run, FOCUS_IN); await endTurn(run, "t1"); await markUnread(run, "t1"); await run.keys("ctrl+b,w"); }), "lh", { shown: "t1", seen: { t1: "0", t2: null } }],
      ["the host's focus coming back between the help's close and its reopening finds the help still on the screen",
        agents(async (run) => { await hostFocus(run, FOCUS_IN); await run.keys("ctrl+b,?"); await hostFocus(run, FOCUS_OUT); await endTurn(run, "t1"); }), `\r${FOCUS_IN}\x02?`, { overlays: ["help"], seen: { t1: "0", t2: null } }],
      ["the host's focus coming back between a move and the move back finds the pane moved to not on the screen",
        agents(async (run) => { await hostFocus(run, FOCUS_OUT); await endTurn(run, "t2"); await run.keys("ctrl+b,w"); }), `l${FOCUS_IN}h`, { shown: "t1", seen: { t1: "0", t2: null } }],
      ["a jump onto a pane another tab's zoom covers, then the last pane: back to the pane it left, the zoom where the jump put it",
        { options: () => ({ core: zoomedElsewhere() }), given: async (run) => { setKeys(run, { last_pane: "prefix+y" }); await run.advance(1); }, then: "\x02y" },
        "\x02g/claude\r\r", { shown: "t1", focus: { previous: "t3" }, zoomed: [null, "t3"] }],
      ["copy mode entered on a pane and a copy made there, between two frames, show that pane to nobody and end no look: its turn stays unread, and so does the turn marked unread on the pane left and come back to",
        agents(async (run) => { await hostFocus(run, FOCUS_IN); await endTurn(run, "t1"); await markUnread(run, "t1"); await endTurn(run, "t2"); }),
        "\x02l\x02[gvly\x02h", { shown: "t1", mode: "terminal", clips: ["pa"], seen: { t1: "0", t2: null } }],
    ];
    for (const [name, scene, typed, leaves] of told) {
      const bytes = encoder.encode(typed);
      const whole = await outcome("\x02", [bytes], scene, false);
      expect({ name, outcome: whole }).toMatchObject({ name, outcome: leaves });
      await checkByteSplits(bytes, (r) => outcome("\x02", r, scene, false), { name }, whole);
    }
    for (const tokens of [[MOUSE.right, MOUSE.first], [MOUSE.right, MOUSE.hover, "\r"], [MOUSE.right, MOUSE.first, "a"]]) {
      const [gate, glued] = [encoder.encode(tokens.join("")), gluedIn(tokens)];
      const whole = await outcome("\x02", [gate], DEMO, true, glued);
      await checkByteSplits(gate, (r) => outcome("\x02", r, DEMO, true, glued), { tokens }, whole, (o) => compared(o, true));
    }
    const renamed = await outcome("\x02", [encoder.encode(MOUSE.right + MOUSE.first)], DEMO, true, gluedIn([MOUSE.right, MOUSE.first]));
    expect(renamed.overlays.map((o) => o.split(":")[0])).toEqual(["text"]);
  }, SOAK_MS);

  it("copy mode's search box takes text alike read whole, split at every byte, and a byte at a time, and text after its choice goes on", async () => {
    const search = (reads: Uint8Array[]) => withRun({ fixture: demo }, async (run) => {
      await run.live();
      await run.advance(1);
      for (const [at, read] of reads.entries()) {
        run.host.feed(read);
        if ((reads[at + 1]?.[0] ?? 0) >> 6 === 0b10) await run.advance(1); else await settled(run);
      }
      const mode = run.loop.model().mode;
      return { mode: mode.name === "copy" ? `copy:${mode.phase}:${"field" in mode ? mode.field.graphemes.join("|") : ""}` : mode.name, received: ["t1", "t2"].map((t) => sentTo(run, t)) };
    });
    for (const text of ["\x02[/e\u0301\u{1F469}\u200D\u{1F4BB}中", "\x02[/ab\rq"]) {
      const bytes = encoder.encode(text);
      await checkByteSplits(bytes, search, { text }, await search([bytes]));
    }
  }, TEST_MS);

  it("a hint label read with hint mode copies its target as when read apart: f then 1, and after scrolling back", async () => {
    const urls = Array.from({ length: 30 }, (_, n) => `https://example.org/${n} 한글 e\u0301\r\n`).join("");
    const hint = (reads: Uint8Array[]) => withRun({ cols: 60, rows: 14, fixture: { build: (core) => place(core, { space: "w", spaceName: "w", tab: "t", tabName: "t" }, urls) } }, async (run) => {
      await run.live();
      await run.advance(1);
      for (const read of reads) { run.host.feed(read); await settled(run); }
      return { mode: run.loop.model().mode, clips: clipsOf(run), received: sentTo(run, "t1") };
    });
    for (const text of ["\x02[f1", `\x02[${"k".repeat(16)}f2Z`]) {
      const bytes = encoder.encode(text);
      const joined = await hint([bytes]);
      expect([joined.clips.length, joined.mode]).toEqual([1, { name: "terminal" }]);
      await checkByteSplits(bytes, hint, { text }, joined);
    }
  }, TEST_MS);

  it("a text field keeps whole graphemes however the reads split them: 129 decomposed letters, a mark read apart, a ZWJ emoji", async () => {
    const field = (reads: (string | Uint8Array)[]) => withRun({ fixture: demo }, async (run) => {
      await run.live();
      await run.advance(1);
      run.type("\x02P");
      await settled(run);
      const fieldOf = () => { const top = run.loop.model().overlays.at(-1); return top && "field" in top ? top.field.graphemes : null; };
      const opened = fieldOf()?.length ?? 0;
      for (const read of reads) { run.host.feed(read); await settled(run); }
      return fieldOf()?.slice(opened) ?? null;
    });
    const accented = "e\u0301".repeat(129);
    expect([(await field([accented]))?.length, (await field([...accented]))?.length]).toEqual([129, 129]);
    expect([await field(["e", "\u0301"]), await field(["e", "\u0301", "\x7f"]), await field([...encoder.encode("\u{1F469}\u200D\u{1F4BB}")].map((b) => Uint8Array.of(b)))])
      .toEqual([["e\u0301"], [], ["\u{1F469}\u200D\u{1F4BB}"]]);
  }, TEST_MS);

  it("quit detaches within its bound when the core never answers", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    run.muted = true;
    const done = trackDone(run);
    await run.keys("ctrl+b,q");
    await run.advance(QUIT_BOUND_MS - 100);
    expect(done.ended()).toBe(false);
    await run.advance(200);
    expect([done.ended(), await run.loop.done]).toEqual([true, { kind: "quit" }]);
    expect(run.sent.filter((f) => f.kind === FRAME_CLOSE).length).toBeGreaterThanOrEqual(3);
  }, TEST_MS);

  it("hang-up exits: CLOSE on every channel, the process ends within its bound, nothing is written after", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    run.core.program("t1").output("drawn\r\n");
    await run.settle();
    run.core.program("t1").output("owed\r\n");
    await run.settle();
    run.muted = true;
    run.host.hangUp();
    const [attempts, writes] = [run.host.writeAttempts(), run.loop.report().writes];
    await run.advance(3_000);
    expect([await run.loop.done, run.host.exitCode, run.host.writeAttempts(), run.loop.report().writes, run.sent.filter((f) => f.kind === FRAME_CLOSE).length])
      .toEqual([{ kind: "gone", why: "hangup" }, 129, attempts, writes, 3]);
  }, TEST_MS);

  it("a terminal gone at the entry's first write: the screen goes no further, ends as gone, and the entry gives the terminal back", () => withTempDir("loop-", async (folder) => {
    const socket = join(folder, "hc.sock");
    const listener = await oneTab(1).listen(socket);
    try {
      const [host, clock] = [new HeadlessHost(), new ManualClock()];
      host.failWrites("EIO");
      const loop = startLoop({ host, clock, socket, keys: undefined });
      const ended: { how: LoopEnd | null } = { how: null };
      void loop.done.then((how) => { ended.how = how; });
      const turns = async (done: () => boolean) => { for (let turn = 0; turn < SETTLE_TURNS && !done(); turn++) await new Promise<void>((r) => setImmediate(r)); };
      await turns(() => host.writeAttempts() > 0);
      expect(host.log()).toEqual(["raw on"]);
      clock.current = QUIT_BOUND_MS;
      clock.fireDue();
      await turns(() => ended.how !== null);
      expect(ended.how).toEqual({ kind: "gone", why: "write-failed" });
      if (ended.how?.kind !== "gone") return;
      const said = ending(ended.how, { path: socket, session: "test" });
      host.leave();
      expect([said.leave, said.exit, host.log(), host.writeAttempts(), loop.report().passes, clock.armed()]).toEqual([true, EXIT_FAILED, ["raw on", "raw off"], 1, 0, 0]);
    } finally { await listener.close(); }
  }), TEST_MS);

  it("another pane's first paint delays nothing typed: a key read while that pane drains reaches the focused live pane at once, and stays there", async () => {
    const core = oneTab(2);
    const run = await liveRun({ core });
    place(core, { space: "w", spaceName: "w", tab: "t", tabName: "t" }, "pane 2\r\n");
    for (let waited = 0; run.host.timers() === 0 && waited < 1_000; waited++) await run.advance(1);
    expect(run.host.timers()).toBe(1);
    run.type("k");
    await run.settle();
    expect(run.core.program("t1").receivedHex()).toBe("6b");
    select(run, "pane", "t2");
    await run.advance(100);
    await run.live();
    expect(["t1", "t2", "t3"].map((t) => run.core.program(t).receivedHex())).toEqual(["6b", "", ""]);
  }, TEST_MS);

  it("flood does not delay input: a key typed into one pane leaves in its read's turn while another pane floods", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    select(run, "pane", "t2");
    await run.advance(1);
    run.core.program("t1").output(megabyte("flooding\r\n"));
    await run.advance(1);
    const [passes, sent] = [run.loop.report().passes, run.sent.length];
    run.type("k");
    expect([framesOf(run, FRAME_DATA, sent).map((f) => [f.channel, Buffer.from(f.payload).toString()]), run.loop.report().passes])
      .toEqual([[[channelOf(run, "t2"), "k"]], passes]);
  }, TEST_MS);

  it("directional focus: the prefix and l move to the pane on that side of the drawn tree, and the next key goes there", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    await run.keys("ctrl+b,l");
    expect(run.loop.model().focus.panes["t-main"]).toBe("t2");
    await run.keys("ctrl+b,l");
    expect(run.loop.model().focus.panes["t-main"]).toBe("t2");
    await run.keys("z");
    await run.advance(20);
    expect([run.core.program("t1").receivedHex(), run.core.program("t2").receivedHex()]).toEqual(["", hex("z")]);
    await run.keys("ctrl+b,h");
    expect(run.loop.model().focus.panes["t-main"]).toBe("t1");
  }, TEST_MS);

  it("zoom: a zoom of a pane without the focus moves the focus to it, and what is typed reaches only that pane", async () => {
    const run = await liveRun({ core: oneTab(2) }, 0);
    expect(run.loop.model().focus.panes["t"] ?? "t1").toBe("t1");
    await run.loop.link.call("doc.set", { name: OVIS_LAYOUT_DOC, value: zoomDoc("t2"), version: 0 });
    await run.advance(1_000);
    expect([run.loop.panes.view("t1")?.covered, run.loop.panes.view("t2")?.covered]).toEqual([true, false]);
    await run.live();
    await run.advance(1);
    await run.keys("k");
    await run.advance(20);
    expect([run.core.program("t1").receivedHex(), run.core.program("t2").receivedHex(), noticeCodes(run).includes("input_refused")]).toEqual(["", hex("k"), false]);
  }, TEST_MS);

  it("zoom: text after a focus move under a zoom reaches the newly zoomed live pane, in one read as in two", async () => {
    const outcome = (reads: string[]) => withRun({ core: oneTab(2) }, async (run) => {
      await run.live();
      await run.loop.link.call("doc.set", { name: OVIS_LAYOUT_DOC, value: zoomDoc("t2"), version: 0 });
      await settled(run);
      setKeys(run, { cycle_pane_next: "prefix+y" });
      await run.advance(1);
      for (const read of reads) { run.type(read); await run.advance(20); }
      return { reads, received: [run.core.program("t1").receivedHex(), run.core.program("t2").receivedHex()] };
    });
    expect(await outcome(["\x02yk"])).toEqual({ reads: ["\x02yk"], received: [hex("k"), ""] });
    expect(await outcome(["\x02y", "k"])).toEqual({ reads: ["\x02y", "k"], received: [hex("k"), ""] });
  }, TEST_MS);

  it("zoom: a program that asked for focus reports hears the focus leave when a zoom covers its pane and come back when it ends, and keeps its size", async () => {
    const run = await liveRun({ core: oneTab(2) }, 0);
    for (const t of ["t1", "t2"]) run.core.program(t).output("\x1b[?1004h");
    await run.advance(50);
    const heard = { t1: run.core.program("t1").receivedHex().length, t2: run.core.program("t2").receivedHex().length };
    const since = (t: "t1" | "t2") => run.core.program(t).receivedHex().slice(heard[t]);
    const [channel, size, sent] = [channelOf(run, "t1"), run.core.size("t1"), run.sent.length];
    const zoom = async (zoomed: string | null, version: number) => {
      await run.loop.link.call("doc.set", { name: OVIS_LAYOUT_DOC, value: zoomDoc(zoomed), version });
      await run.advance(1_000);
      await run.live();
    };
    await zoom("t2", 0);
    expect([since("t1"), since("t2")]).toEqual(["1b5b4f", "1b5b49"]);
    await zoom(null, 1);
    expect([since("t1"), channelOf(run, "t1"), run.core.size("t1"), framesOf(run, FRAME_RESIZE, sent).filter((f) => f.channel === channel)])
      .toEqual(["1b5b4f1b5b49", channel, size, []]);
  }, TEST_MS);

  it("zoom and unzoom route held bytes against the confirmed document, whichever comes first: doc event or write reply", async () => {
    for (const unzoom of [false, true]) for (const eventFirst of [false, true]) {
      const run = await liveRun({ core: oneTab(2) });
      if (unzoom) {
        await run.loop.link.call("doc.set", { name: OVIS_LAYOUT_DOC, value: zoomDoc("t2"), version: 0 });
        await run.settle();
        expect(run.loop.panes.view("t1")?.covered).toBe(true);
      } else await run.keys("ctrl+b,l");
      const answer = Promise.withResolvers<void>();
      const call = run.loop.link.call.bind(run.loop.link);
      run.loop.link.call = async (m, p, t) => { const r = await call(m, p, t); if (m === "doc.set") await answer.promise; return r; };
      run.core.holdingEvents = !eventFirst;
      run.type("\x02zabc");
      await run.settle();
      expect([run.loop.panes.view("t1")?.covered, received(run)]).toEqual([eventFirst ? !unzoom : unzoom, {}]);
      answer.resolve();
      await run.settle();
      expect([run.loop.panes.view("t1")?.covered, received(run)]).toEqual([!unzoom, {}]);
      await run.advance(FRAME_PASS_MS);
      const want = { [unzoom ? "t1" : "t2"]: "616263" };
      expect(received(run)).toEqual(want);
      run.core.releaseEvents();
      await settled(run);
      expect(received(run)).toEqual(want);
      await run.close();
    }
  }, TEST_MS);

  it("a late zoom confirmation cannot replay expired bytes or release the next zoom's input", async () => {
    const run = await liveRun({ core: oneTab(2) });
    const [first, second] = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
    const refresh = run.loop.link.refreshLayout.bind(run.loop.link);
    run.loop.link.refreshLayout = () => first.promise;
    run.type("\x02za");
    await settled(run);
    await run.advance(LAYOUT_SHOWN_WAIT_MS);
    expect(noticeReasons(run)).toContainEqual(["input_dropped", "not_shown"]);
    run.loop.link.refreshLayout = () => second.promise;
    run.type("\x02zb");
    await run.settle();
    first.resolve(true);
    await run.settle();
    expect(received(run)).toEqual({});
    second.resolve(await refresh());
    await settled(run);
    expect(received(run)).toEqual({ t1: "62" });
  }, TEST_MS);

  it("a size no emulator takes fails that pane alone: drawn as failed, no grid at the refused size, the other pane still typed into", async () => {
    const run = await liveRun({ core: oneTab(2) }, 0);
    const drawn = run.loop.report().grids.find((g) => g.pane === "t1");
    expect(drawn).toBeDefined();
    const rival = new HcConnection(() => run.core.transport());
    await rival.open("terminal.attach", { terminal: "t1", cols: 1200, rows: 50 }, { onData: () => {}, onClose: () => {} });
    await run.advance(1_000);
    expect(run.loop.panes.view("t1")?.state).toMatchObject({ kind: "Failed", code: "size" });
    expect([run.loop.report().grids.find((g) => g.pane === "t1"), run.grid().join("\n").includes("failed: size")]).toEqual([drawn, true]);
    select(run, "pane", "t2");
    await run.advance(1);
    await run.keys("k");
    await run.advance(20);
    expect([run.core.program("t1").receivedHex(), run.core.program("t2").receivedHex()]).toEqual(["", hex("k")]);
    rival.close();
  }, TEST_MS);

  it("one read routes as the same bytes split across reads: an action and the text after it in one read", async () => {
    const outcome = (reads: string[]) => withRun({ fixture: demo }, async (run) => {
      await run.live();
      await run.advance(1);
      for (const read of reads) { run.type(read); await run.advance(20); }
      const m = run.loop.model();
      return { focus: m.focus, mode: m.mode.name, received: received(run) };
    });
    const lands: [string, Record<string, string>][] = [
      ["\x02lzy\r", { t2: hex("zy\r") }], ["\x02l\x02hab", { t1: hex("ab") }], ["\x02wlab", {}], ["\x02rhab", {}], ["\x02zab", { t1: hex("ab") }],
      ["\x02xab", { t2: hex("ab") }], ["\x02?\rab", { t1: hex("ab") }], ["\x02?\r\u0301ab", { t1: hex("\u0301ab") }],
    ];
    for (const [bytes, destination] of lands) {
      const joined = await outcome([bytes]);
      expect({ bytes, received: joined.received }).toEqual({ bytes, received: destination });
      await checkStrSplits(bytes, outcome, { bytes }, joined);
    }
    const moved = await outcome(["\x02lzy\r"]);
    expect([moved.focus.panes["t-main"], moved.received]).toEqual(["t2", { t2: hex("zy\r") }]);
  }, TEST_MS);

  it("bounded memory: tabs visited at one host size leave no grid behind, only the shown tab's panes have one", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    for (const [tab, panes] of [["t-logs", ["t3"]], ["t-notes", ["t4"]], ["t-main", ["t1", "t2"]], ["t-notes", ["t4"]]] as const) {
      select(run, "tab", tab);
      await run.advance(100);
      await run.live();
      await run.advance(FRAME_PASS_MS);
      expect([tab, run.loop.report().grids.map((g) => g.pane).sort()]).toEqual([tab, [...panes]]);
    }
    expect(run.loop.report().actions).not.toContain("painter_rebuilt");
  }, TEST_MS);

  it("scale: 200 terminals in 50 workspaces draw a frame, and only the shown tab's 16 panes are attached", async () => {
    const run = await start({ fixture: scale });
    await run.live(20_000);
    const viewers = run.core.viewers();
    expect([
      run.loop.model().world.workspaces.length,
      run.loop.model().world.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.panes)).length,
      viewers.length,
      new Set(viewers.map((v) => v.terminal)).size,
      run.loop.report().writes > 0,
      run.grid().join("\n").includes("│pane 0 "),
    ]).toEqual([SCALE_WORKSPACES, SCALE_TERMINALS, SCALE_LARGEST_TAB, SCALE_LARGEST_TAB, true, true]);
  }, TEST_MS);
});

interface Resting { run: Run; each?: () => void }
const restOf = (options: RunOptions | (() => RunOptions), setup?: (run: Run) => Promise<void | (() => void)> | void | (() => void), advance = 0) => async (): Promise<Resting> => {
  const run = await liveRun(typeof options === "function" ? options() : options, advance);
  const each = await setup?.(run);
  return each ? { run, each } : { run };
};

const RESTING: [state: string, enter: () => Promise<Resting>][] = [
  ["a plain tab", restOf({ fixture: demo })],
  ["a zoomed tab with bytes owed behind its zoom", restOf(() => ({ core: oneTab(2, true) }), async (run) => {
    run.core.program("t2").output(megabyte("covered!\r\n"));
    await run.advance(1_000);
    expect(run.loop.panes.view("t2")?.owed).toBeGreaterThan(0);
  })],
  ["a hidden tab's panes with output arriving", restOf({ fixture: demo }, (run) => () => { for (const t of ["t3", "t4"]) run.core.program(t).output("hidden\r\n"); })],
  ["an overlay open", restOf({ fixture: demo }, (run) => { run.loop.dispatch({ type: "action", action: "help", at: run.clock.current }); expect(run.loop.model().overlays.map((o) => o.kind)).toEqual(["help"]); })],
  ["the lock on", restOf({ fixture: demo }, (run) => { run.loop.dispatch({ type: "action", action: "lock", at: run.clock.current }); expect(run.loop.model().locked).toBe(true); })],
  ["a pane waiting for its lost terminal's new shell", restOf({ fixture: demo }, async (run) => {
    run.core.lose("t1");
    await run.advance(1_000);
    expect(run.loop.panes.view("t1")?.state).toEqual({ kind: "Waiting", why: "lost" });
  })],
  ["a pane failed", async () => {
    const core = oneTab(1);
    const rival = new HcConnection(() => core.transport());
    await rival.open("terminal.attach", { terminal: "t1", cols: 1200, rows: 50 }, { onData: () => {}, onClose: () => {} });
    const run = await start({ core });
    await run.advance(1_000);
    expect(run.loop.panes.view("t1")?.state).toMatchObject({ kind: "Failed", code: "size" });
    expect(run.loop.report().grids.filter((g) => g.cols > 1_000)).toEqual([]);
    return { run };
  }],
  ["a refused paste abandoned", restOf({ fixture: demo }, async (run) => {
    run.type(`\x1b[200~${"a".repeat(PASTE_LIMIT_BYTES + 10)}`);
    await run.advance(PASTE_ABANDON_MS + 1);
    expect(run.loop.report().actions).toContain("paste_reset");
  })],
  ["after a notice expired", restOf({ fixture: demo }, async (run) => {
    run.loop.dispatch({ type: "notice", code: "test_notice", at: run.clock.current });
    await run.advance(NOTICE_SHOW_MS + 1);
    expect(run.loop.model().notices).toEqual([]);
  })],
  ["an armed prefix", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b"); expect(run.loop.model().armed).toBe(true); })],
  ["navigate mode", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,w"); expect(run.loop.model().mode.name).toBe("navigate"); })],
  ["navigate mode in a zoomed tab, the zoom moved after the focus", restOf(() => ({ core: oneTab(3, true) }), async (run) => {
    await run.keys("ctrl+b,w,l");
    await run.live();
    expect([run.loop.model().mode.name, run.loop.model().world.workspaces[0]?.tabs[0]?.zoomed]).toEqual(["navigate", "t2"]);
  })],
  ["navigate mode after refusing the second of two zoom moves", restOf(() => ({ core: oneTab(3, true) }), async (run) => {
    await run.keys("ctrl+b,w");
    run.type("ll");
    await run.settle();
    await run.live();
    expect([run.loop.model().mode.name, run.loop.model().focus.panes["t"], run.loop.model().world.workspaces[0]?.tabs[0]?.zoomed]).toEqual(["navigate", "t2", "t2"]);
  })],
  ["navigate mode after a zoom conflict notice expires", restOf(() => ({ core: oneTab(3, true) }), async (run) => {
    await run.keys("ctrl+b,w");
    run.core.conflictNext(2);
    await run.keys("l");
    expect(noticeCodes(run)).toEqual(["layout_conflict"]);
    await run.advance(NOTICE_SHOW_MS + 1);
    expect([run.loop.model().mode.name, run.loop.model().focus.panes["t"], run.loop.model().notices]).toEqual(["navigate", "t1", []]);
  })],
  ["the picker open with a query typed", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,g,o"); expect(run.loop.model().overlays.map((o) => o.kind)).toEqual(["goto"]); })],
  ["resize mode", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,r"); expect(run.loop.model().mode.name).toBe("resize"); })],
  ["copy mode", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,["); expect(run.loop.model().mode.name).toBe("copy"); })],
  ...([["copy character selection", "v,l"], ["copy line selection", "V"], ["copy search prompt", "/,echo"], ["copy search result", "/,echo,enter"],
    ["copy search without a match", "/,not-in-the-fixture,enter"], ["copy hints choosing a label", "f"]] as const)
    .map(([name, keys]): [string, () => Promise<Resting>] => [name, restOf({ fixture: demo }, async (run) => {
      run.core.program("t1").output("\r\nhttps://example.org/a\r");
      await run.advance(16);
      await run.keys(`ctrl+b,[,${keys}`);
      expect(run.loop.model().mode.name).toBe("copy");
    })]),
  ["the sidebar collapsed", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,b"); expect(run.loop.model().sidebarCollapsed).toBe(true); })],
  ["a selection dropped by its copy", restOf({ fixture: demo }, async (run) => {
    await run.keys("press@29:2,drag@32:2,release@32:2");
    expect(run.host.output()).toContain(`\x1b]52;c;${Buffer.from("echo").toString("base64")}\x1b\\`);
  }, 1)],
  ["a pane scrolled back with the wheel", restOf({ fixture: demo }, async (run) => {
    run.core.program("t1").output(Array.from({ length: 60 }, (_, n) => `row-${n}`).join("\r\n"));
    await run.advance(20);
    await run.keys("wheelup@40:20");
    const h = run.loop.panes.view("t1")?.emulator?.history();
    expect(h?.ok && h.value.total - 37 - h.value.viewportTop).toBe(3);
  })],
  ["a divider drag ended", restOf({ fixture: demo }, async (run) => {
    await run.keys("press@72:10,drag@61:10,release@61:10");
    await run.advance(20);
    expect(run.loop.report().actions).toContain("divider:done");
  }, 1)],
  ["the close-workspace dialog open", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,D"); expect(run.loop.report().mode.overlays).toEqual(["confirm"]); }, 1)],
  ["a rename field open", restOf({ fixture: demo }, async (run) => { await run.keys("ctrl+b,T,x"); expect(run.loop.report().mode.overlays).toEqual(["text"]); }, 1)],
  ["after a split, the new pane focused", restOf({ fixture: demo }, async (run) => {
    await run.keys("ctrl+b,v");
    await run.live();
    const s = run.loop.model();
    expect([run.loop.panes.views().map((v) => v.terminal).sort(), s.focus.panes[s.focus.tabs[s.focus.workspace!]!]]).toEqual([["t1", "t2", "t5"], "t5"]);
  }, 1)],
  ["after a layout write that changed nothing", restOf({ fixture: demo }, async (run) => {
    await run.keys("ctrl+b,H");
    await run.advance(20);
    expect(run.loop.model().notices.map((n) => [n.code, n.calm])).toEqual([["layout_unchanged", true]]);
  }, 1)],
  ["the narrow layout, the other pane of the tab focused", restOf({ fixture: demo, cols: 45, rows: 30 }, async (run) => {
    select(run, "pane", "t2");
    await run.live();
    expect(run.loop.panes.views().map((v) => v.terminal).sort()).toEqual(["t1", "t2"]);
  }, 1)],
  ["the switcher open on a narrow screen", restOf({ fixture: demo, cols: 45, rows: 30 }, async (run) => {
    await run.keys("ctrl+b,enter,down,down");
    expect(run.loop.report().mode.overlays).toEqual(["switcher"]);
  }, 1)],
  ["a pane looked at, its finished turn marked seen", restOf(() => ({ core: oneTab(2) }), async (run) => {
    run.type("\x1b[I");
    await endTurn(run, "t1");
    expect(callsOf(run, "terminal.label").map((c) => c.params["labels"])).toEqual([{ "herdr.seen": "0" }, { "herdr.seen": "1" }]);
  }, 1)],
  ["a view kept by an earlier run restored", async () => {
    const folder = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "loop-view-"));
    const core = new FakeHcCore();
    demo.build(core);
    const first = await liveRun({ core, views: new ViewStore(folder) });
    await first.keys("ctrl+b,n");
    await first.close();
    runs.splice(runs.indexOf(first), 1);
    const run = await liveRun({ core, views: new ViewStore(folder) }, 0);
    rmSync(folder, { recursive: true, force: true });
    expect(run.loop.panes.views().map((v) => v.terminal)).toEqual(["t3"]);
    return { run };
  }],
];

describe("nothing in, nothing out, in every state the screen rests in", () => {
  it.each(RESTING)("nothing in, nothing out: %s", async (state, enter) => {
    const { run, each } = await enter();
    await run.advance(NOTICE_SHOW_MS + 1_000);
    const [passes, written] = [run.loop.report().passes, run.host.bytes().length];
    for (let second = 0; second < 10; second++) { each?.(); await run.advance(1_000); }
    expect([state, run.loop.report().passes - passes, run.host.bytes().length - written, run.loop.report().due, run.clock.maxArmed])
      .toEqual([state, 0, 0, ["link:silence"], 1]);
  }, TEST_MS);

  it("nothing in, nothing out: with the core's line gone, only the link's retry wakes the screen, and nothing is written", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    await run.cutLine();
    await run.advance(30_000);
    expect(run.loop.panes.views().map((v) => v.state)).toEqual([{ kind: "Waiting", why: "offline" }, { kind: "Waiting", why: "offline" }]);
    const [passes, written] = [run.loop.report().passes, run.host.bytes().length];
    await run.advance(10 * RECONNECT_MOST_MS);
    expect([run.host.bytes().length - written, run.loop.report().due]).toEqual([0, ["link:reconnect"]]);
    expect(run.loop.report().passes - passes).toBeLessThanOrEqual(20);
  }, TEST_MS);
});

describe("the sidebar's branch row", () => {
  it("a branch switched in a pane shows at the next key into it, or at a focus change, with no change in the core", () => withTempDir("branch-row-", async (root) => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const checkout = (branch: string) => writeFileSync(join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    checkout("main");
    const core = new FakeHcCore();
    place(core, { space: "w-code", spaceName: "code", tab: "t-code", tabName: "code", pane: "CODE", cwd: repo }, "CODE-READY\r\n");
    place(core, { space: "w-docs", spaceName: "docs", tab: "t-docs", tabName: "docs", pane: "DOCS" }, "DOCS-READY\r\n");
    const run = await liveRun({ core, cols: 120, rows: 40 }, 0);
    const branchRow = () => run.grid()[3]!.slice(0, 25).trim();
    expect(branchRow()).toBe("main");
    run.type("a");
    await run.advance(20);
    checkout("other");
    const before = core.calls().length;
    run.type("x");
    await run.advance(20);
    expect([core.calls().slice(before).filter((c) => c.method.startsWith("terminal.")).map((c) => c.method), branchRow()]).toEqual([[], "other"]);
    checkout("third");
    run.type("\x02w\x1b[B\r");
    await run.advance(20);
    expect([run.loop.model().focus.workspace, branchRow()]).toEqual(["w-docs", "third"]);
  }), TEST_MS);
});

describe("the screen's own layout, as herdr's", () => {
  const names = (run: Run) => run.loop.model().world.workspaces.map((w) => w.name);
  const started = (core: FakeHcCore) => core.calls().filter((c) => c.method === "terminal.run").map((c) => c.params["cwd"] ?? null);
  const startedPairs = (core: FakeHcCore) => core.calls().filter((c) => c.method === "terminal.run").map((c) => [c.params["cwd"], (c.params["labels"] as Record<string, string>)[WORKSPACE_NAME_LABEL]]);
  const claimIn = (core: FakeHcCore) => (core.docs.get(OVIS_LAYOUT_DOC)?.value as Record<string, unknown> | undefined)?.["first_workspace"];
  const claimFlags = (core: FakeHcCore) => core.calls().filter((c) => c.method === "doc.set").map((c) => Object.keys((c.params["value"] ?? {}) as object).includes("first_workspace"));
  type LinkCall = Run["loop"]["link"]["call"];

  async function emptiedAgain(cwd: string, gate: (method: string, params: Record<string, unknown>, forward: () => ReturnType<LinkCall>) => ReturnType<LinkCall>, reached: () => boolean): Promise<Run> {
    const run = await start({ core: new FakeHcCore(), cwd, home: "/home/user" });
    await run.advance(250);
    expect(names(run)).toEqual([cwd.slice(cwd.lastIndexOf("/") + 1)]);
    const call = run.loop.link.call.bind(run.loop.link);
    run.loop.link.call = ((m, p, t) => gate(m, { ...p }, () => call(m, p, t))) as LinkCall;
    run.core.remove("t1");
    run.core.restart();
    for (let turn = 0; turn < 40 && !reached(); turn++) await run.advance(250);
    expect(reached()).toBe(true);
    return run;
  }

  async function holdClaimRead(cwd: string) {
    const release = Promise.withResolvers<void>();
    let [claimed, waiting] = [false, false];
    const run = await emptiedAgain(cwd, async (method, params, forward) => {
      if (method === "doc.set" && Object.hasOwn((params["value"] ?? {}) as object, "first_workspace")) {
        const result = await forward();
        claimed = true;
        return result;
      }
      if (claimed && method === "terminal.list" && params["all"] !== true && !waiting) { waiting = true; await release.promise; }
      return forward();
    }, () => waiting);
    return { run, release: release.resolve };
  }

  it("an empty core gets a first workspace in the folder the screen was started from, named after it, once a line, as herdr's server opens one", async () => {
    const run = await start({ core: new FakeHcCore(), cwd: "/work/project", home: "/home/user" });
    await run.advance(50);
    expect(startedPairs(run.core)).toEqual([["/work/project", undefined]]);
    await run.advance(200);
    expect([names(run), callsOf(run, "terminal.run").length]).toEqual([["project"], 1]);
  }, TEST_MS);

  it("started from the home, or from no folder, the first workspace is named ~, as herdr's server names the one it opens in its home", async () => {
    for (const where of [{ cwd: "/home/user", home: "/home/user" }, {}]) {
      const run = await start({ core: new FakeHcCore(), ...where });
      await run.advance(50);
      expect({ where, made: startedPairs(run.core) }).toEqual({ where, made: [["cwd" in where ? where.cwd : undefined, "~"]] });
      await run.advance(200);
      expect(names(run)).toEqual(["~"]);
    }
  }, TEST_MS);

  it("a folder the core refuses gives the first workspace to the core's own folder, named ~, once, with a calm notice naming it", async () => {
    const core = new FakeHcCore();
    core.refuseFolder("/work/gone");
    const run = await start({ core, cwd: "/work/gone", home: "/home/user" });
    await run.advance(250);
    const claims = claimFlags(core);
    expect([startedPairs(core), names(run), run.loop.model().notices.map(({ code, data, calm }) => [code, data, calm]), claims.includes(true), claims.at(-1)])
      .toEqual([[["/work/gone", undefined], [undefined, "~"]], ["~"], [["first_folder_unusable", { folder: "/work/gone" }, true]], true, false]);
  }, TEST_MS);

  it("on a new line to a core emptied meanwhile, a folder removed since gives way to the core's own folder the same way", async () => {
    const core = new FakeHcCore();
    const run = await start({ core, cwd: "/work/p", home: "/home/user" });
    await run.advance(250);
    expect(names(run)).toEqual(["p"]);
    core.remove("t1");
    core.refuseFolder("/work/p");
    core.restart();
    for (let turn = 0; turn < 20 && names(run).join() !== "~"; turn++) await run.advance(250);
    expect([startedPairs(core), names(run)]).toEqual([[["/work/p", undefined], ["/work/p", undefined], [undefined, "~"]], ["~"]]);
    expect(run.loop.model().notices.map(({ code, data }) => [code, data])).toContainEqual(["first_folder_unusable", { folder: "/work/p" }]);
  }, TEST_MS);

  it("two screens from a folder the core refuses still open one first workspace between them", async () => {
    const core = new FakeHcCore();
    core.refuseFolder("/work/gone");
    const [a, b] = await Promise.all([start({ core, cwd: "/work/gone" }), start({ core, cwd: "/work/gone" })]);
    for (let turn = 0; turn < 10; turn++) { await a.advance(50); await b.advance(50); }
    expect([started(core), names(a), names(b)]).toEqual([["/work/gone", null], ["~"], ["~"]]);
  }, TEST_MS);

  it("two screens that find the core empty at once open one first workspace between them: the layout document's claim decides which", async () => {
    const core = new FakeHcCore();
    const [a, b] = await Promise.all([start({ core, cwd: "/work/a" }), start({ core, cwd: "/work/b" })]);
    for (let turn = 0; turn < 10; turn++) { await a.advance(50); await b.advance(50); }
    const made = core.calls().filter((c) => c.method === "terminal.run");
    expect(made.length).toBe(1);
    const name = String(made[0]!.params["cwd"]).slice("/work/".length);
    const claims = claimFlags(core);
    expect(["a", "b"]).toContain(name);
    expect([names(a), names(b), claims.includes(true), claims.at(-1)]).toEqual([[name], [name], true, false]);
  }, TEST_MS);

  it("the first workspace's opening is a layout write: an overlay's key read meanwhile is refused once, and text read meanwhile is for the pane it makes", async () => {
    const answer = Promise.withResolvers<void>();
    let pending = false;
    const run = await emptiedAgain("/work/place", async (method, _p, forward) => {
      if (method === "terminal.run" && !pending) { pending = true; await answer.promise; }
      return forward();
    }, () => pending);
    try {
      expect(run.loop.model().world.workspaces).toEqual([]);
      run.type("abc\x02g");
      await run.settle();
      const told = () => run.loop.model().notices.map(({ code, data }) => [code, data["action"] ?? data["reason"]]);
      expect([run.loop.report().mode.overlays, told(), received(run)]).toEqual([[], [["layout_busy", "goto"]], {}]);
      run.type("\x02g");
      await run.settle();
      expect([run.loop.report().mode.overlays, told()]).toEqual([[], [["layout_busy", "goto"]]]);
      answer.resolve();
      await settled(run);
      expect([run.loop.report().mode.overlays, names(run), focusedId(run), told(), received(run)])
        .toEqual([[], ["place"], "t2", [["layout_busy", "goto"], ["input_refused", "painting"]], {}]);
      await run.live();
      run.type("z\x02g");
      await settled(run);
      expect([run.loop.report().mode.overlays, received(run)]).toEqual([["goto"], { t2: "7a" }]);
    } finally { answer.resolve(); }
  }, TEST_MS);

  it("text read while the first workspace is being opened goes to no pane another client opened meanwhile: it is dropped, and that is said", async () => {
    const release = Promise.withResolvers<void>();
    let waiting = false;
    const run = await emptiedAgain("/work/place", async (method, params, forward) => {
      if (method === "terminal.list" && params["all"] !== true && !waiting) { waiting = true; await release.promise; }
      return forward();
    }, () => waiting);
    try {
      run.type("abc");
      const rival = place(run.core, { space: "rival", spaceName: "rival", tab: "rival-tab", tabName: "rival" }, "$ ");
      await run.live();
      await settled(run);
      expect([run.loop.model().focus.panes["rival-tab"], received(run)]).toEqual([rival, {}]);
      release.resolve();
      await settled(run);
      expect([started(run.core), received(run), noticeReasons(run)]).toEqual([["/work/place"], {}, [["input_dropped", "not_shown"]]]);
      run.type("z");
      await settled(run);
      expect(received(run)).toEqual({ [rival]: "7a" });
    } finally { release.resolve(); }
  }, TEST_MS);

  it("a screen that detaches while it holds the first workspace's claim lets it go: the next screen opens one at once", async () => {
    const { run, release } = await holdClaimRead("/work/place");
    try {
      expect(claimIn(run.core)).toMatchObject({ opening: true });
      run.type("\x02q");
      expect(await run.loop.done).toMatchObject({ kind: "quit" });
      release();
      expect([claimIn(run.core), started(run.core)]).toEqual([undefined, ["/work/place"]]);
      const next = await start({ core: run.core, cwd: "/work/next", home: "/home/user" });
      await next.advance(250);
      expect([names(next), started(run.core), claimIn(run.core)]).toEqual([["next"], ["/work/place", "/work/next"], undefined]);
    } finally { release(); }
  }, TEST_MS);

  it("a claim whose screen died holding it holds no longer than its time: a screen waiting on it opens the first workspace then, and one that finds it past its time at once", async () => {
    let wall = 1_700_000_000_000;
    const held = claimedEmpty({ opening: true, until: wall + FIRST_CLAIM_MS });
    const waiting = await start({ core: held, cwd: "/work/late", home: "/home/user", wall: () => wall });
    await waiting.advance(FIRST_CLAIM_MS - 1);
    expect([names(waiting), started(held)]).toEqual([[], []]);
    wall += FIRST_CLAIM_MS;
    await waiting.advance(250);
    expect([names(waiting), started(held), claimIn(held)]).toEqual([["late"], ["/work/late"], undefined]);

    const watching = await start({ core: claimedEmpty({ opening: true, until: wall + FIRST_CLAIM_MS }), cwd: "/work/watch", home: "/home/user", wall: () => wall });
    const other = place(watching.core, { space: "o", spaceName: "other", tab: "ot", tabName: "ot" }, "$ ");
    await watching.advance(250);
    expect(names(watching)).toEqual(["other"]);
    watching.core.remove(other);
    wall += FIRST_CLAIM_MS;
    await watching.advance(FIRST_CLAIM_MS + 250);
    expect([names(watching), started(watching.core)]).toEqual([[], []]);

    for (const claim of [{ opening: true, until: wall - 1 }, { opening: true }]) {
      const stale = claimedEmpty(claim);
      const fresh = await start({ core: stale, cwd: "/work/fresh", home: "/home/user", wall: () => wall });
      await fresh.advance(250);
      expect([names(fresh), started(stale), claimIn(stale)]).toEqual([["fresh"], ["/work/fresh"], undefined]);
    }
  }, TEST_MS);

  it("a screen held up past its claim starts nothing once another screen took the claim over", async () => {
    const { run, release } = await holdClaimRead("/work/slow");
    try {
      const doc = run.core.docs.get(OVIS_LAYOUT_DOC)!;
      const other = { opening: true, until: 2 * FIRST_CLAIM_MS };
      run.core.docs.set(OVIS_LAYOUT_DOC, { value: { ...(doc.value as object), first_workspace: other }, version: doc.version + 1 });
      release();
      await run.advance(250);
      expect([started(run.core), claimIn(run.core), names(run)]).toEqual([["/work/slow"], other, []]);
    } finally { release(); }
  }, TEST_MS);

  it("a core with workspaces gets none", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    expect(callsOf(run, "terminal.run")).toEqual([]);
  }, TEST_MS);

  it("a program on the alternate screen gets its pane's scrollbar column, and gives it back when it leaves", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    expect(run.loop.panes.view("t1")?.wanted.cols).toBe(44);
    run.core.program("t1").output("\x1b[?1049h");
    await run.advance(RESIZE_SETTLE_MS - 10);
    expect(run.loop.panes.view("t1")?.wanted.cols).toBe(45);
    run.core.program("t1").output("\x1b[?1049l");
    await run.advance(50);
    expect(run.loop.panes.view("t1")?.wanted.cols).toBe(44);
  }, TEST_MS);
});

describe("the whole screen", () => {
  it("shows the demo's panes with their Korean text, and typed keys reach the focused pane once and in order while another floods", async () => {
    const run = await liveRun({ fixture: demo, cols: 120, rows: 40 }, 0);
    const grid = run.grid();
    expect([grid.some((r) => r.includes("안녕하세요, 헤르더 세계")), grid.some((r) => r.includes("README.md  한글.txt"))]).toEqual([true, true]);
    select(run, "pane", "t2");
    await run.advance(1);
    const typed = "echo 한글 ok\r";
    for (const char of typed) { run.core.program("t1").output(`flood ${char}\r\n`.repeat(200)); await run.keys(char); }
    await run.advance(50);
    expect([Buffer.from(run.core.program("t2").receivedHex(), "hex").toString("utf8"), run.core.program("t1").receivedHex()]).toEqual([typed, ""]);
  }, TEST_MS);

  it("after the core's line is cut: offline, nothing typed is sent, and it recovers by itself with nothing replayed", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    await run.keys("a");
    await run.advance(20);
    const before = run.core.program("t1").receivedHex();
    await run.cutLine();
    await run.advance(1_000);
    expect([
      run.loop.link.state.kind, run.loop.report().link,
      run.grid().join("\n").includes("herdr-core is not answering"), run.grid().join("\n").includes("hc server start"),
      run.loop.panes.views().map((v) => v.state.kind),
    ]).toEqual(["Offline", { kind: "Offline", code: OFFLINE_CODE }, true, true, ["Waiting", "Waiting"]]);
    await run.keys("l,o,s,t,enter");
    expect(run.core.viewers().length).toBe(0);
    await run.listen();
    await run.advance(10_000);
    expect(run.loop.link.state).toMatchObject({ kind: "Online", epoch: 2 });
    await run.live();
    const viewers = run.core.viewers();
    expect([run.core.program("t1").receivedHex(), viewers.map((v) => v.terminal).sort(), new Set(viewers.map((v) => v.line)).size, run.clock.armed() <= 1, run.clock.maxArmed])
      .toEqual([before, ["t1", "t2"], 1, true, 1]);
  }, TEST_MS);

  it("soak: 10 simulated minutes of output, input, resizes, tab switches and two reconnects", async () => {
    const run = await liveRun({ fixture: demo }, 0);
    const ownHeap = () => { run.forget(); Bun.gc(true); return process.memoryUsage().heapUsed; };
    const kept = () => ({ actions: run.loop.report().actions.length, notices: run.loop.model().notices.length, deadlines: run.loop.model().deadlines.size });
    let keptMiddle = kept();
    const memory = { start: process.memoryUsage().rss, middle: 0, end: 0, heapMiddle: 0, heapEnd: 0 };
    const sizes = [[120, 40], [100, 30], [80, 24], [140, 45]] as const;
    for (let second = 0; second < 600; second++) {
      for (const t of ["t1", "t2", "t3", "t4"]) run.core.program(t).output(`s${second} ${t} 안녕 ${"x".repeat(second % 50)}\r\n`);
      if (second % 7 === 0) await run.keys(`k${second % 10}`);
      if (second % 50 === 25) { const [cols, rows] = sizes[(second / 50 | 0) % sizes.length]!; run.host.resize(cols, rows); }
      if (second % 30 === 15) run.loop.dispatch({ type: "action", action: "next_tab", at: run.clock.current });
      if (second % 90 === 45) run.loop.dispatch({ type: "action", action: "next_workspace", at: run.clock.current });
      if (second === 200 || second === 400) { await run.cutLine(); await run.advance(2_000); await run.listen(); }
      await run.advance(1_000);
      if (second === 120) { keptMiddle = kept(); memory.heapMiddle = ownHeap(); memory.middle = process.memoryUsage().rss; }
    }
    const keptEnd = kept();
    memory.heapEnd = ownHeap();
    memory.end = process.memoryUsage().rss;
    select(run, "tab", "t-main");
    run.host.resize(120, 40);
    await run.advance(5_000);
    await run.live();
    await run.advance(60_000);
    process.stderr.write(`soak memory: ${JSON.stringify(memory)} passes=${run.loop.report().passes} maxArmed=${run.clock.maxArmed}\n`);
    expect([run.clock.maxArmed, run.clock.armed(), run.loop.report().due, run.loop.report().actions.some((c) => c.startsWith("end:") || c === "crash"), keptEnd])
      .toEqual([1, 1, ["link:silence"], false, keptMiddle]);
    expect(run.loop.panes.views().length).toBeLessThanOrEqual(2);
    expect(memory.heapEnd - memory.heapMiddle).toBeLessThan(OWN_HEAP_GROWTH_BYTES);
    const fresh = await liveRun({ core: run.core, cols: 120, rows: 40 }, 0);
    expect(run.grid()).toEqual(fresh.grid());
  }, SOAK_MS);
});
