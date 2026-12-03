import { describe, expect, it } from "bun:test";
import type { HerdrPane } from "../../shared/protocol.ts";
import type { ProgramPlatform } from "../agent-identity.ts";
import { agentOf, buildSnapshot, type HcTerminal, keyBytes, opencodeRecords, OTHER_WORKSPACE_ID, terminalPlatform } from "./snapshot.ts";

const terminal = (address: string, extra: Partial<HcTerminal> = {}): HcTerminal =>
  ({ address, cols: 120, rows: 40, cwd: "/home/u", state: "live", ...extra });
const block = (address: string, extra: Record<string, unknown> = {}) =>
  ({ type: "block", id: `p-${address}`, content: { terminal: address }, ...extra });
const row = (children: unknown[], id = "r") => ({ type: "row", id, children });
const col = (children: unknown[], id = "c") => ({ type: "column", id, children });
const tab = (id: string, root: unknown, name = "") => ({ id, name, root });
const space = (id: string, name: string, tabs: unknown[], folder?: string) =>
  ({ id, name, ...(folder === undefined ? {} : { folder }), tabs });
const oneSpace = (tabs: unknown[], name = "api", id = "s1", folder?: string) => ({ spaces: [space(id, name, tabs, folder)] });
const oneTab = (root: unknown, tabName = "", spaceName = "api", folder?: string) =>
  oneSpace([tab("s1t1", root, tabName)], spaceName, "s1", folder);

describe("buildSnapshot", () => {
  it("carries a person's hold on an ACP child, and none on a child that is not held", () => {
    const acp = { agent: "opencode", status: "idle" as const, plan: null };
    const { panes } = buildSnapshot([terminal("t1", { acp: { ...acp, hold: { child_id: "aaaaaaaaaaaa", generation: 3 } } }), terminal("t2", { acp })], null, "0.1.14");
    expect(panes.find((p) => p.pane_id === "t1")).toMatchObject({ acp_child: true, acp_hold: { child_id: "aaaaaaaaaaaa", generation: 3 } });
    expect(panes.find((p) => p.pane_id === "t2")).not.toHaveProperty("acp_hold");
  });

  it("reads the app's spaces as workspaces, its tabs as tabs and each terminal block as a pane, in the app's order", () => {
    const layout = { spaces: [
      space("s1", "api", [tab("s1t1", row([block("t3"), col([block("t1"), block("t2")])])), tab("s1t2", row([block("t4")], "r2"), "logs")]),
      space("s2", "", [tab("s2t1", block("t5"))], "/work/web"),
    ] };
    const s = buildSnapshot(["t1", "t2", "t3", "t4", "t5"].map((a) => terminal(a)), layout, "0.1.14");
    expect(s.workspaces.map((w) => [w.workspace_id, w.label, w.tab_count, w.pane_count, w.active_tab_id])).toEqual([["s1", "api", 2, 4, "s1t1"], ["s2", "web", 1, 1, "s2t1"]]);
    expect(s.tabs.map((t) => [t.tab_id, t.label, t.number])).toEqual([["s1t1", "1", 1], ["s1t2", "logs", 2], ["s2t1", "1", 1]]);
    expect(s.panes.map((p) => [p.pane_id, p.terminal_id, p.tab_id])).toEqual([["t3", "t3", "s1t1"], ["t1", "t1", "s1t1"], ["t2", "t2", "s1t1"], ["t4", "t4", "s1t2"], ["t5", "t5", "s2t1"]]);
  });

  it("shows an agent at rest as done while a turn ended past herdr.seen, and idle once looked at", () => {
    const resting = (address: string, state: string, turn: number, labels?: Record<string, string>) =>
      terminal(address, { status: { app: "claude-code", state }, turn, ...(labels ? { labels } : {}) });
    const s = buildSnapshot([
      resting("t1", "idle", 3, { "herdr.seen": "2" }), resting("t2", "idle", 3, { "herdr.seen": "3" }),
      resting("t3", "done", 3, { "herdr.seen": "3" }), resting("t4", "working", 3, { "herdr.seen": "1" }),
      resting("t5", "blocked", 3, { "herdr.seen": "3" }), resting("t6", "idle", 3),
      resting("t7", "done", 3, { "herdr.seen": "x" }), terminal("t8", { turn: 0, labels: { "herdr.seen": "0" } }),
    ], { spaces: [] }, "0.1.17");
    expect(s.panes.map((p) => [p.pane_id, p.agent_status])).toEqual([["t1", "done"], ["t2", "idle"], ["t3", "idle"], ["t4", "working"], ["t5", "blocked"], ["t6", "idle"], ["t7", "done"], ["t8", "unknown"]]);
    const since = buildSnapshot([resting("t6", "idle", 3), resting("t9", "idle", 2)], { spaces: [] }, "0.1.17", () => 2);
    expect(since.panes.map((p) => [p.pane_id, p.agent_status])).toEqual([["t6", "done"], ["t9", "idle"]]);
  });

  it("names an unnamed space as the app labels its terminals, and numbers an unnamed tab by its place, not the app's", () => {
    const s = buildSnapshot([terminal("t1", { labels: { where: "tmp / 3" } })], oneTab(block("t1"), "", ""), "0.1.14");
    expect([s.workspaces[0]!.label, s.tabs[0]!.label]).toEqual(["tmp", "1"]);
  });

  it("takes a tab the app named after its agent's program for an unnamed one, as the app does, and keeps a name someone gave", () => {
    const agent = (address: string, app: string) => terminal(address, { status: { app, state: "idle" }, labels: { where: "api / Claude Code" } });
    const names = ["Claude Code", "", "copilot", "Oh-My-Pi", "Codex", "fix login", "Claude Code"];
    const layout = oneSpace(names.map((n, i) => tab(`s1t${i + 1}`, block(`t${i + 1}`), n)));
    const s = buildSnapshot([agent("t1", "claude-code"), agent("t2", "claude-code"), agent("t3", "copilot"), agent("t4", "omp"), agent("t5", "claude-code"), agent("t6", "claude-code"), terminal("t7")], layout, "0.1.14");
    expect(s.tabs.map((t) => t.label)).toEqual(["1", "2", "3", "4", "Codex", "fix login", "Claude Code"]);
  });

  it("keeps an app tab named after its agent unnamed when a terminal the app has not placed joins it", () => {
    const s = buildSnapshot([
      terminal("t1", { status: { app: "claude-code", state: "idle" } }),
      terminal("t2", { status: { app: "claude-code", state: "idle" }, labels: { "herdr.space": "s1", "herdr.tab": "s1t1", where: "api / Claude Code" } }),
    ], oneTab(block("t1"), "Claude Code"), "0.1.14");
    expect(s.tabs.map((t) => [t.tab_id, t.label, t.pane_count])).toEqual([["s1t1", "1", 2]]);
  });

  it("keeps a tab named after its agent unnamed when only terminals the app has not placed fill it, in an app tab with none left or a tab of their own", () => {
    const layout = oneSpace([tab("s1t1", block("t1"), "Claude Code"), tab("s1t2", block("t2"), "fix login")]);
    const claude = (a: string, labels: Record<string, string>) => terminal(a, { status: { app: "claude-code", state: "idle" }, labels });
    const s = buildSnapshot([
      claude("t3", { "herdr.space": "s1", "herdr.tab": "s1t1" }),
      claude("t4", { "herdr.space": "s1", "herdr.tab": "s1t2" }),
      claude("t5", { "herdr.space": "s1", "herdr.tab": "ovis-tb", where: "api / Claude Code" }),
    ], layout, "0.1.14");
    expect(s.tabs.map((t) => [t.tab_id, t.label])).toEqual([["s1t1", "1"], ["s1t2", "fix login"], ["ovis-tb", "3"]]);
  });

  it("keeps an agent's name given through Ovis as a tab's name, with or without the app", () => {
    const claude = (a: string, tabId: string, name: string) => terminal(a, { status: { app: "claude-code", state: "idle" }, labels: { "herdr.space": "s1", "herdr.tab": tabId, "ovis.tab": name } });
    const given = [claude("t1", "ovis-ta", "Claude Code"), claude("t2", "ovis-tb", "claude")];
    expect(buildSnapshot(given, null, "0.1.17").tabs.map((t) => t.label)).toEqual(["Claude Code", "claude"]);
    expect(buildSnapshot([terminal("t3"), ...given], oneTab(block("t3")), "0.1.14").tabs.map((t) => t.label)).toEqual(["1", "Claude Code", "claude"]);
  });

  it("reads a tab of several agents as named after its program by its first agent's only, as the app does", () => {
    const agent = (a: string, app: string) => terminal(a, { status: { app, state: "idle" } });
    const both = (a: string, b: string) => row([block(a), block(b)], `r-${a}`);
    const layout = oneSpace([tab("s1t1", both("t1", "t2"), "Claude Code"), tab("s1t2", both("t3", "t4"), "Codex"), tab("s1t3", both("t5", "t6"), "Claude Code")]);
    const s = buildSnapshot([agent("t1", "codex"), agent("t2", "claude-code"), agent("t3", "codex"), agent("t4", "claude-code"), terminal("t5"), agent("t6", "claude-code")], layout, "0.1.14");
    expect(s.tabs.map((t) => t.label)).toEqual(["Claude Code", "2", "3"]);
  });

  it("knows a tab's agent by its process as well as by its report", () => {
    const s = buildSnapshot([terminal("t1", { foreground: { pid: 7, name: "codex", argv: ["codex"] } })], oneTab(block("t1"), "Codex"), "0.1.14");
    expect([s.panes[0]!.agent, s.tabs[0]!.label]).toEqual(["codex", "1"]);
  });

  const named = (cwd: string, folder?: string) =>
    buildSnapshot([terminal("t1", { cwd })], oneTab(block("t1"), "", "", folder), "0.1.17").workspaces[0]!.label;

  it("names a space with nothing else to go by after the last folder of a Windows path", () => {
    for (const [cwd, folder, expected] of [
      ["C:\\repos\\ovis-app", undefined, "ovis-app"], ["C:\\repos\\ovis-app\\", undefined, "ovis-app"],
      ["C:/repos\\ovis-app", undefined, "ovis-app"], ["c:\\work\\web", undefined, "web"],
      ["\\\\server\\share\\site", undefined, "site"], ["/home/u", "D:\\work\\web\\", "web"],
    ] as const) expect(named(cwd, folder)).toBe(expected);
    const unplaced = buildSnapshot([terminal("t2", { cwd: "C:\\Users\\u\\api", labels: { "herdr.space": "ovis-s1" } })], null, "0.1.17");
    expect(unplaced.workspaces.map((w) => [w.workspace_id, w.label])).toEqual([["ovis-s1", "api"]]);
    const adopted = (folder?: string) => buildSnapshot([terminal("t5", { cwd: "C:\\Users\\u\\api", labels: { "herdr.space": "s1" } })], oneTab(block("t1"), "", "", folder), "0.1.17").workspaces[0]!.label;
    expect([adopted("D:\\work\\web"), adopted()]).toEqual(["web", "api"]);
  });

  it("keeps a POSIX folder's name whole, backslash and all, and a forward-slash Windows path's as before", () => {
    for (const [cwd, expected] of [
      ["/home/u/back\\slash", "back\\slash"], ["/home/u/back\\slash/", "back\\slash"], ["/mnt/c:\\work", "c:\\work"],
      ["/mnt/c:/", "c:"], ["/home//u/", "u"], ["/", "/"], ["d:/work/web", "web"], ["\\foo\\bar", "\\foo\\bar"], ["C:foo\\bar", "C:foo\\bar"],
    ] as const) expect(named(cwd)).toBe(expected);
  });

  it("leaves a drive root as written, so it still reads as a place", () => {
    for (const [cwd, expected] of [["C:\\", "C:\\"], ["C:/", "C:/"], ["\\\\?\\C:\\", "\\\\?\\C:\\"], ["\\\\?\\C:\\repos\\ovis-app", "ovis-app"]] as const) {
      expect(named(cwd)).toBe(expected);
    }
  });

  it("leaves out finished terminals and tabs left with none, and gives a terminal no tab holds a tab of its own", () => {
    const layout = { spaces: [space("s1", "a", [tab("s1t1", row([block("t1"), block("t2")]))]), space("s2", "b", [tab("s2t1", block("t9"))])] };
    const s = buildSnapshot([terminal("t1"), terminal("t2", { state: "finished" }), terminal("t7", { name: "worker" }), terminal("t8")], layout, "0.1.14");
    expect(s.workspaces.map((w) => w.workspace_id)).toEqual(["s1", OTHER_WORKSPACE_ID]);
    expect(s.panes.map((p) => [p.pane_id, p.workspace_id])).toEqual([["t1", "s1"], ["t7", OTHER_WORKSPACE_ID], ["t8", OTHER_WORKSPACE_ID]]);
    expect(s.tabs.filter((t) => t.workspace_id === OTHER_WORKSPACE_ID).map((t) => t.label)).toEqual(["worker", "t8"]);
  });

  it("reads a document it cannot make sense of as no layout at all", () => {
    for (const layout of [null, "spaces", { spaces: "x" }, { spaces: [{ id: 1 }, { id: "s", tabs: [{ id: "t", root: { children: 5 } }] }] }]) {
      expect(buildSnapshot([terminal("t1")], layout, "0.1.14").panes.map((p) => [p.pane_id, p.workspace_id])).toEqual([["t1", OTHER_WORKSPACE_ID]]);
    }
  });

  it("takes each pane's agent and status from what its program reported, and rolls the most pressing up", () => {
    const layout = oneTab(row(["t1", "t2", "t3", "t4", "t5", "t6"].map((a) => block(a))), "", "a");
    const s = buildSnapshot([
      terminal("t1", { status: { app: "claude", state: "working" } }), terminal("t2", { status: { app: "codex", state: "blocked" } }),
      terminal("t3", { status: { app: "omp", state: "error" } }), terminal("t4"),
      terminal("t5", { status: { app: "claude-code", state: "idle" } }), terminal("t6", { status: { app: "antigravity", state: "idle" } }),
    ], layout, "0.1.14");
    expect(s.panes.map((p) => [p.agent, p.agent_status])).toEqual([["claude", "working"], ["codex", "blocked"], ["omp", "unknown"], [null, "unknown"], ["claude", "idle"], ["agy", "idle"]]);
    expect([s.tabs[0]!.agent_status, s.workspaces[0]!.agent_status]).toEqual(["blocked", "blocked"]);
    expect(s.agents.map((a) => [a.pane_id, a.agent])).toEqual([["t1", "claude"], ["t2", "codex"], ["t3", "omp"], ["t5", "claude"], ["t6", "agy"]]);
  });

  it("names an agent that reports nothing from the process in front, and Grok Build as herdr's grok", () => {
    const s = buildSnapshot([
      terminal("t1", { argv: ["bash"], status: null, foreground: { pid: 11, name: "node", argv: ["node", "/home/u/npm/node_modules/.bin/letta", "--backend", "local"] } }),
      terminal("t2", { argv: ["bash"], foreground: { pid: 21, name: "devin", argv: ["devin"] } }),
      terminal("t3", { argv: ["bash"], status: { app: "grok-build", state: "blocked", kind: "auth" }, foreground: { pid: 31, name: "grok", argv: ["grok"] } }),
      terminal("t4", { argv: ["bash"], foreground: { pid: 41, name: "bash", argv: ["bash"] } }),
    ], { spaces: [] }, "0.1.17");
    expect(s.panes.map((p) => [p.pane_id, p.agent, p.agent_status])).toEqual([["t1", "letta", "unknown"], ["t2", "devin", "unknown"], ["t3", "grok", "blocked"], ["t4", null, "unknown"]]);
    expect(s.agents.map((a) => [a.pane_id, a.agent])).toEqual([["t1", "letta"], ["t2", "devin"], ["t3", "grok"]]);
  });

  it("takes a terminal's platform as this PC's on its own core, and by its folder's shape on another machine", () => {
    for (const here of ["linux", "macos", "windows", null] as const) expect(terminalPlatform("C:\\Users\\u", here)).toBe(here);
    const shapes: Record<string, ProgramPlatform> = { "C:\\Users\\u": "windows", "c:/work": "windows", "\\\\server\\share\\x": "windows", "\\\\?\\C:\\work": "windows", "//server/share": null, "/mnt/c/Users/u": "posix", "/home/u": "posix", "": null, "work": null, "~": null };
    expect(Object.keys(shapes).map((cwd) => terminalPlatform(cwd, "elsewhere"))).toEqual(Object.values(shapes));
    expect(terminalPlatform(undefined, "elsewhere")).toBeNull();
  });

  it("names another machine's process in front by that machine's platform, and nothing a platform decides when its folder tells none", () => {
    const front = (argv: string[], cwd?: string) => ({ status: null, foreground: { pid: 11, name: argv[0]!, argv, ...(cwd === undefined ? {} : { cwd }) } });
    const cases: [Parameters<typeof agentOf>[0], Parameters<typeof agentOf>[1], string | null][] = [
      [{ cwd: "C:\\Users\\u", ...front(["C:\\Users\\u\\letta.cmd"]) }, "elsewhere", "letta"],
      [{ cwd: "/home/u", ...front(["/home/u/.local/bin/cmd"]) }, "elsewhere", "cmd"],
      [{ cwd: "C:\\Users\\u", ...front(["C:\\Windows\\System32\\cmd.exe"]) }, "elsewhere", null],
      [{ cwd: "", ...front(["letta.cmd"], "C:\\Users\\u") }, "elsewhere", "letta"],
      [{ cwd: "", ...front(["cmd"]) }, "elsewhere", null],
      [{ cwd: "", ...front(["letta.cmd"]) }, "elsewhere", null],
      [front(["claude"]), "elsewhere", "claude"],
      [{ cwd: "C:\\Users\\u", ...front(["cmd"]) }, "linux", "cmd"],
    ];
    for (const [term, plat, expected] of cases) expect(agentOf(term, plat)).toBe(expected);
  });

  it("names a terminal started directly as an agent while the process it started is still in front, and none a shell started", () => {
    const started = (argv: string[], cwd: string, front: string | null = null) => ({ status: null, pid: 7, foreground: { pid: 7, name: front ?? "", argv: front ? [front] : [] }, argv, cwd });
    const cases: [Parameters<typeof agentOf>[0], Parameters<typeof agentOf>[1], string | null][] = [
      [started(["C:\\Users\\u\\letta.cmd"], "C:\\Users\\u"), "windows", "letta"],
      [started(["C:\\Users\\u\\letta.cmd"], "C:\\Users\\u"), "elsewhere", "letta"],
      [started(["node", "/home/u/.bin/letta"], "/home/u"), "linux", "letta"],
      [started(["claude"], "/home/u", "bash"), "linux", null],
      [started(["C:\\Users\\u\\letta.cmd"], "C:\\Users\\u", "cmd.exe"), "windows", null],
      [started(["cmd.exe", "/c", "letta.cmd"], "C:\\Users\\u", "cmd.exe"), "windows", null],
      [started(["pwsh", "-c", "letta"], "C:\\Users\\u", "cmd.exe"), "windows", null],
      [started(["bash", "-lc", "letta"], "/home/u"), "linux", null],
      [{ status: null, pid: 7, argv: ["claude"], cwd: "/home/u", foreground: { pid: 9, name: "codex", argv: ["codex"] } }, "linux", "codex"],
      [{ status: null, pid: 7, argv: ["claude"], cwd: "/home/u", foreground: { pid: 9, name: "bash", argv: ["bash"] } }, "linux", null],
      [{ status: null, pid: 7, argv: ["letta"], cwd: "/home/u", foreground: null }, "linux", null],
      [{ status: null, argv: ["letta"], cwd: "/home/u", foreground: { pid: 9, name: "bash", argv: ["bash"] } }, "linux", null],
    ];
    for (const [term, plat, expected] of cases) expect(agentOf(term, plat)).toBe(expected);
  });

  it("cuts the tab top down by the app's tree and weights, whatever size the terminals are, with a divider per split", () => {
    const layout = oneTab(row([block("t1", { size: { weight: 3 } }), col([block("t2"), block("t3")])]), "", "a");
    const tabLayout = buildSnapshot([terminal("t1", { cols: 80, rows: 49 }), terminal("t2", { cols: 60, rows: 1 }), terminal("t3", { cols: 60, rows: 24 })], layout, "0.1.14").layouts[0]!;
    expect(tabLayout.panes.map((p) => [p.pane_id, p.rect])).toEqual([
      ["t1", { x: 0, y: 0, width: 750, height: 1000 }],
      ["t2", { x: 750, y: 0, width: 250, height: 500 }],
      ["t3", { x: 750, y: 500, width: 250, height: 500 }],
    ]);
    expect(tabLayout.area).toEqual({ x: 0, y: 0, width: 1000, height: 1000 });
    expect(tabLayout.splits.map((sp) => [sp.id, sp.direction, sp.ratio])).toEqual([["split_0_root", "right", 0.75], ["split_1_1", "down", 0.5]]);
  });

  it("gives a pane the app sizes in pixels its pixels of the tab, and the weighted ones what is left", () => {
    const sized = (a: string, size: unknown) => block(a, { size });
    const sizes = (children: unknown[], type = "column", count = children.length) => buildSnapshot(
      Array.from({ length: count }, (_, i) => terminal(`t${i + 1}`)),
      oneTab({ type, id: "r", children }, "", "a"), "0.1.17",
    ).layouts[0]!.panes.map((p) => type === "column" ? p.rect.height : p.rect.width);
    expect(sizes([block("t1"), sized("t2", { px: 200 })])).toEqual([800, 200]);
    expect(sizes([sized("t1", { weight: 0.5 }), sized("t2", { px: 200 })])).toEqual([800, 200]);
    expect(sizes([sized("t1", { weight: 1 }), sized("t2", { px: 300 }), sized("t3", { weight: 3 })], "row")).toEqual([175, 300, 525]);
    expect(sizes([sized("t1", { px: 100 }), sized("t2", { px: 300 })])).toEqual([250, 750]);
    expect(sizes([block("t1"), row([col([block("t2"), sized("t3", { px: 200 })]), block("t4")], "n")], "column", 4)).toEqual([500, 300, 200, 500]);
    expect(sizes([block("t9"), col([block("t1"), sized("t2", { px: 200 })])])).toEqual([800, 200]);
    expect(sizes([sized("t1", { px: 1200 }), col([sized("t2", { px: 100 }), block("t3")])], "column", 3)).toEqual([900, 90, 10]);
    expect(sizes([sized("t1", { px: 1200 }), block("t2"), block("t3")], "row")).toEqual([900, 50, 50]);
  });

  it("shows every child of a stack and a hidden node in the app's tab, once, as Ovis can neither switch nor show them", () => {
    const layout = oneTab(row([{ type: "stack", id: "st", active: "p-t2", children: [block("t1"), block("t2")] }, block("t3", { hidden: true }), block("t4")]), "", "a");
    for (const labels of [undefined, { "herdr.space": "s1", "herdr.tab": "s1t1" }]) {
      const s = buildSnapshot(["t1", "t2", "t3", "t4"].map((a) => terminal(a, labels ? { labels } : {})), layout, "0.1.17");
      expect(s.layouts.map((t) => t.panes.map((p) => [p.pane_id, p.rect.x, p.rect.width]))).toEqual([[["t1", 0, 167], ["t2", 167, 166], ["t3", 333, 334], ["t4", 667, 333]]]);
      expect(s.tabs.map((t) => t.tab_id)).toEqual(["s1t1"]);
    }
  });

  it("places a terminal the document names twice once, and skips a space or tab whose id was seen or is empty", () => {
    const layout = { spaces: [
      space("s1", "a", [tab("s1t1", row([block("t1"), block("t1")])), tab("s1t1", block("t2"))]),
      space("s1", "b", [tab("x", block("t3"))]),
      space(OTHER_WORKSPACE_ID, "c", [tab("y", block("t3"))]),
      space("", "d", [tab("z", block("t3"))]),
    ] };
    const s = buildSnapshot(["t1", "t2", "t3"].map((a) => terminal(a)), layout, "0.1.14");
    expect(s.panes.map((p) => [p.pane_id, p.workspace_id])).toEqual([["t1", "s1"], ["t2", OTHER_WORKSPACE_ID], ["t3", OTHER_WORKSPACE_ID]]);
    expect(new Set(s.workspaces.map((w) => w.workspace_id)).size).toBe(s.workspaces.length);
  });
});

describe("buildSnapshot, terminals the app has not placed", () => {
  it("groups a labeled terminal by its space and tab, as the app will adopt it, and leaves an unlabeled one under Other terminals", () => {
    const s = buildSnapshot([
      terminal("t1"),
      terminal("t2", { labels: { "herdr.space": "s1", "herdr.tab": "ovis-tb", "ovis.tab": "logs" } }),
      terminal("t3", { cwd: "/work/web", labels: { "herdr.space": "ovis-s9", "herdr.tab": "ovis-tc", "ovis.workspace": "web stuff" } }),
      terminal("t4", { labels: { "herdr.space": "ovis-s9", "herdr.tab": "ovis-tc" } }),
      terminal("t5", { cwd: "/srv/db", labels: { "herdr.space": "ovis-s7" } }),
      terminal("t6"),
    ], oneTab(block("t1")), "0.1.14");
    expect(s.workspaces.map((w) => [w.workspace_id, w.label])).toEqual([["s1", "api"], ["ovis-s9", "web stuff"], ["ovis-s7", "db"], [OTHER_WORKSPACE_ID, "Other terminals"]]);
    expect(s.tabs.map((t) => [t.tab_id, t.workspace_id, t.label])).toEqual([["s1t1", "s1", "1"], ["ovis-tb", "s1", "logs"], ["ovis-tc", "ovis-s9", "1"], ["ovis-s7:t5", "ovis-s7", "1"], [`${OTHER_WORKSPACE_ID}:t6`, OTHER_WORKSPACE_ID, "t6"]]);
    expect(s.panes.filter((p) => p.tab_id === "ovis-tc").map((p) => p.pane_id)).toEqual(["t3", "t4"]);
  });

  it("numbers an unnamed tab by its place among the tabs shown, past an app tab whose terminals are gone", () => {
    const layout = oneSpace([tab("s1t1", block("t1")), tab("s1t2", block("t2")), tab("s1t3", block("t3"))]);
    const s = buildSnapshot([terminal("t1", { labels: { where: "api / 1" } }), terminal("t3", { labels: { where: "api / 3" } }), terminal("t4", { labels: { "herdr.space": "s1", "herdr.tab": "ovis-tb" } })], layout, "0.1.14");
    expect(s.tabs.map((t) => [t.tab_id, t.label, t.number])).toEqual([["s1t1", "1", 1], ["s1t3", "2", 2], ["ovis-tb", "3", 3]]);
  });

  it("numbers a tab the app has not placed by its place among the tabs shown, not by the app's number in its `where` label", () => {
    const layout = oneSpace([tab("s1t1", block("t1")), tab("s1t2", block("t2"))]);
    const s = buildSnapshot([
      terminal("t2"),
      terminal("t3", { labels: { "herdr.space": "s1", "herdr.tab": "s1t2", where: "api / 2" } }),
      terminal("t4", { labels: { "herdr.space": "s1", "herdr.tab": "s1t3", where: "api / 3" } }),
    ], layout, "0.1.14");
    expect(s.tabs.map((t) => [t.tab_id, t.label, t.number])).toEqual([["s1t2", "1", 1], ["s1t3", "2", 2]]);
  });

  it("never makes one tab of two: a labeled id the app uses elsewhere gets an id of its own", () => {
    const layout = { spaces: [space("s1", "a", [tab("T", block("t1"))]), space("s2", "b", [tab("s2t1", block("t2"))])] };
    const s = buildSnapshot([terminal("t1"), terminal("t2"), terminal("t3", { labels: { "herdr.space": "s2", "herdr.tab": "T" } }), terminal("t4", { labels: { "herdr.space": "s2t1" } })], layout, "0.1.14");
    expect(s.panes.find((p) => p.pane_id === "t3")).toMatchObject({ workspace_id: "s2", tab_id: "s2:t3" });
    expect(s.panes.filter((p) => p.tab_id === "T").map((p) => p.pane_id)).toEqual(["t1"]);
    expect(s.panes.find((p) => p.pane_id === "t4")!.workspace_id).toBe(OTHER_WORKSPACE_ID);
  });

  it("puts a labeled terminal in the app's space and tab even when nothing else there is live, so adoption keeps its ids", () => {
    const layout = oneSpace([tab("T", block("t1"), "main")], "work", "S");
    const s = buildSnapshot([terminal("t5", { labels: { "herdr.space": "S", "herdr.tab": "T" } })], layout, "0.1.14");
    const pane = s.panes.find((p) => p.pane_id === "t5")!;
    expect([pane.workspace_id, pane.tab_id, s.workspaces.find((w) => w.workspace_id === "S")!.label, s.tabs.find((t) => t.tab_id === "T")!.label]).toEqual(["S", "T", "work", "main"]);
  });

  it("never reuses an id the app's document holds for a terminal's own tab", () => {
    const layout = { spaces: [space("S", "", []), space("O", "other", [tab("S:t5", block("t1"))])] };
    const s = buildSnapshot([terminal("t1"), terminal("t5", { labels: { "herdr.space": "S" } })], layout, "0.1.14");
    const tabIds = s.tabs.map((t) => t.tab_id);
    expect(new Set(tabIds).size).toBe(tabIds.length);
    expect(s.panes.find((p) => p.pane_id === "t5")!.workspace_id).toBe("S");
  });

  it("names an unnamed space and tab of the app's after the terminal it gets, as after adoption", () => {
    const layout = oneSpace([tab("T", block("t1"))], "", "S", "/srv/site");
    const s = buildSnapshot([terminal("t5", { labels: { "herdr.space": "S", "herdr.tab": "T", "ovis.workspace": "Web", "ovis.tab": "Logs" } })], layout, "0.1.14");
    expect([s.workspaces[0]!.label, s.tabs[0]!.label]).toEqual(["Web", "Logs"]);
  });

  it("names an unnamed space and tab of the app's from the app's own `where` label first", () => {
    const layout = oneSpace([tab("T", block("t1"))], "", "S");
    const s = buildSnapshot([terminal("t5", { labels: { "herdr.space": "S", "herdr.tab": "T", where: "Work / Logs", "ovis.workspace": "Web", "ovis.tab": "Tail" } })], layout, "0.1.14");
    expect([s.workspaces[0]!.label, s.tabs[0]!.label]).toEqual(["Work", "Logs"]);
  });

  it("shows no space or tab of the app's with nothing live in it", () => {
    const s = buildSnapshot([], oneSpace([tab("T", block("t1"), "main")], "work", "S"), "0.1.14");
    expect([s.workspaces, s.tabs]).toEqual([[], []]);
  });

  it("never gives a workspace and a tab the same id, even when only labels made them", () => {
    const s = buildSnapshot([
      terminal("t1", { labels: { "herdr.space": "S", "herdr.tab": "T" } }),
      terminal("t2", { labels: { "herdr.space": "X", "herdr.tab": "S" } }),
      terminal("t3", { labels: { "herdr.space": "T" } }),
      terminal("t4", { labels: { "herdr.space": "Y", "herdr.tab": "T" } }),
    ], null, "0.1.14");
    const [wsIds, tabIds] = [s.workspaces.map((w) => w.workspace_id), s.tabs.map((t) => t.tab_id)];
    expect(wsIds.filter((id) => tabIds.includes(id))).toEqual([]);
    expect([s.panes.find((p) => p.pane_id === "t2")!.tab_id, s.panes.find((p) => p.pane_id === "t4")!.tab_id]).toEqual(["X:t2", "Y:t4"]);
    expect(new Set(tabIds).size).toBe(tabIds.length);
  });

  it("keeps split panes' rects while viewers size each terminal to its pane, so none shrinks (#2812)", () => {
    const labels = { "herdr.space": "ovis-s", "herdr.tab": "ovis-t" };
    const doc = { schema: 1, workspaces: [{ id: "ovis-s", tabs: [{ id: "ovis-t", zoomed: null, root: { split: "right", ratio: 0.5, first: { split: "down", ratio: 0.5, first: { leaf: "t5" }, second: { leaf: "t7" } }, second: { leaf: "t6" } } }] }] };
    let grids: HcTerminal[] = ["t5", "t7", "t6"].map((a) => terminal(a, { cols: 200, rows: 120, labels }));
    const seen: unknown[] = [];
    for (let round = 0; round < 3; round++) {
      const t = buildSnapshot(grids, null, "0.1.17", undefined, doc).layouts[0]!;
      seen.push(t.panes.map((p) => [p.pane_id, p.rect]));
      grids = grids.map((h) => {
        const rect = t.panes.find((p) => p.pane_id === h.address)!.rect;
        return { ...h, cols: Math.floor(rect.width / t.area.width * 160), rows: Math.floor(rect.height / t.area.height * 50) };
      });
    }
    expect(seen[0]).toEqual([["t5", { x: 0, y: 0, width: 500, height: 500 }], ["t7", { x: 0, y: 500, width: 500, height: 500 }], ["t6", { x: 500, y: 0, width: 500, height: 1000 }]]);
    expect([seen[1], seen[2]]).toEqual([seen[0], seen[0]]);
    expect(buildSnapshot(grids, null, "0.1.17", undefined, doc).panes.map((p) => [p.pane_id, (p as HerdrPane).grid])).toEqual([["t5", { cols: 80, rows: 25 }], ["t7", { cols: 80, rows: 25 }], ["t6", { cols: 80, rows: 50 }]]);
  });

  it("puts a second unplaced terminal of a tab beside the first, not over it", () => {
    const s = buildSnapshot([
      terminal("t1", { cols: 80, labels: { "herdr.space": "ovis-s", "herdr.tab": "ovis-t" } }),
      terminal("t2", { cols: 60, labels: { "herdr.space": "ovis-s", "herdr.tab": "ovis-t" } }),
    ], null, "0.1.14");
    expect(s.layouts[0]!.panes.map((p) => [p.pane_id, p.rect.x])).toEqual([["t1", 0], ["t2", 500]]);
  });

  it("keeps the name a person gave once the app adopts the terminal into an unnamed space and tab", () => {
    const layout = oneSpace([tab("ovis-t", block("t1"))], "", "ovis-s");
    const s = buildSnapshot([terminal("t1", { labels: { "herdr.space": "ovis-s", "herdr.tab": "ovis-t", "ovis.workspace": "web", "ovis.tab": "logs" } }), terminal("t2", { labels: { "ovis.tab": "scratch" } })], layout, "0.1.14");
    expect([s.workspaces[0]!.label, s.tabs.map((t) => t.label)]).toEqual(["web", ["logs", "scratch"]]);
  });
});

describe("buildSnapshot, what herdr-core reports beyond placement", () => {
  it("puts a terminal another one started right after its parent's tab, a helper's helper after it, and keeps the rest with the other terminals", () => {
    const layout = oneSpace([tab("s1t1", block("t1"), "main"), tab("s1t2", block("t2"), "logs")], "web");
    const s = buildSnapshot([
      terminal("t1"), terminal("t2"), terminal("t3", { parent: "t1", name: "tests" }),
      terminal("t4", { parent: "t1" }), terminal("t5", { parent: "t3" }),
      terminal("t6", { parent: "t9" }), terminal("t7", { parent: null }),
    ], layout, "0.1.17");
    expect(s.tabs.map((t) => [t.tab_id, t.workspace_id, t.label])).toEqual([
      ["s1t1", "s1", "main"], ["s1:t3", "s1", "tests"], ["s1:t5", "s1", "t5"], ["s1:t4", "s1", "t4"], ["s1t2", "s1", "logs"],
      [`${OTHER_WORKSPACE_ID}:t6`, OTHER_WORKSPACE_ID, "t6"], [`${OTHER_WORKSPACE_ID}:t7`, OTHER_WORKSPACE_ID, "t7"],
    ]);
    expect(s.panes.map((p) => [p.pane_id, (p as HerdrPane).parent_pane_id])).toEqual([
      ["t1", undefined], ["t3", "t1"], ["t5", "t3"], ["t4", "t1"], ["t2", undefined], ["t6", undefined], ["t7", undefined],
    ]);
  });

  it("keeps a helper of a terminal under Other terminals right after it there", () => {
    const s = buildSnapshot([terminal("t1"), terminal("t2"), terminal("t3", { parent: "t1" })], null, "0.1.17");
    expect(s.tabs.map((t) => t.tab_id)).toEqual([`${OTHER_WORKSPACE_ID}:t1`, `${OTHER_WORKSPACE_ID}:t3`, `${OTHER_WORKSPACE_ID}:t2`]);
    expect((s.panes.find((p) => p.pane_id === "t3") as HerdrPane).parent_pane_id).toBe("t1");
  });

  it("marks the panes in a tab of their own terminal, in Other terminals or a helper's, which take no split (#2806)", () => {
    const kept = { "herdr.space": "s1", "herdr.tab": "tb1" };
    const s = buildSnapshot([terminal("t1", { labels: kept }), terminal("t2", { labels: kept }), terminal("t3", { parent: "t1" }), terminal("t4")], null, "0.1.17");
    expect(s.panes.map((p) => [p.pane_id, p.tab_id, (p as HerdrPane).own_tab])).toEqual([
      ["t1", "tb1", undefined], ["t2", "tb1", undefined], ["t3", "s1:t3", true], ["t4", `${OTHER_WORKSPACE_ID}:t4`, true],
    ]);
  });

  it("leaves a terminal the app placed where the app put it, and names its parent", () => {
    const layout = oneSpace([tab("s1t1", block("t1")), tab("s1t2", block("t2"))], "web");
    const s = buildSnapshot([terminal("t1"), terminal("t2", { parent: "t1" })], layout, "0.1.17");
    expect(s.panes.map((p) => [p.pane_id, p.tab_id, (p as HerdrPane).parent_pane_id])).toEqual([["t1", "s1t1", undefined], ["t2", "s1t2", "t1"]]);
  });

  it("shows no terminal of another hc machine, labeled, placed or neither, as this PC's (#2768)", () => {
    const layout = oneTab(row([block("t1"), block("vps/t2")]), "", "here");
    const s = buildSnapshot([
      terminal("t1"), terminal("vps/t2"),
      terminal("vps/t14", { labels: { "herdr.space": "spcRemote", "herdr.tab": "tbRemote", where: "ubuntu / 1" } }),
      terminal("vps/t15"), terminal("t3", { parent: "vps/t14" }),
    ], layout, "0.1.17");
    expect(s.workspaces.map((w) => [w.workspace_id, w.label])).toEqual([["s1", "here"], [OTHER_WORKSPACE_ID, "Other terminals"]]);
    expect(s.panes.map((p) => [p.pane_id, p.tab_id, (p as HerdrPane).parent_pane_id])).toEqual([["t1", "s1t1", undefined], ["t3", `${OTHER_WORKSPACE_ID}:t3`, undefined]]);
  });

  it("carries a blocked agent's kind, its message as written and its progress, and only what it reported", () => {
    const s = buildSnapshot([
      terminal("t1", { status: { app: "codex", state: "blocked", kind: "permission", msg: "Allow bash?", progress: 40 } }),
      terminal("t2", { status: { app: "claude", state: "working", kind: "question", msg: "  ", progress: 150 } }),
      terminal("t3", { status: { app: "claude", state: "working", progress: 0 } }),
      terminal("t4", { status: { app: "claude", state: "idle", progress: 90, msg: "Done reading" } }),
      terminal("t5"),
    ], null, "0.1.17");
    expect(s.panes.map((p) => { const hp = p as HerdrPane; return [hp.pane_id, hp.agent_kind, hp.agent_message, hp.agent_progress]; })).toEqual([
      ["t1", "permission", "Allow bash?", 40], ["t2", undefined, undefined, undefined],
      ["t3", undefined, undefined, 0], ["t4", undefined, undefined, undefined], ["t5", undefined, undefined, undefined],
    ]);
  });
});

describe("OpenCode sessions", () => {
  it("reads OpenCode's own pending records only, by their ids", () => {
    expect(opencodeRecords({ ses_a: { app: "opencode", state: "working" }, deploy: { app: "make", state: "working" }, ses_b: "working" })).toEqual(["ses_a"]);
    expect(opencodeRecords(undefined)).toEqual([]);
  });

  it("puts the session it is given on the pane and its agent", () => {
    const session = { agent: "opencode", source: "herdr:opencode", kind: "id", value: "ses_a" };
    const s = buildSnapshot([terminal("t1", { status: { app: "opencode", state: "idle" } }), terminal("t2")], null, "0.1.18", undefined, undefined, (e) => e.address === "t1" ? session : null);
    expect([s.panes.map((p) => p.agent_session ?? null), s.agents.map((a) => a.agent_session ?? null)]).toEqual([[session, null], [session]]);
  });
});

describe("keyBytes", () => {
  it("types printable characters, Enter, Tab, Backspace, and Alt or Shift on a character hc has no key for; leaves the rest to hc's encoder", () => {
    expect(["x", "A", "한", " ", "Enter", "tab", "Backspace", "plus", "shift+plus", "alt+|", "alt+shift+plus"].map(keyBytes))
      .toEqual(["x", "A", "한", " ", "\r", "\t", "\x7f", "+", "+", "\x1b|", "\x1b+"]);
    for (const key of ["\x7f", "\x1b", "esc", "Up", "ctrl+enter", "shift+tab", "ctrl+c", "C-d", "alt+x", "ctrl+|", "constructor", "ctrl+alt+shift+left"]) expect(keyBytes(key)).toBeNull();
  });
});
