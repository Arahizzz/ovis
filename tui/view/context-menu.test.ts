import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { leaves, OVIS_LAYOUT_DOC, parseOvisLayout } from "../../server/herdr-core/layout-doc.ts";
import { editLayout, passthroughEdit } from "../../server/herdr-core/layout-ops.ts";
import { PANE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import { defaultCheckoutPath, WORKTREE_LABEL } from "../../server/herdr-core/worktrees.ts";
import { ovisServer, type OvisServer } from "../core/ovis-server.ts";
import type { ContextAction } from "../model/context.ts";
import { focused, type Target } from "../model/focus.ts";
import { place } from "../testing/fixtures/fixture.ts";
import { Run } from "../testing/run.ts";

const TEST_MS = 60_000;
const runs: Run[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const run of runs.splice(0)) await run.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function start(options: { git?: boolean; mouse?: boolean; nested?: boolean; server?: OvisServer } = {}): Promise<Run> {
  const core = new FakeHcCore();
  const where = (space: string, tab: string, pane: string, cwd?: string) => ({ space: `w-${space}`, spaceName: space, tab: `t-${space}-${tab}`, tabName: tab, pane, ...(cwd ? { cwd } : {}) });
  place(core, where("work", "one", "LEFT"), "LEFT-READY\r\n");
  place(core, where("work", "one", "RIGHT"), options.mouse ? "RIGHT-READY\r\n\x1b[?1002h\x1b[?1006h" : "RIGHT-READY\r\n");
  place(core, where("work", "two", "SOLO"), "SOLO-READY\r\n");
  place(core, where("docs", "notes", "NOTES"), "NOTES-READY\r\n");
  if (options.git) {
    const home = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "context-"));
    folders.push(home);
    const own = join(home, "repo", ".git", "worktrees", "repo-wt");
    mkdirSync(own, { recursive: true });
    mkdirSync(join(home, "repo-wt"));
    writeFileSync(join(home, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(home, "repo-wt", ".git"), `gitdir: ${own}\n`);
    writeFileSync(join(own, "HEAD"), "ref: refs/heads/feature\n");
    writeFileSync(join(own, "gitdir"), `${join(home, "repo-wt", ".git")}\n`);
    writeFileSync(join(own, "commondir"), "../..\n");
    if (options.nested) {
      mkdirSync(join(home, "repo", "inner", ".git"), { recursive: true });
      writeFileSync(join(home, "repo", "inner", ".git", "HEAD"), "ref: refs/heads/other\n");
      place(core, where("clone", "sh", "INNER", join(home, "repo", "inner")), "INNER-READY\r\n");
    }
    place(core, where("repo", "main", "CODE", join(home, "repo")), "CODE-READY\r\n");
    place(core, where("feat", "wt", "WT", join(home, "repo-wt")), "WT-READY\r\n");
  }
  const run = await Run.start({ core, cols: 120, rows: 40, ...(options.server ? { server: options.server } : {}) });
  runs.push(run);
  await run.live();
  await run.advance(10);
  return run;
}

function cellOf(run: Run, text: string, row?: number): { x: number; y: number } {
  const rows = run.grid();
  const y = row ?? rows.findIndex((l) => l.includes(text));
  const x = rows[y]?.indexOf(text) ?? -1;
  if (y < 0 || x < 0) throw new Error(`no ${text} on the screen:\n${rows.join("\n")}`);
  return { x, y };
}

const top = (run: Run) => run.loop.model().overlays.at(-1);
const menu = (run: Run) => { const o = top(run); return o?.kind === "context" ? { target: o.target, entries: o.entries, cursor: o.cursor, at: o.at } : null; };
const focusOf = (run: Run) => JSON.stringify(run.loop.model().focus);
const paneId = (run: Run, name: string) => run.loop.model().world.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.panes)).find((p) => p.name === name)!.id;
const tabId = (run: Run, name: string) => run.loop.model().world.workspaces.flatMap((w) => w.tabs).find((t) => t.name === name)!.id;
const spaceId = (run: Run, name: string) => run.loop.model().world.workspaces.find((w) => w.name === name)!.id;
const layoutDoc = (run: Run) => parseOvisLayout(run.core.docs.get(OVIS_LAYOUT_DOC)?.value);
const kills = (run: Run) => run.core.calls().filter((c) => c.method === "terminal.kill").map((c) => c.params["terminal"]);
const keys = async (run: Run, seq: string, ms = 20) => { await run.keys(seq); await run.advance(ms); };
const hover = async (run: Run, x: number, y: number) => { run.type(`\x1b[<35;${x + 1};${y + 1}M`); await run.advance(20); };
const escape = (run: Run) => keys(run, "esc", 400);
const rclick = async (run: Run, at: { x: number; y: number }, shift = false) => { await run.advance(400); await keys(run, `${shift ? "shift+" : ""}rclick@${at.x}:${at.y}`); };
async function choose(run: Run, at: { x: number; y: number }, label: string) {
  await rclick(run, at);
  const item = cellOf(run, label);
  await keys(run, `click@${item.x + 1}:${item.y}`, 300);
}
async function openWorktree(run: Run) { await choose(run, cellOf(run, " repo"), "Open worktree..."); await keys(run, "down,enter", 300); }

describe("herdr's right-click menus: opening, keys, and pointer (R1, R3, row 78)", () => {
  it("opens on panes, tabs, and workspaces without changing focus; ignores other chrome and collapsed rail; handles keys/clicks", async () => {
    const run = await start();
    const [before, right, text] = [focusOf(run), paneId(run, "RIGHT"), cellOf(run, "RIGHT-READY")];
    const paneEntries: ContextAction[] = ["rename_pane", "clear_pane_name", "swap_with_focused", "split_vertical", "split_horizontal", "zoom", "passthrough_on", "close_pane"];
    const opened: [string, { x: number; y: number }, Target, readonly ContextAction[]][] = [
      ["pane text", { x: text.x + 3, y: text.y }, { kind: "pane", id: right }, paneEntries],
      ["pane title", { x: cellOf(run, "┌ RIGHT").x + 3, y: 1 }, { kind: "pane", id: right }, paneEntries],
      ["focused bottom border", { x: 50, y: 39 }, { kind: "pane", id: paneId(run, "LEFT") }, ["rename_pane", "clear_pane_name", "split_vertical", "split_horizontal", "zoom", "passthrough_on", "close_pane"]],
      ["tab", cellOf(run, "two", 0), { kind: "tab", id: tabId(run, "two") }, ["new_tab", "rename_tab", "close_tab"]],
      ["workspace row", cellOf(run, "docs"), { kind: "workspace", id: spaceId(run, "docs") }, ["rename_workspace", "close_workspace"]],
    ];
    for (const [where, at, target, entries] of opened) {
      await rclick(run, at);
      expect({ where, menu: menu(run), focus: focusOf(run) }).toEqual({ where, menu: { target, entries, cursor: 0, at }, focus: before });
      await escape(run);
    }
    for (const [where, at] of [["sidebar header", { x: 2, y: 0 }], ["new button", cellOf(run, " new")], ["tab +", cellOf(run, "+", 0)], ["agents header", cellOf(run, "agents")]] as const) {
      await rclick(run, at);
      expect({ where, open: run.loop.model().overlays.length, focus: focusOf(run) }).toEqual({ where, open: 0, focus: before });
    }
    await keys(run, "ctrl+b,b");
    await rclick(run, { x: 1, y: 1 });
    expect(run.loop.model().overlays).toEqual([]);
    await keys(run, "ctrl+b,b");

    const rText = cellOf(run, "RIGHT-READY");
    await rclick(run, { x: rText.x + 3, y: rText.y });
    await run.keys("up");
    expect(menu(run)?.cursor).toBe(0);
    await run.keys("down,down,down,down,down,down,down,down,down,down,x");
    expect(menu(run)?.cursor).toBe(7);
    const zoom = cellOf(run, "│Zoom");
    await keys(run, `move@${zoom.x + 3}:${zoom.y}`);
    expect(menu(run)?.cursor).toBe(5);
    await rclick(run, cellOf(run, "two", 0));
    expect(menu(run)?.target).toEqual({ kind: "pane", id: right });
    const left = cellOf(run, "LEFT-READY");
    await keys(run, `click@${left.x + 2}:${left.y + 3}`);
    expect([run.loop.model().overlays.length, focusOf(run)]).toEqual([0, before]);
  }, TEST_MS);

  it("handles any-motion (1003) selection across menus/picker/switcher and program mouse modes 1002 vs 1003", async () => {
    const run = await start({ mouse: true });
    expect(run.host.output()).toContain("\x1b[?1003h");
    const [right, text] = [paneId(run, "RIGHT"), cellOf(run, "RIGHT-READY")];
    const sent = () => Buffer.from(run.core.program(right).receivedHex(), "hex").toString();

    await rclick(run, { x: text.x + 3, y: text.y });
    const zoom = cellOf(run, "│Zoom");
    await hover(run, zoom.x + 3, zoom.y);
    expect(menu(run)?.cursor).toBe(5);
    await escape(run);

    await keys(run, "ctrl+b,enter");
    const help = cellOf(run, "help");
    await hover(run, help.x + 1, help.y);
    expect(top(run)).toEqual(expect.objectContaining({ kind: "menu", cursor: 1 }));
    await escape(run);

    await keys(run, "ctrl+b,g");
    const solo = cellOf(run, "SOLO");
    await hover(run, solo.x, solo.y);
    expect(top(run)).toEqual(expect.objectContaining({ kind: "goto", chosen: paneId(run, "SOLO") }));
    const heading = cellOf(run, " docs");
    await hover(run, heading.x + 3, heading.y);
    expect(top(run)).toEqual(expect.objectContaining({ kind: "goto", chosen: `heading:${spaceId(run, "docs")}` }));
    await keys(run, "enter", 50);
    expect(run.loop.model().focus.workspace).toBe(spaceId(run, "docs"));

    run.host.resize(45, 30); await run.advance(400);
    await keys(run, "ctrl+b,w");
    const opened = top(run);
    const docs = cellOf(run, "docs");
    await hover(run, docs.x + 2, docs.y);
    const overlay = top(run);
    expect(overlay?.kind === "switcher" && opened?.kind === "switcher" && overlay.cursor === opened.cursor).toBe(true);
    await escape(run);
    run.host.resize(120, 40); await run.advance(400);
    await keys(run, "ctrl+b,w,up,enter", 50);

    const rText = cellOf(run, "RIGHT-READY");
    await hover(run, rText.x + 2, rText.y + 1);
    expect(sent()).toBe("");
    await keys(run, `click@${rText.x + 1}:${rText.y}`, 50);
    const before = sent();
    await hover(run, rText.x + 4, rText.y + 2);
    expect(sent()).toBe(before);
    run.core.program(right).output("\x1b[?1003h");
    await run.advance(50);
    const afterMode = sent();
    await hover(run, rText.x + 4, rText.y + 2);
    expect(sent().slice(afterMode.length)).toMatch(/^\x1b\[<35;\d+;\d+M$/);
  }, TEST_MS);
});

describe("pane, tab, and workspace entries (R4, R5, R6)", () => {
  it("runs pane, tab, and workspace entries", async () => {
    const run = await start();
    const [left, right] = [paneId(run, "LEFT"), paneId(run, "RIGHT")];
    const at = () => ({ x: cellOf(run, "RIGHT-READY").x + 3, y: cellOf(run, "RIGHT-READY").y });
    const tab = () => layoutDoc(run)!.workspaces.flatMap((w) => w.tabs).find((one) => leaves(one.root).includes(left))!;
    const foc = () => focused(run.loop.model().world, run.loop.model().focus).pane;

    await choose(run, at(), "Clear pane name");
    expect(run.core.calls().filter((c) => c.method === "terminal.label").map((c) => c.params)).toContainEqual({ terminal: right, labels: { [PANE_NAME_LABEL]: "" } });
    await choose(run, at(), "Swap with focused pane");
    expect([leaves(tab().root), foc()?.id]).toEqual([[right, left], left]);
    await choose(run, at(), "Zoom");
    expect([tab().zoomed, foc()?.id]).toEqual([right, right]);
    await keys(run, "ctrl+b,z", 50);
    const made = run.core.calls().filter((c) => c.method === "terminal.run").length;
    await choose(run, at(), "Split down");
    await run.advance(100);
    expect([run.core.calls().filter((c) => c.method === "terminal.run").length, foc()?.id === left || foc()?.id === right, foc()?.name]).toEqual([made + 1, false, ""]);
    await choose(run, at(), "Close pane");
    expect([run.loop.model().overlays, kills(run)]).toEqual([[], [right]]);

    const beforeWs = run.loop.model().focus.workspace;
    await choose(run, cellOf(run, "docs"), "Rename");
    expect([run.loop.model().focus.workspace, top(run)]).toEqual([beforeWs, expect.objectContaining({ kind: "text", purpose: "rename_workspace", field: expect.objectContaining({ original: "docs" }) })]);
    await escape(run);
    await choose(run, cellOf(run, "docs"), "Close");
    expect(top(run)).toEqual(expect.objectContaining({ kind: "confirm", purpose: "close_workspace", target: { kind: "workspace", id: spaceId(run, "docs") } }));
    await escape(run);

    await choose(run, cellOf(run, "two", 0), "New tab");
    expect([focused(run.loop.model().world, run.loop.model().focus).tab?.name, top(run)])
      .toEqual(["two", expect.objectContaining({ kind: "text", purpose: "new_tab", field: expect.objectContaining({ original: "3" }) })]);
    await escape(run);
    await keys(run, "ctrl+b,1");
    const solo = paneId(run, "SOLO");
    await choose(run, cellOf(run, "two", 0), "Close");
    expect(kills(run)).toEqual([right, solo]);
  }, TEST_MS);

  it("toggles right-click passthrough (with shift override) and preserves it across workspace moves", async () => {
    const run = await start({ mouse: true });
    const [right, text] = [paneId(run, "RIGHT"), cellOf(run, "RIGHT-READY")];
    const passthrough = () => layoutDoc(run)!.workspaces.flatMap((w) => w.tabs).flatMap((t) => t.passthrough ?? []);

    await choose(run, { x: text.x + 3, y: text.y }, "Send right-clicks to pane");
    expect(passthrough()).toEqual([right]);
    await rclick(run, { x: text.x + 3, y: text.y });
    expect([run.loop.model().overlays, Buffer.from(run.core.program(right).receivedHex(), "hex").toString(), focused(run.loop.model().world, run.loop.model().focus).pane?.id])
      .toEqual([[], "\x1b[<2;4;1M\x1b[<2;4;1m", right]);
    await rclick(run, { x: text.x + 3, y: text.y }, true);
    expect(menu(run)?.entries).toContain("passthrough_off");
    const back = cellOf(run, "Use the right-click menu");
    await keys(run, `click@${back.x + 1}:${back.y}`, 50);
    expect(passthrough()).toEqual([]);

    const move = await start();
    const [mRight, mText] = [paneId(move, "RIGHT"), cellOf(move, "RIGHT-READY")];
    await choose(move, { x: mText.x + 3, y: mText.y }, "Send right-clicks to pane");
    const kept = () => layoutDoc(move)!.workspaces.flatMap((w) => w.tabs).flatMap((t) => (t.passthrough ?? []).map((p) => [t.id, p]));
    expect(kept()).toEqual([[tabId(move, "one"), mRight]]);
    await keys(move, `click@${mText.x + 3}:${mText.y}`, 400);
    await keys(move, "ctrl+b,w,down,m", 400);
    const holder = () => move.loop.model().world.workspaces.flatMap((w) => w.tabs.map((t) => ({ workspace: w.name, tab: t }))).find(({ tab }) => tab.panes.some((p) => p.id === mRight))!;
    expect([holder().workspace, holder().tab.id === tabId(move, "one"), holder().tab.passthrough]).toEqual(["docs", false, [mRight]]);
    const notes = paneId(move, "NOTES");
    await editLayout(move.loop.link, passthroughEdit(notes, true));
    await move.advance(100);
    expect([kept().sort(), holder().tab.passthrough]).toEqual([[[holder().tab.id, mRight], [tabId(move, "notes"), notes]].sort(), [mRight]]);
  }, TEST_MS);
});

describe("git workspace and Ovis server worktree entries (R7, row 83)", () => {
  const standIn = (answers: Record<string, (body: Record<string, unknown>) => Response>) => {
    const asked: { url: string; body: unknown }[] = [];
    const server = ovisServer("http://127.0.0.1:9", async (url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      asked.push({ url, body });
      const answer = answers[url.slice(url.lastIndexOf("/") + 1).replace(/-checked$/, "")];
      if (!answer) throw new TypeError("connection refused");
      return answer(body);
    });
    return { asked, server };
  };
  const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("ignores nested repo workspaces and groups, collapses, and closes git worktrees", async () => {
    const nested = await start({ git: true, nested: true });
    await choose(nested, cellOf(nested, " repo"), "Open worktree...");
    const nd = top(nested);
    expect(nd?.kind === "worktrees" && nd.checkouts.map(({ label, open }) => [label, open])).toEqual([["main", spaceId(nested, "repo")], ["feature", spaceId(nested, "feat")]]);
    await keys(nested, "down,enter", 300);
    expect(nested.core.calls().filter((c) => c.method === "terminal.label" && WORKTREE_LABEL in (c.params["labels"] as object)).map((c) => c.params["terminal"]).sort())
      .toEqual([paneId(nested, "CODE"), paneId(nested, "WT")].sort());

    const run = await start({ git: true });
    const [repo, feat] = [spaceId(run, "repo"), spaceId(run, "feat")];
    await rclick(run, cellOf(run, "repo"));
    expect(menu(run)?.entries).toEqual(["rename_workspace", "close_workspace", "new_worktree", "open_worktree"]);
    await escape(run);
    await choose(run, cellOf(run, "repo"), "Open worktree...");
    const d = top(run);
    expect(d?.kind === "worktrees" && d.checkouts.map(({ label, open }) => [label, open])).toEqual([["main", repo], ["feature", feat]]);
    await keys(run, "down,enter", 100);
    const world = run.loop.model().world;
    expect([
      run.loop.model().focus.workspace,
      run.core.calls().filter((c) => c.method === "terminal.label" && WORKTREE_LABEL in (c.params["labels"] as object)).length,
      world.workspaces.find((w) => w.id === repo)?.group, world.workspaces.find((w) => w.id === feat)?.parent,
      run.grid()[cellOf(run, "repo").y]!.slice(0, 26),
    ]).toEqual([feat, 2, { collapsed: false }, repo, " · repo                 ▾│"]);
    await rclick(run, cellOf(run, "└─"));
    expect(menu(run)?.entries).toEqual(["rename_workspace", "close_workspace", "delete_checkout"]);
    await escape(run);
    await keys(run, `click@${cellOf(run, "work").x + 1}:${cellOf(run, "work").y}`, 50);
    await choose(run, cellOf(run, "repo"), "Collapse");
    expect([layoutDoc(run)!.workspaces.find((w) => w.id === repo)?.collapsed, run.grid().some((l) => l.slice(0, 26).includes("└─"))]).toEqual([true, false]);
    const ends = [paneId(run, "CODE"), paneId(run, "WT")].sort();
    await choose(run, cellOf(run, "repo"), "Close group");
    expect(top(run)).toEqual(expect.objectContaining({ kind: "confirm", purpose: "close_group", spaces: 2 }));
    await keys(run, "enter", 100);
    expect(kills(run).sort()).toEqual(ends);
  }, TEST_MS);

  it("creates, removes, and reports errors for worktree checkouts via the Ovis server", async () => {
    let made = "";
    const created = standIn({ create: (body) => json(200, { workspace_id: "w-feat", pane_id: made, path: "/x/repo-wt", branch: body["branch"], already_open: false })() });
    const run = await start({ git: true, server: created.server });
    made = paneId(run, "WT");
    await choose(run, cellOf(run, " repo"), "New worktree");
    await run.advance(100);
    const dialog = top(run);
    const branch = dialog?.kind === "text" ? dialog.field.graphemes.join("") : "";
    const rows = run.grid();
    const shown = rows[rows.findIndex((l) => /│ checkout\s*│/.test(l)) + 1]!.split("│").find((p) => p.startsWith(" /"))!.trimEnd();
    expect([dialog?.kind === "text" && dialog.purpose, branch, ` ${defaultCheckoutPath("repo", branch)}`.startsWith(shown), shown.length >= Math.min(` ${defaultCheckoutPath("repo", branch)}`.length, 60)])
      .toEqual(["create_worktree", expect.stringMatching(/^worktree\/[a-z]+-[a-z]+-[0-9a-f]{4}$/), true, true]);
    await keys(run, "enter", 300);
    expect([created.asked, run.loop.model().focus.workspace]).toEqual([
      [{ url: "http://127.0.0.1:9/api/worktree/create-checked", body: { workspace_id: spaceId(run, "repo"), branch, expected_core: (await run.loop.link.hello()).core.id, expected_repo: join(folders.at(-1)!, "repo", ".git") } }],
      spaceId(run, "feat"),
    ]);

    const del = standIn({});
    const dRun = await start({ git: true, server: del.server });
    await openWorktree(dRun);
    await choose(dRun, cellOf(dRun, "└─"), "Delete worktree checkout...");
    await dRun.advance(100);
    const dd = top(dRun);
    expect([dd?.kind === "confirm" && dd.purpose, dRun.grid().some((l) => l.includes("delete worktree checkout?"))]).toEqual(["remove_worktree", true]);
    await keys(dRun, "enter", 300);
    expect([del.asked, dRun.loop.model().notices.some((n) => n.code === "ovis_server_none")]).toEqual([[{
      url: "http://127.0.0.1:9/api/worktree/remove-checked",
      body: { workspace_id: spaceId(dRun, "feat"), expected_core: (await dRun.loop.link.hello()).core.id, expected_repo: join(folders.at(-1)!, "repo", ".git"), expected_checkout: join(folders.at(-1)!, "repo-wt"), expected_git_id: expect.any(String) },
    }], true]);

    const refused = standIn({ create: json(404, { error: { code: "worktree_create_failed", message: "fatal: a branch named 'x' already exists" } }) });
    const eRun = await start({ git: true, server: refused.server });
    const before = eRun.loop.model().world.workspaces.length;
    await choose(eRun, cellOf(eRun, " repo"), "New worktree");
    await eRun.advance(100);
    await keys(eRun, "enter", 300);
    expect([eRun.grid().some((l) => l.includes("worktree_create_failed: fatal: a branch named")), eRun.loop.model().world.workspaces.length]).toEqual([true, before]);
  }, TEST_MS);

  it.each(["before selection", "after drawing"] as const)("requires a taken delete question after resize %s", async (when) => {
    const { asked, server } = standIn({});
    const run = await start({ git: true, server });
    await openWorktree(run);
    if (when === "before selection") {
      await rclick(run, cellOf(run, "└─"));
      run.host.resize(100, 5); await run.advance(100);
      await run.keys("down,down,enter");
    } else {
      await choose(run, cellOf(run, "└─"), "Delete worktree checkout...");
      expect(run.grid().some((l) => l.includes("delete worktree checkout?"))).toBe(true);
      run.host.resize(100, 5);
    }
    await run.advance(100);
    expect([top(run)?.kind, run.grid().some((l) => l.includes("delete worktree checkout?"))]).toEqual(["confirm", false]);
    await keys(run, "enter", 100);
    expect(asked).toEqual([]);
    run.host.resize(120, 40); await run.advance(100);
    await keys(run, "enter", 100);
    expect(asked.map(({ url }) => url)).toEqual(["http://127.0.0.1:9/api/worktree/remove-checked"]);
  }, TEST_MS);
});
