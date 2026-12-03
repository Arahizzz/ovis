import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { OVIS_LAYOUT_DOC, OVIS_LAYOUT_SCHEMA } from "../../server/herdr-core/layout-doc.ts";
import { agents } from "../testing/fixtures/agents.ts";
import { demo } from "../testing/fixtures/demo.ts";
import { Run } from "../testing/run.ts";
import { type ViewFiles, ViewStore } from "../view-store.ts";
import { FIRST_CLAIM_MS } from "./deadlines.ts";
import { type Focus, nextFocus, type World } from "./focus.ts";
import { initialState, type ModelState, reduce } from "./reduce.ts";
import { readView, restoredFocus, VIEW_FILE_MAX_BYTES, type ViewProblem, viewText } from "./view-file.ts";

const [TEST_MS, PROBE_DEADLINE_MS] = [120_000, 20_000];
const folders: string[] = [];
const runs: Run[] = [];
afterEach(async () => {
  for (const run of runs.splice(0)) await run.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const scratch = () => { const f = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "view-file-")); folders.push(f); return f; };
const pane = (id: string, created?: number) => ({ id, name: `name of ${id}`, ...(created === undefined ? {} : { created }) });
const WORLD: World = {
  workspaces: [
    { id: "w1", name: "one", tabs: [{ id: "t1", name: "a", panes: [pane("p1", 1), pane("p2", 2), pane("p3", 3)] }, { id: "t2", name: "b", panes: [pane("p4", 4)] }] },
    { id: "w2", name: "two", tabs: [{ id: "t3", name: "c", panes: [pane("p5", 5)] }] },
  ],
};
const AT_P2: Focus = { workspace: "w1", tabs: { w1: "t1", w2: "t3" }, panes: { t1: "p2", t2: "p4", t3: "p5" }, previous: null };
const saved = (world: World, focus: Focus) => { const r = readView(viewText(world, focus)!); if (!("view" in r)) throw new Error(`not read: ${r.problem}`); return r.view; };
const without = (world: World, gone: string): World => ({ workspaces: world.workspaces.map((w) => ({ ...w, tabs: w.tabs.map((t) => ({ ...t, panes: t.panes.filter((p) => p.id !== gone) })) })) });
const stateOf = (world: World, focus: Focus): ModelState => ({ ...reduce(initialState(undefined), { type: "world", world, at: 0 }).state, focus });
const demoCore = (id?: string) => { const c = new FakeHcCore(id ? { core: { id, name: id } } : {}); demo.build(c); return c; };
const readFocus = (folder: string, id = "fake0000") => JSON.parse(readFileSync(join(folder, `view-${id}.json`), "utf8")).focus;

describe("view file serialization and focus restoration", () => {
  it("stores ids only, skips empty worlds, and rejects malformed/wrong-version/bad-shape inputs", () => {
    const raw = viewText(WORLD, AT_P2)!;
    const valid = JSON.parse(raw);
    expect([valid, raw.includes("name of"), viewText({ workspaces: [] }, AT_P2), viewText({ workspaces: [{ id: "w1", name: "", tabs: [] }] }, AT_P2)]).toEqual([
      {
        v: 1, focus: AT_P2,
        world: [
          { id: "w1", tabs: [{ id: "t1", panes: [{ id: "p1", created: 1 }, { id: "p2", created: 2 }, { id: "p3", created: 3 }] }, { id: "t2", panes: [{ id: "p4", created: 4 }] }] },
          { id: "w2", tabs: [{ id: "t3", panes: [{ id: "p5", created: 5 }] }] },
        ],
      },
      false, null, null,
    ]);
    const bad: [string, string, ViewProblem][] = [
      ["not JSON", "{\"v\":1,", "not_json"], ["v2", JSON.stringify({ ...valid, v: 2 }), "version"],
      ["no version", JSON.stringify({ focus: valid.focus, world: valid.world }), "version"], ["list", "[]", "shape"],
      ["non-string workspace", JSON.stringify({ ...valid, focus: { ...valid.focus, workspace: 7 } }), "shape"],
      ["empty id", JSON.stringify({ ...valid, focus: { ...valid.focus, panes: { t1: "" } } }), "shape"],
      ["257-char id", JSON.stringify({ ...valid, focus: { ...valid.focus, previous: "x".repeat(257) } }), "shape"],
      ["pane without id", JSON.stringify({ ...valid, world: [{ id: "w1", tabs: [{ id: "t1", panes: [{ created: 1 }] }] }] }), "shape"],
      ["non-number created", JSON.stringify({ ...valid, world: [{ id: "w1", tabs: [{ id: "t1", panes: [{ id: "p1", created: "1" }] }] }] }), "shape"],
    ];
    for (const [name, text, problem] of bad) expect({ name, read: readView(text) }).toEqual({ name, read: { problem } });
  });

  it("restores same place, falls back on gone/reused targets, and applies or reports problems in reducer", () => {
    const goneP2 = without(WORLD, "p2");
    const backP2 = restoredFocus(saved(WORLD, AT_P2), goneP2);
    const prevP1 = restoredFocus(saved(WORLD, { ...AT_P2, previous: "p1" }), goneP2);
    const reused: World = { workspaces: [{ ...WORLD.workspaces[0]!, tabs: [{ id: "t1", name: "a", panes: [pane("p1", 1), pane("p2", 99), pane("p3", 3)] }, WORLD.workspaces[0]!.tabs[1]!] }, WORLD.workspaces[1]!] };
    expect([
      restoredFocus(saved(WORLD, AT_P2), WORLD), backP2, backP2.focus, [prevP1.focus.panes["t1"], prevP1.moved],
      restoredFocus(saved(WORLD, AT_P2), { workspaces: [WORLD.workspaces[1]!] }), restoredFocus(saved(WORLD, AT_P2), reused),
    ]).toEqual([
      { focus: AT_P2, moved: false }, { focus: { ...AT_P2, panes: { ...AT_P2.panes, t1: "p3" } }, moved: true },
      nextFocus(saved(WORLD, AT_P2).world, goneP2, AT_P2), ["p1", true],
      { focus: { workspace: "w2", tabs: { w2: "t3" }, panes: { t3: "p5" }, previous: null }, moved: true },
      { focus: { ...AT_P2, panes: { ...AT_P2.panes, t1: "p3" } }, moved: true },
    ]);

    const waiting = reduce(initialState(undefined), { type: "restore", core: "A", view: saved(WORLD, AT_P2), problem: null, at: 1 }).state;
    const shown = reduce(waiting, { type: "world", core: "A", world: WORLD, at: 2 }).state;
    const moved = reduce(waiting, { type: "world", core: "A", world: goneP2, at: 2 }).state;
    const base = stateOf(WORLD, { workspace: null, tabs: {}, panes: {}, previous: null });
    const unread = reduce(base, { type: "restore", core: "A", view: null, problem: "not_json", at: 1 }).state;
    const rep = reduce(waiting, { type: "world", core: null, world: goneP2, at: 1 }).state;
    const same = reduce(rep, { type: "restore", core: "A", view: null, problem: null, at: 2 }).state;
    const other = reduce(rep, { type: "restore", core: "B", view: null, problem: null, at: 2 }).state;
    expect([
      waiting.restoring !== null, shown.restoring, shown.focus, shown.notices,
      moved.focus.panes["t1"], moved.notices.map((n) => [n.code, n.calm]),
      unread.focus, unread.notices.map((n) => [n.code, n.data, n.calm]),
      rep.notices, rep.restoring?.core, same.focus.panes["t1"], same.notices.map((n) => n.code),
      other.focus.panes["t1"], other.notices, other.restoring,
    ]).toEqual([true, null, AT_P2, [], "p3", [["view_moved", true]], base.focus, [["view_unread", { reason: "not_json" }, true]], [], "A", "p3", ["view_moved"], "p1", [], null]);
  });
});

describe("the file on disk", () => {
  it("names files safely, reads once per core, writes atomically on change only, and shares across screens", () => {
    const named = (core: string) => { const f = scratch(); const s = new ViewStore(f); s.open(core); s.keep(stateOf(WORLD, AT_P2)); return readdirSync(f); };
    expect(named("c0ffee-01_A")).toEqual(["view-c0ffee-01_A.json"]);
    for (const core of ["../../etc/passwd", "x".repeat(65), "한글"]) expect(named(core).map((f) => /^view-[0-9a-f]{32}\.json$/.test(f))).toEqual([true]);

    const f1 = scratch();
    const [w, r] = [new ViewStore(f1), new ViewStore(f1)];
    for (const c of ["core1", "core2"]) { w.open(c); w.keep(stateOf(WORLD, c === "core1" ? AT_P2 : { ...AT_P2, workspace: "w2" })); }
    expect(r.open("core1").view?.focus.workspace).toBe("w1");
    w.open("core1"); w.keep(stateOf(WORLD, { ...AT_P2, panes: { ...AT_P2.panes, t1: "p1" } }));
    expect([r.open("core1"), r.open("core2").view?.focus.workspace]).toEqual([{ view: null, problem: null }, "w2"]);

    const dir = join(scratch(), "state");
    const s = new ViewStore(dir);
    expect([s.open("core1"), s.keep(stateOf(WORLD, AT_P2)), s.keep(stateOf(WORLD, { ...AT_P2, workspace: "w2" }))]).toEqual([{ view: null, problem: null }, null, null]);
    const file = join(dir, "view-core1.json");
    const firstIno = statSync(file).ino;
    for (let n = 0; n < 5; n++) s.keep({ ...stateOf(WORLD, { ...AT_P2, workspace: "w2" }), nextNotice: n });
    expect([readdirSync(dir), statSync(dir).mode & 0o777, statSync(file).mode & 0o777, readFocus(dir, "core1").workspace, statSync(file).ino])
      .toEqual([["view-core1.json"], 0o700, 0o600, "w2", firstIno]);
    s.keep(stateOf(WORLD, { ...AT_P2, panes: { ...AT_P2.panes, t1: "p3" } }));
    expect(statSync(file).ino).not.toBe(firstIno);

    const idleDir = scratch();
    const idleStore = new ViewStore(idleDir);
    idleStore.keep(stateOf(WORLD, AT_P2)); expect(readdirSync(idleDir)).toEqual([]);
    idleStore.open("core1"); idleStore.keep({ ...stateOf(WORLD, AT_P2), restoring: { core: "core1", view: saved(WORLD, AT_P2) } });
    expect(readdirSync(idleDir)).toEqual([]);

    const shared = scratch();
    const [one, two] = [new ViewStore(shared), new ViewStore(shared)];
    one.open("core1"); two.open("core1");
    one.keep(stateOf(WORLD, AT_P2)); two.keep(stateOf(WORLD, { ...AT_P2, workspace: "w2" }));
    expect(new ViewStore(shared).open("core1").view?.focus.workspace).toBe("w2");
    one.keep(stateOf(WORLD, { ...AT_P2, panes: { ...AT_P2.panes, t1: "p1" } }));
    expect(new ViewStore(shared).open("core1").view?.focus).toEqual({ ...AT_P2, panes: { ...AT_P2.panes, t1: "p1" } });

    const edge = scratch();
    writeFileSync(join(edge, "view-bad.json"), "{\"v\":1,\"focus\":");
    writeFileSync(join(edge, "view-big.json"), " ".repeat(VIEW_FILE_MAX_BYTES + 1));
    writeFileSync(join(edge, "view-edge.json"), `${viewText(WORLD, AT_P2)!}${" ".repeat(VIEW_FILE_MAX_BYTES - viewText(WORLD, AT_P2)!.length)}`);
    expect([new ViewStore(edge).open("bad"), new ViewStore(edge).open("big"), new ViewStore(edge).open("edge").view?.focus, new ViewStore(edge).open("none")])
      .toEqual([{ view: null, problem: "not_json" }, { view: null, problem: "too_large" }, AT_P2, { view: null, problem: null }]);

    const notDir = join(scratch(), "file");
    writeFileSync(notDir, "not a folder");
    const errStore = new ViewStore(notDir); errStore.open("core1");
    expect([errStore.keep(stateOf(WORLD, AT_P2)), errStore.keep(stateOf(WORLD, { ...AT_P2, workspace: "w2" }))]).toEqual(["EEXIST", null]);
  });

  it("refuses FIFO, /dev/zero symlink, and folder without blocking", async () => {
    const folder = scratch();
    expect(await Bun.spawn(["mkfifo", join(folder, "view-fifo.json")], { env: { PATH: "/usr/bin:/bin" } }).exited).toBe(0);
    symlinkSync("/dev/zero", join(folder, "view-zero.json"));
    mkdirSync(join(folder, "view-folder.json"));
    const probe = Bun.spawn([process.execPath, "-e", `const { ViewStore } = await import(${JSON.stringify(join(import.meta.dir, "..", "view-store.ts"))});\nconsole.log(JSON.stringify(["fifo", "zero", "folder"].map((c) => new ViewStore(${JSON.stringify(folder)}).open(c))));`],
      { env: { PATH: "/usr/bin:/bin", HOME: folder, TMPDIR: folder }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: PROBE_DEADLINE_MS, killSignal: "SIGKILL" });
    const [out, err, exit] = await Promise.all([new Response(probe.stdout).text(), new Response(probe.stderr).text(), probe.exited]);
    const refused = { view: null, problem: "not_a_file" };
    expect({ exit, signal: probe.signalCode, err, out }).toEqual({ exit: 0, signal: null, err: "", out: `${JSON.stringify([refused, refused, refused])}\n` });
  }, TEST_MS);

  it("enforces reader size/id limits and preserves good files across partial/failed writes and renames", () => {
    const folder = scratch();
    const file = join(folder, "view-core1.json");
    const sized = (bytes: number): ModelState => {
      const panes = [{ id: "p0", name: "" }];
      const world = (): World => ({ workspaces: [{ id: "w1", name: "", tabs: [{ id: "t1", name: "", panes }] }] });
      const focus: Focus = { workspace: "w1", tabs: { w1: "t1" }, panes: { t1: "p0" }, previous: null };
      const len = () => Buffer.byteLength(viewText(world(), focus)!);
      for (let n = 0, count = Math.floor((bytes - len() - 11) / 210); n < count; n++) panes.push({ id: `${panes.length}-`.padEnd(200, "x"), name: "" });
      panes.push({ id: `${panes.length}-`.padEnd(bytes - len() - 10, "x"), name: "" });
      expect(len()).toBe(bytes);
      return stateOf(world(), focus);
    };
    const store = new ViewStore(folder); store.open("core1");
    const long = (chars: number) => stateOf(WORLD, { ...AT_P2, panes: { ...AT_P2.panes, ["t".repeat(chars)]: "p1" } });
    expect([store.keep(long(256)), new ViewStore(folder).open("core1").view?.focus.panes["t".repeat(256)]]).toEqual([null, "p1"]);
    const good = readFileSync(file, "utf8");
    expect([store.keep(long(257)), readFileSync(file, "utf8"), store.keep(sized(VIEW_FILE_MAX_BYTES + 1)), readFileSync(file, "utf8"), store.keep(sized(VIEW_FILE_MAX_BYTES)), statSync(file).size, new ViewStore(folder).open("core1").problem])
      .toEqual(["shape", good, null, good, null, VIEW_FILE_MAX_BYTES, null]);
    const fresh = new ViewStore(scratch()); fresh.open("core1");
    expect(fresh.keep(sized(VIEW_FILE_MAX_BYTES + 1))).toBe("too_large");

    const DISK: ViewFiles = { write: (fd, b, o) => writeSync(fd, b, o), rename: renameSync, remove: (p) => rmSync(p, { force: true }) };
    const MOVED = { ...AT_P2, workspace: "w2" };
    const withGood = (files: Partial<ViewFiles>) => {
      const f = scratch();
      const b = new ViewStore(f); b.open("core1"); b.keep(stateOf(WORLD, AT_P2));
      const s = new ViewStore(f, { ...DISK, ...files }); s.open("core1");
      return { s, held: () => ({ files: readdirSync(f), text: readFileSync(join(f, "view-core1.json"), "utf8") }) };
    };
    const chunked = withGood({ write: (fd, b, o) => writeSync(fd, b, o, Math.min(7, b.length - o)) });
    expect([chunked.s.keep(stateOf(WORLD, MOVED)), chunked.held()]).toEqual([null, { files: ["view-core1.json"], text: viewText(WORLD, MOVED)! }]);
    const shortW = withGood({ write: (fd, b, o) => (o === 0 ? writeSync(fd, b, 0, 7) : 0) });
    expect([shortW.s.keep(stateOf(WORLD, MOVED)), shortW.held()]).toEqual(["short_write", { files: ["view-core1.json"], text: viewText(WORLD, AT_P2)! }]);
    let failing = true;
    const exdev = withGood({ rename: (from, to) => { if (failing) throw Object.assign(new Error("x"), { code: "EXDEV" }); renameSync(from, to); } });
    expect([exdev.s.keep(stateOf(WORLD, MOVED)), exdev.held()]).toEqual(["EXDEV", { files: ["view-core1.json"], text: viewText(WORLD, AT_P2)! }]);
    failing = false;
    expect([exdev.s.keep(stateOf(WORLD, MOVED)), exdev.held()]).toEqual([null, { files: ["view-core1.json"], text: viewText(WORLD, MOVED)! }]);
    const busy = withGood({ rename: () => { throw Object.assign(new Error("x"), { code: "EXDEV" }); }, remove: () => { throw Object.assign(new Error("b"), { code: "EBUSY" }); } });
    expect([busy.s.keep(stateOf(WORLD, MOVED)), busy.held().files.length, busy.held().text]).toEqual(["EXDEV", 2, viewText(WORLD, AT_P2)!]);
  });
});

describe("a rerun of the screen on the same core", () => {
  async function first(core: FakeHcCore, folder: string, cols = 120, rows = 40): Promise<Run> {
    const run = await Run.start({ core, views: new ViewStore(folder), cols, rows });
    runs.push(run); await run.live(); await run.advance(1);
    return run;
  }
  const close = async (run: Run) => { runs.splice(runs.indexOf(run), 1); await run.close(); };

  it.each([45, 120])("an unchanged zoomed restart keeps remembered focus without view_moved at %s columns", async (cols) => {
    const [folder, core] = [scratch(), demoCore()];
    const layout = (zoomed: string | null) => ({ schema: 1, workspaces: [{ id: "w-ovis", tabs: [{ id: "t-main", root: { split: "right", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } }, zoomed }] }] });
    core.docs.set(OVIS_LAYOUT_DOC, { value: layout("t2"), version: 1 });
    const before = await first(core, folder, cols);
    expect(before.loop.model().focus.panes["t-main"]).toBe("t1");
    await close(before);
    const again = await first(core, folder, cols);
    expect([again.loop.panes.views().filter((v) => !v.covered).map((v) => v.terminal), again.loop.model().notices.map((n) => n.code).includes("view_moved"), again.loop.model().focus.panes["t-main"]])
      .toEqual([["t2"], false, "t1"]);
    await again.loop.link.call("doc.set", { name: OVIS_LAYOUT_DOC, value: layout(null), version: 1 });
    await again.advance(200); await again.live(); again.type("z"); await again.settle();
    expect(["t1", "t2"].map((id) => core.program(id).receivedHex())).toEqual(["7a", ""]);
  }, TEST_MS);

  it("restores focus cleanly without secrets, reports gone panes/unwritable dirs, and isolates files across reconnects", async () => {
    const [folder, core] = [scratch(), demoCore()];
    const before = await first(core, folder);
    await before.keys("ctrl+b,n,ctrl+b,p,ctrl+b,tab"); await before.live(); await before.advance(1);
    await before.keys("typed-secret-1234"); core.program("t2").output("printed-secret-5678\r\n"); await before.advance(100);
    expect(before.loop.model().focus.panes["t-main"]).toBe("t2");
    await close(before);
    const files = readdirSync(folder);
    const text = readFileSync(join(folder, files[0]!), "utf8");
    expect([files, ["typed-secret", "printed-secret", "\"ovis\"", "\"main\"", "\"logs\"", "shell", "files", "문서", "안녕"].filter((s) => text.includes(s))]).toEqual([["view-fake0000.json"], []]);
    const again = await first(core, folder, 45, 30);
    expect([again.loop.model().focus.panes["t-main"], again.loop.panes.views().map((v) => v.terminal).sort(), again.loop.model().notices]).toEqual(["t2", ["t1", "t2"], []]);
    await close(again);

    core.remove("t2");
    const moved = await first(core, folder); await moved.advance(10);
    expect([moved.loop.model().focus.panes["t-main"], moved.loop.model().notices.map((n) => n.code), moved.grid().join("\n").includes("view_moved: the place this core was left at is gone")])
      .toEqual(["t1", ["view_moved"], true]);
    await close(moved);

    const badDir = join(scratch(), "file"); writeFileSync(badDir, "not a folder");
    const badRun = await first(demoCore(), badDir); await badRun.keys("ctrl+b,n"); await badRun.advance(1);
    expect([badRun.loop.model().focus.tabs["w-ovis"], badRun.loop.model().notices.map((n) => [n.code, n.data])])
      .toEqual(["t-logs", [["view_unread", { reason: "unreadable" }], ["view_unsaved", { reason: "EEXIST" }]]]);
    await close(badRun);

    const fDiff = scratch();
    const rDiff = await first(demoCore("coreone"), fDiff); await rDiff.keys("ctrl+b,n"); await rDiff.advance(1);
    const kept = readFileSync(join(fDiff, "view-coreone.json"), "utf8");
    expect(JSON.parse(kept).focus.tabs["w-ovis"]).toBe("t-logs");
    await rDiff.cutLine(); await rDiff.advance(1_000);
    const other = new FakeHcCore({ core: { id: "coretwo", name: "two" } }); agents.build(other);
    const listener = await other.listen(rDiff.socket);
    try {
      await rDiff.advance(10_000);
      expect([rDiff.loop.link.state, rDiff.loop.model().focus.workspace === "w-ovis", readFileSync(join(fDiff, "view-coreone.json"), "utf8"), readFocus(fDiff, "coretwo").workspace])
        .toEqual([expect.objectContaining({ kind: "Online", epoch: 2 }), false, kept, rDiff.loop.model().focus.workspace]);
    } finally { await close(rDiff); await listener.close(); }

    const [fSame, sameCore] = [scratch(), demoCore()];
    const rSame = await first(sameCore, fSame);
    await rSame.keys("ctrl+b,n"); await rSame.advance(1);
    expect(readFocus(fSame).tabs["w-ovis"]).toBe("t-logs");
    await rSame.cutLine(); await rSame.advance(1_000); await rSame.keys("ctrl+b,n"); await rSame.advance(1);
    expect([rSame.loop.link.state.kind, rSame.loop.model().focus.tabs["w-ovis"]]).toEqual(["Offline", "t-main"]);
    await rSame.listen(); await rSame.advance(10_000);
    expect([rSame.loop.link.state, readFocus(fSame).tabs["w-ovis"]]).toEqual([expect.objectContaining({ kind: "Online", epoch: 2 }), "t-main"]);
    await rSame.keys("ctrl+b,n"); await rSame.advance(1);
    expect([readFocus(fSame).tabs["w-ovis"], rSame.loop.model().notices.map((n) => n.code)]).toEqual(["t-logs", []]);
    await rSame.cutLine(); await rSame.advance(1_000); await rSame.keys("ctrl+b,n");
    expect([rSame.loop.link.state.kind, rSame.loop.model().focus.tabs["w-ovis"]]).toEqual(["Offline", "t-main"]);
    await close(rSame);
    expect((await first(sameCore, fSame)).loop.model().focus.tabs["w-ovis"]).toBe("t-main");
  }, TEST_MS);

  it.each([["coreone", false], ["coretwo", false], ["coreone", true], ["coretwo", true]] as const)(
    "an empty core's pending Logs view only follows its own core (reconnect: %s, initially empty: %s)", async (id, initiallyEmpty) => {
      const [folder, original] = [scratch(), demoCore("coreone")];
      const before = await first(original, folder); await before.keys("ctrl+b,n"); await close(before);
      const file = join(folder, "view-coreone.json");
      const kept = readFileSync(file, "utf8");
      expect(JSON.parse(kept).focus.tabs["w-ovis"]).toBe("t-logs");
      const claimed = (cid: string) => { const c = new FakeHcCore({ core: { id: cid, name: cid } }); c.docs.set(OVIS_LAYOUT_DOC, { value: { schema: OVIS_LAYOUT_SCHEMA, workspaces: [], first_workspace: { opening: true, until: FIRST_CLAIM_MS } }, version: 1 }); return c; };
      const empty = await Run.start({ core: claimed("coreone"), views: new ViewStore(folder) });
      runs.push(empty);
      expect(empty.loop.model().world.workspaces).toEqual([]);
      await empty.cutLine(); await empty.advance(1_000);
      const other = id === "coreone" && !initiallyEmpty ? original : initiallyEmpty ? claimed(id) : demoCore(id);
      const listener = await other.listen(empty.socket);
      try {
        await empty.advance(10_000);
        expect(empty.loop.link.state).toMatchObject({ kind: "Online", epoch: 2 });
        if (initiallyEmpty) { expect(empty.loop.model().world.workspaces).toEqual([]); demo.build(other); await empty.advance(100); }
        const tab = id === "coreone" ? "t-logs" : "t-main";
        expect([empty.loop.model().focus.tabs["w-ovis"], readFocus(folder, id).tabs["w-ovis"], empty.loop.model().notices.some(({ code }) => code === "view_moved")])
          .toEqual([tab, tab, initiallyEmpty && id === "coreone"]);
        if (id !== "coreone") expect(readFileSync(file, "utf8")).toBe(kept);
      } finally { await close(empty); await listener.close(); }
    }, TEST_MS);
});
