import { afterEach, expect, it } from "bun:test";
import { FRAME_DATA } from "../../server/herdr-core/connection.ts";
import { place } from "../testing/fixtures/fixture.ts";
import { keyBytes } from "../testing/keys.ts";
import { Stage } from "../testing/pane-harness.ts";
import { Run } from "../testing/run.ts";
import { FRAME_PASS_MS } from "./deadlines.ts";

const runs: Run[] = [];
afterEach(async () => { for (const run of runs.splice(0)) await run.close(); });

const HISTORY = Array.from({ length: 32 }, (_, r) =>
  r === 0 ? "Old needle" : r === 14 ? "Middle needle" : r === 29 ? "Recent needle" : r === 30 ? "upper words" : r === 31 ? "alpha beta gambit" : `row-${r}`).join("\r\n") + "\r";

async function start(paint = HISTORY, other?: string): Promise<Run> {
  const run = await Run.start({
    cols: other === undefined ? 59 : 120, rows: other === undefined ? 13 : 12,
    fixture: { build(core) { const w = { space: "work", spaceName: "work", tab: "one", tabName: "one" }; place(core, w, paint); if (other !== undefined) place(core, w, other); } },
  });
  runs.push(run);
  await run.live(); await run.advance(1); await run.keys("ctrl+b,[");
  return run;
}

const clips = (run: Run) => [...run.host.output().matchAll(/\x1b]52;c;([A-Za-z0-9+/=]+)\x1b\\/g)].map((m) => Buffer.from(m[1] ?? "", "base64").toString("utf8"));
const data = (run: Run) => run.sent.filter(({ kind, channel }) => kind === FRAME_DATA && channel !== 0).map(({ payload }) => Buffer.from(payload).toString());
const keysAdv = async (run: Run, keys: string, ms = 10) => { await run.keys(keys); await run.advance(ms); };
const outAdv = async (run: Run, bytes: string | Buffer, ms = 10) => { run.core.program("t1").output(bytes); await run.advance(ms); };

async function withRival(paint: string, cols: number, rows: number, fn: (run: Run) => Promise<void>) {
  const run = await start(paint);
  const rival = new Stage(run.core).rival();
  try { await run.keys("q"); await rival.attach("t1", cols, rows); await run.advance(300); await run.live(); await fn(run); }
  finally { await rival.detach(); rival.close(); }
}

it.each([
  ["l", "l", "l"], ["h", "l,l,h", "l"], ["k", "k", "u"], ["j", "k,j", "a"], ["w", "w", "b"], ["b", "w,w,b", "b"],
  ["0", "w,0", "a"], ["$", "l,$", "t"], ["g", "g", "O"], ["G", "g,G", "a"], ["ctrl+u", "ctrl+u,l,l,l,l,l", "6"],
  ["ctrl+d", "ctrl+u,ctrl+d", "a"], ["arrows", "up,right,down,left", "a"],
])("key table: %s", async (_key, keys, text) => {
  const run = await start();
  await run.keys(`${keys},v,y`);
  expect(clips(run)).toEqual([text]);
});

it("search scrolls matches, handles Escape/Backspace/empty/missing queries, and places cursor", async () => {
  const run = await start();
  const col13 = () => run.grid().map((r) => r.slice(0, 13));
  await keysAdv(run, "/,NEEDLE,enter"); expect(col13()).toContain("Recent needle");
  await keysAdv(run, "n"); expect([col13().includes("Middle needle"), col13().includes("Recent needle")]).toEqual([true, false]);
  await keysAdv(run, "N"); expect([col13().includes("Recent needle"), col13().includes("Middle needle")]).toEqual([true, false]);
  await keysAdv(run, "g,/,que"); expect(run.grid()[2]?.slice(0, 10)).toBe("Old needle");
  await keysAdv(run, "esc", 160); expect(run.grid()[12]?.slice(0, 17)).toBe("alpha beta gambit");
  await keysAdv(run, "ctrl+b,[,g,/,Recent needle😀,backspace,enter"); expect(col13()).toContain("Recent needle");
  await keysAdv(run, "g,/,not-in-this-history,enter,n"); expect(run.loop.report().mode.notice).toBe("copy_no_match");
  await keysAdv(run, "/,enter,N"); expect([run.grid()[2]?.slice(0, 10), run.loop.report().mode.notice]).toEqual(["Old needle", undefined]);
  await keysAdv(run, "/,한abc");
  const bar = run.grid()[12];
  const cursor = [...run.host.output().matchAll(/\x1b\[(\d+);(\d+)H/g)].at(-1);
  expect([bar?.startsWith(" COPY  /한abc"), bar?.endsWith("enter search  esc cancel"), cursor?.slice(1)])
    .toEqual([true, true, ["13", String(Bun.stringWidth(" COPY  /한abc") + 1)]]);
});

it("copies wide/combining and backward line selections, blocks pane input, handles half pages, repeat entry, and sync output", async () => {
  const w = await start("left\r\n한글 e\u0301\r");
  await w.keys("v,l,l,l,y");
  expect([clips(w), w.loop.model().mode.name, w.loop.model().notices.at(-1)]).toEqual([["한글 e\u0301"], "terminal", expect.objectContaining({ code: "copied", calm: true })]);

  const b = await start("left\r\nright\r");
  await b.keys("V,k,y");
  expect(clips(b)).toEqual(["left\nright"]);

  const blk = await start();
  blk.forget();
  await blk.keys(Array.from({ length: 30 }, (_, i) => ["h", "j", "x", "ctrl+b", "["][i % 5]).join(","));
  blk.type("\x1b[200~paste that never reaches the program\x1b[201~");
  await blk.keys("press@4:5,release@4:5");
  expect(data(blk)).toEqual([]);
  blk.type("qafter"); await blk.advance(1);
  expect(data(blk)).toEqual(["after"]);
  await blk.keys("Z");
  expect(data(blk)).toEqual(["after", "Z"]);

  const hp = await start();
  await keysAdv(hp, "ctrl+u"); expect(hp.grid()[2]?.slice(0, 6)).toBe("row-17");
  await keysAdv(hp, "ctrl+d"); expect(hp.grid()[2]?.slice(0, 6)).toBe("row-22");

  const rep = await start();
  await keysAdv(rep, "g,V,/,needle,esc", 160);
  await rep.keys("ctrl+b,[,n,y,q,ctrl+b,[,v,y");
  expect([clips(rep), data(rep)]).toEqual([["a"], []]);

  const sync = await start();
  await outAdv(sync, "\x1b[?2026hNEW");
  await sync.keys("v,y");
  expect([sync.loop.model().mode.name, clips(sync), data(sync)]).toEqual(["copy", [], []]);
});

it("restores viewports across resize, alt-screen round-trips, exit, and output-cleared selection", async () => {
  const rs = await start();
  await keysAdv(rs, "g,v,l");
  const cur = rs.loop.panes.view("t1")?.emulator;
  rs.host.resize(60, 13); await rs.advance(20);
  expect([rs.loop.panes.view("t1")?.emulator === cur, rs.grid()[12]?.slice(0, 17), rs.loop.model().mode.name]).toEqual([true, "alpha beta gambit", "terminal"]);
  await rs.advance(180); await rs.live();
  expect([rs.loop.panes.view("t1")?.emulator === cur, rs.grid()[12]?.slice(0, 17), clips(rs)]).toEqual([false, "alpha beta gambit", []]);

  const alt = await start();
  await alt.keys("g,v,l");
  await outAdv(alt, "\x1b[?1049h\x1b[HALT\r");
  expect([alt.loop.model().mode.name, alt.grid()[2]?.slice(0, 3)]).toEqual(["terminal", "ALT"]);
  await outAdv(alt, "\x1b[?1049l");
  expect([alt.grid()[12]?.slice(0, 17), clips(alt)]).toEqual(["alpha beta gambit", []]);

  const off = await start();
  await keysAdv(off, "q,wheelup@4:5");
  expect(off.grid()[2]?.slice(0, 6)).toBe("row-18");
  await keysAdv(off, "ctrl+b,[,g"); expect(off.grid()[2]?.slice(0, 10)).toBe("Old needle");
  await keysAdv(off, "q"); expect(off.grid()[2]?.slice(0, 6)).toBe("row-18");
  await keysAdv(off, "ctrl+b,[,g");
  await outAdv(off, "\x1b[?1049hALT"); await outAdv(off, "\x1b[?1049l");
  expect(off.grid()[2]?.slice(0, 6)).toBe("row-18");

  const ex = await start();
  await ex.keys("g,V"); ex.core.program("t1").exit(0); await ex.advance(20);
  expect([ex.loop.model().mode.name, ex.loop.panes.view("t1")]).toEqual(["terminal", undefined]);

  const clr = await start("before\r");
  await clr.keys("V"); await outAdv(clr, "after\r"); await clr.keys("y");
  expect([clr.loop.model().mode.name, clips(clr)]).toEqual(["copy", []]);
});

const WRAPPED_URL = `https://example.org/${"seg/".repeat(12)}tail/file.ts:12`;
const LONG_URL = `https://example.org/${"seg/".repeat(27)}end.html`;
const WRAPPED_PATH = `./${"directory-name/".repeat(4)}src/components/Widget.tsx:120:8`;
const WRAPPED_HASH = " ".repeat(45) + "0123456789abcdef".repeat(4);
const WRAP_CUTS = [
  ["URL", [WRAPPED_URL.slice(0, 58)], "g/seg/seg/tail/file.ts:12"],
  ["URL over 3 rows", [LONG_URL.slice(0, 58), LONG_URL.slice(58, 116)], "seg/seg/seg/end.html"],
  ["path", [WRAPPED_PATH.slice(0, 58)], "ame/src/components/Widget.tsx:120:8"],
  ["Korean path", [`./${"디렉터리/".repeat(6)}디`], "렉터리/소스/위젯.tsx:120:8"],
  ["hash", [WRAPPED_HASH.slice(0, 58)], "def0123456789abcdef0123456789abcdef0123456789abcdef"],
] as const;

it.each(WRAP_CUTS)("pruned wrapped %s (live vs replay)", async (_kind, head, tail) => {
  const live = await start();
  await live.keys("q");
  const full = head.join("") + tail;
  await outAdv(live, Buffer.from(`\x1bcone\r\n${(`${full}\r\n`).repeat(2999)}${full}\r`), 20);
  await keysAdv(live, "ctrl+b,[,g,f");
  expect(live.grid()[2]?.slice(0, tail.length)).toBe(tail);
  await live.keys("1");
  expect([clips(live), data(live)]).toEqual([[full.trimStart()], []]);

  const broken = [...head, tail].join("\r\n");
  const rep = await start("one\r\n" + (`${broken}\r\n`).repeat(2999) + broken + "\r");
  await keysAdv(rep, "g,f");
  expect(rep.grid()[2]?.slice(0, tail.length)).toBe(tail);
  await rep.keys("1");
  expect([clips(rep), data(rep)]).toEqual([[], []]);
});

it.each([
  ["a URL scheme", "https://whole.test/a", "1ttps://whole.test/a", "https://whole.test/a"],
  ["a file scheme", "file:///docs/guide.md", "1ile:///docs/guide.md", "file:///docs/guide.md"],
  ["a dot root", "./docs/guide.md", "1/docs/guide.md", "./docs/guide.md"],
  ["a parent root", "../docs/guide.md", "1./docs/guide.md", "../docs/guide.md"],
  ["a home root", "~/docs/guide.md", "1/docs/guide.md", "~/docs/guide.md"],
  ["an explicitly spaced hash", " c0ffee42", " 10ffee42", "c0ffee42"],
  ["an explicitly spaced absolute path", " /docs/guide.md", " 1docs/guide.md", "/docs/guide.md"],
  ["a token after a clipped one", "tail/file.ts c0ffee42", "tail/file.ts 10ffee42", "c0ffee42"],
  ["a token after a slash-leading tail", "/tail/file.ts c0ffee42", "/tail/file.ts 10ffee42", "c0ffee42"],
  ["a token after punctuation inside a tail", "(c0ffee42) /whole.md", "(c0ffee42) 1whole.md", "/whole.md"],
  ["a token after a scheme within the first field", "(https://cut.test/a) c0ffee42", "(https://cut.test/a) 10ffee42", "c0ffee42"],
])("oldest row can prove %s", async (_kind, line, drawn, target) => {
  const run = await start(`${line}\r\n${"padding\r\n".repeat(14)}end\r`);
  await keysAdv(run, "g,f");
  expect(run.grid()[2]?.slice(0, drawn.length)).toBe(drawn);
  await run.keys("1");
  expect(clips(run)).toEqual([target]);
});

it("hints copy fixture targets, wrapped lines, parens, and skip stale/clipped/marginal/malformed/overflow targets", async () => {
  const hint = async (paint: string, keys: string, digit = "1") => {
    const run = await start(paint);
    await keysAdv(run, keys);
    const grid = run.grid();
    await run.keys(digit);
    return { grid, copied: clips(run) };
  };
  for (const [digit, target] of [["1", "https://example.org/a"], ["2", "./docs/guide.md:12"], ["3", "c0ffee42"]] as const) {
    const { grid, copied } = await hint("한 https://example.org/a\r\n./docs/guide.md:12 c0ffee42\r", "f", digit);
    expect([grid[2]?.slice(0, 9), grid[3]?.slice(0, 24), copied]).toEqual(["한 1ttps:/", "2/docs/guide.md:12 30ffe", [target]]);
  }

  const stale = await start("https://example.org/a\r");
  await keysAdv(stale, "f"); expect(stale.grid()[2]?.slice(0, 5)).toBe("1ttps");
  await outAdv(stale, "https://example.org/b\r"); await stale.keys("1");
  expect(clips(stale)).toEqual([]);

  const edgeUrl = "https://example.org/" + "a".repeat(38);
  const om = await hint(`${edgeUrl}\r\n\r\n${"padding\r\n".repeat(14)}end\r`, "g,f");
  expect([om.grid[2]?.slice(0, 58), om.copied]).toEqual([edgeUrl, []]);

  const intact = await hint((`${WRAPPED_URL}\r\n`).repeat(2999) + WRAPPED_URL + "\r", "g,f");
  expect([intact.grid[2]?.slice(0, 5), intact.copied]).toEqual(["1ttps", [WRAPPED_URL]]);

  for (const [line, label] of [[WRAPPED_URL, "1ttps"], [`./${"directory/".repeat(5)}abcde한글/파일.ts:12`, "1/dir"], [WRAPPED_HASH, "11234"]] as const) {
    const { grid, copied } = await hint(`${line}\r\nhttps://next.test/a\r`, "f");
    const indent = line.length - line.trimStart().length;
    expect([grid[2]?.slice(indent, indent + 5), grid[4]?.slice(0, 5), copied]).toEqual([label, "2ttps", [line.trimStart()]]);
  }

  const above = await hint(`${WRAPPED_URL} https://same.test/a\r\nhttps://next.test/a\r\n${"padding\r\n".repeat(7)}last\r`, "f");
  expect([above.grid[2]?.slice(0, 8), above.grid[2]?.endsWith(" https://same.test/a"), above.grid[3]?.slice(0, 5), above.copied])
    .toEqual(["g/seg/se", true, "1ttps", ["https://next.test/a"]]);

  for (const [paint, row, prefix] of [
    [`${edgeUrl}\r\n\r\nhttps://next.test/a\r`, 2, "https"],
    [`${WRAPPED_URL.slice(0, 58)}\r\n${WRAPPED_URL.slice(58)} https://next.test/a\r`, 3, "g/seg/se"],
    [`./${"directory/".repeat(5)}abcde\r\n한글/파일.ts https://next.test/a\r`, 3, "한글"],
  ] as const) {
    const { grid, copied } = await hint(paint, "f");
    expect([grid[row]?.slice(0, prefix.length), copied]).toEqual([prefix, ["https://next.test/a"]]);
  }

  const twelve = await start(Array.from({ length: 6 }, (_, i) => `https://a.test/${2 * i} https://b.test/${2 * i + 1}`).join("\r\n"));
  await keysAdv(twelve, "f");
  expect([twelve.grid().slice(1, 7).flatMap((r) => [...r.matchAll(/(\d+)ttps:/g)].map((m) => m[1])), twelve.grid()[6]?.endsWith(" https://b.test/9"), twelve.grid()[7]])
    .toEqual([["1", "2", "3", "4", "5", "6", "7", "8", "9"], true, "https://a.test/10 https://b.test/11"]);

  for (const [line, target] of [["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"], ["(see https://example.org/a)", "https://example.org/a"]] as const) {
    expect((await hint(line, "f")).copied).toEqual([target]);
  }
  const mal = await hint("javascript://host/src/a.ts https:// /var/log/messages\r", "f");
  expect([mal.grid[2]?.slice(0, 53), mal.copied]).toEqual(["javascript://host/src/a.ts https:// 1var/log/messages", ["/var/log/messages"]]);
});

it("clips hints and post-exit drags against rival viewer dimensions", async () => {
  await withRival(`${" ".repeat(46)}https://example.org/hidden\r\nhttps://next.test/a\r`, 80, 10, async (run) => {
    expect(run.loop.panes.view("t1")?.actual).toEqual({ cols: 80, rows: 10 });
    await keysAdv(run, "ctrl+b,[,f");
    expect([run.grid()[2]?.slice(46, 51), run.grid()[3]?.slice(0, 5)]).toEqual(["https", "1ttps"]);
    await run.keys("1"); expect(clips(run)).toEqual(["https://next.test/a"]);
  });

  await withRival(`https://next.test/a\r\n${"padding\r\n".repeat(8)}${WRAPPED_URL}\r\nTAIL\r`, 58, 20, async (run) => {
    expect(run.loop.panes.view("t1")?.actual).toEqual({ cols: 58, rows: 20 });
    await keysAdv(run, "ctrl+b,[,g,f");
    expect([run.grid()[2]?.slice(0, 5), run.grid()[11]?.slice(0, 5)]).toEqual(["1ttps", "https"]);
    await run.keys("2"); expect(clips(run)).toEqual([]);
  });

  for (const [cols, rows, paint, move, before, drawn] of [
    [58, 20, `first\r\n${"padding\r\n".repeat(12)}last\r`, "g", "padding", "first"],
    [80, 10, `LEFT-${".".repeat(17)}RIGHT-${"-".repeat(45)}THE-END\r`, "$", "LEFT-", "RIGHT"],
  ] as const) {
    await withRival(paint, cols, rows, async (run) => {
      expect(run.grid()[2]?.slice(0, before.length)).toBe(before);
      await keysAdv(run, `ctrl+b,[,${move}`);
      expect(run.grid()[2]?.slice(0, 5)).toBe(drawn);
      await run.keys("q,press@0:2,drag@4:2,release@4:2");
      expect(clips(run)).toEqual([drawn]);
    });
  }
});

it.each([
  ["held press released on entry", ["press@3:4", "ctrl+b", "[", "release@3:4", "q", "Z"], "\x1b[<0;4;3M\x1b[<0;4;3mZ"],
  ["held drag released at last cell", ["press@3:4", "drag@5:4", "ctrl+b", "[", "release@7:4", "q", "Z"], "\x1b[<0;4;3M\x1b[<32;6;3M\x1b[<0;6;3mZ"],
  ["press begun in copy never reaches program", ["press@3:4", "ctrl+b", "[", "release@3:4", "press@5:4", "q", "release@5:4", "Z"], "\x1b[<0;4;3M\x1b[<0;4;3mZ"],
] as const)("copy mode entered over a held mouse button: %s", async (_name, keys, wire) => {
  for (const reads of ["one read", "a read each", "a frame after each"] as const) {
    const run = await start("\x1b[?1002h\x1b[?1006hpane\r");
    await run.keys("q");
    if (reads === "one read") run.type(keys.map(keyBytes).join(""));
    else for (const k of keys) { await run.keys(k); if (reads === "a frame after each") await run.advance(FRAME_PASS_MS); }
    await run.advance(FRAME_PASS_MS);
    expect([reads, data(run).join("")]).toEqual([reads, wire]);
  }
});

it("handles sync-refused entry, other-pane click, blocked menu action, and explicit focus exit", async () => {
  const ref = await start("\x1b[?1002h\x1b[?1006hpane\r");
  await ref.keys("q"); await outAdv(ref, "\x1b[?2026h");
  await ref.keys("press@3:4,ctrl+b,[,drag@5:4,release@5:4");
  expect([ref.loop.model().mode.name, data(ref).join("")]).toEqual(["terminal", "\x1b[<0;4;3M\x1b[<32;6;3M\x1b[<0;6;3m"]);

  const clk = await start("first\r", "second\r");
  await clk.keys("click@100:5"); expect(clk.loop.model().mode.name).toBe("copy");
  await clk.keys("q,Z");
  expect([clk.core.program("t1").receivedHex(), clk.core.program("t2").receivedHex()]).toEqual(["5a", ""]);

  const m = await start();
  const menu = () => m.loop.dispatch({ type: "action", action: "menu", at: m.clock.current });
  menu(); expect(m.loop.model().overlays).toEqual([]);
  await m.keys("q"); menu();
  expect(m.loop.model().overlays.at(-1)?.kind).toBe("switcher");

  const foc = await start(HISTORY, "second\r");
  await foc.keys("g,V");
  foc.loop.dispatch({ type: "select", target: { kind: "pane", id: "t2" }, at: foc.clock.current });
  await foc.keys("y");
  expect([foc.loop.model().mode.name, clips(foc), foc.core.program("t1").receivedHex(), foc.core.program("t2").receivedHex()]).toEqual(["terminal", [], "", "79"]);
});
