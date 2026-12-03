import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Machine, MachineEvent } from "../shared/machines.ts";
import { paneTokenValues, type AgentRowTokens } from "../shared/pane-tokens.ts";
import { agentRowTokens, decidedRowTokens, HerdrSidebarConfig, herdrConfigPath, reportedTokenValues, withoutHiddenTokens } from "./herdr-sidebar.ts";
import { handleMachineRequest } from "./machine-api.ts";
import type { MachineManager } from "./machines.ts";
import { tempTracker } from "./server-test-helpers.ts";

const dirs = tempTracker();
const dir = dirs.make("herdr-sidebar-");
afterAll(() => dirs.cleanup());
let files = 0;
const configFile = (text?: string): string => {
  const path = join(dir, `config-${++files}.toml`);
  if (text !== undefined) writeFileSync(path, text);
  return path;
};
const parse = (text: string): AgentRowTokens | null => agentRowTokens(Bun.TOML.parse(text));
const changed = async (config: HerdrSidebarConfig, edit: () => void): Promise<void> => {
  const next = Promise.withResolvers<void>();
  const stop = config.subscribe(() => next.resolve());
  const timeout = setTimeout(() => next.reject(new Error("timed out waiting for sidebar config change")), 5_000);
  try { edit(); await next.promise; } finally { clearTimeout(timeout); stop(); }
};
const machineWith = (panes: Array<{ pane_id: string; agent?: string; tokens?: Record<string, unknown> }>, agents: Array<{ pane_id: string; agent: string; tokens?: Record<string, unknown> }> = []): Machine =>
  ({ id: "local", state: "connected", snapshot: { panes, agents } }) as unknown as Machine;

const RULES_TOML = `
[ui.sidebar.agents]
rows = [
  ["agent", { token = "$quota", rules = [{ equals = "private-literal", hide = true }, { starts_with = "5h 100%", hide = true }] }, { token = "$load", rules = [{ gt = 80, hide = true }] }],
  [{ token = "$eta", rules = [{ equals = "soon", hide = true }] }, "$eta", "$model"],
]

[ui.sidebar.agents.rows_by_agent]
codex = [[{ token = "$quota", rules = [{ starts_with = "5h 4" }, { contains = "WK", ignore_case = true, hide = true }] }]]
`;

async function openEvents(manager: MachineManager, config: HerdrSidebarConfig, filter: boolean, onChunk?: (chunk: string) => void, onEvent?: (event: MachineEvent) => void) {
  const abort = new AbortController();
  const response = await handleMachineRequest(new Request("http://127.0.0.1:7317/api/machines/events", { signal: abort.signal }), manager, undefined, undefined, filter, config);
  const reader = response.body!.getReader();
  const events: MachineEvent[] = [];
  let buffer = "";
  const until = async (count: number): Promise<MachineEvent[]> => {
    while (events.length < count) {
      const chunk = new TextDecoder().decode((await reader.read()).value);
      onChunk?.(chunk);
      buffer += chunk;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!frame.startsWith("data: ")) continue;
        const event = JSON.parse(frame.slice(6)) as MachineEvent;
        events.push(event);
        onEvent?.(event);
      }
    }
    return events;
  };
  return { response, until, close: async () => { abort.abort(); await reader.cancel().catch(() => undefined); } };
}

describe("herdrConfigPath and agentRowTokens", () => {
  test("resolves herdr config path across platforms and env precedence", () => {
    for (const [env, platform, home, expected] of [
      [{ HERDR_CONFIG_PATH: "/etc/h.toml", XDG_CONFIG_HOME: "/x" }, "linux", "/home/me", "/etc/h.toml"],
      [{ XDG_CONFIG_HOME: "/x" }, "win32", "/home/me", join("/x", "herdr", "config.toml")],
      [{}, "darwin", "/home/me", join("/home/me", ".config", "herdr", "config.toml")],
      [{ APPDATA: "C:/Users/me/AppData/Roaming" }, "win32", "C:/Users/me", join("C:/Users/me/AppData/Roaming", "herdr", "config.toml")],
      [{}, "win32", "C:/Users/me", join("C:/Users/me", "AppData", "Roaming", "herdr", "config.toml")],
    ] as const) expect(herdrConfigPath(env, platform, home)).toBe(expected);
  });

  test("extracts $name tokens, hide rules, per-agent rows, and rejects invalid configs", () => {
    expect(parse(`
[ui.sidebar.agents]
rows = [["state_icon", "machine", "workspace", { token = "tab", rules = [{ equals = "Agent", hide = true }] }], ["agent"], [{ token = "$summary", dim = true, fg = "#89b4fa" }, "$progress"]]
[ui.sidebar.spaces]
rows = [["state_icon", "workspace"], ["$workspace_only"]]
`)).toEqual({ rows: [{ name: "summary" }, { name: "progress" }], by_agent: {} });
    expect(parse(`[ui.sidebar.agents]\nrows = [["state_icon", "workspace"], ["agent", { token = "$quota", rules = [{ equals = "unknown", hide = true }] }], ["$quota"]]`))
      .toEqual({ rows: [{ name: "quota", rules: [{ equals: "unknown", hide: true }] }, { name: "quota" }], by_agent: {} });

    expect(parse(`
[ui.sidebar.agents]
rows = [[
  { token = "$quota", rules = [{ starts_with = "5h", fg = "#f55" }, { equals = "none", ignore_case = true, hide = true }] },
  { token = "$load", fg = "#fff", rules = [{ gt = 80, fg = "#f55", bold = true }, { gt = 50, fg = "#fc0" }] },
  { token = "$eta", rules = [{ lt = 1, hide = true }, { gt = 1, ignore_case = true, hide = true }, { equals = "a", contains = "b", hide = true }, { hide = true }] },
]]
`)?.rows).toEqual([
      { name: "quota", rules: [{ starts_with: "5h" }, { equals: "none", ignore_case: true, hide: true }] },
      { name: "load" },
      { name: "eta", rules: [{ lt: 1, hide: true }] },
    ]);

    expect(parse(`[ui.sidebar.agents]\nrows = [["state_icon", "agent"]]\n[ui.sidebar.agents.rows_by_agent]\nclaude = [["state_icon", "agent"], ["$quota", "$model"]]\ncodex = [["agent"]]`))
      .toEqual({ rows: [], by_agent: { claude: [{ name: "quota" }, { name: "model" }], codex: [] } });
    expect(parse(`[ui.sidebar.agents.rows_by_agent]\nclaude = [["$quota"]]`)).toEqual({ rows: null, by_agent: { claude: [{ name: "quota" }] } });

    for (const bad of ["onboarding = false", "[ui]\nsidebar_width = 30", "[ui.sidebar.agents]\nrow_gap = 1", '[ui.sidebar.agents]\nrows = ["$quota"]']) expect(parse(bad)).toBeNull();
    expect(parse(`[ui.sidebar.agents]\nrows = [["$", "$has space", 3, { dim = true }, "$ok"]]`)).toEqual({ rows: [{ name: "ok" }], by_agent: {} });
    expect(agentRowTokens(null)).toBeNull();
    expect(agentRowTokens({ ui: [] })).toBeNull();
  });
});

describe("decidedRowTokens and withoutHiddenTokens", () => {
  test("decides hide rules without leaking operands and merges multiple reports", () => {
    const raw = parse(RULES_TOML), rest = { contains: "", hide: true };
    const panes = [
      { pane_id: "w1:p1", agent: "claude", tokens: { quota: "5h 100% · Wk 3%", load: "95", eta: "soon", model: "opus" } },
      { pane_id: "w1:p2", agent: "codex", tokens: { quota: "5h 40% · wk 70%", load: "12", eta: "  " } },
      { pane_id: "w1:p3", agent: "codex" },
    ];
    const agents = [{ pane_id: "w1:p3", agent: "codex", tokens: { quota: "5h 10% · Wk 9%", load: 99 } }];
    const told = decidedRowTokens(raw, reportedTokenValues([machineWith(panes, agents), { id: "away", state: "disconnected", snapshot: null } as unknown as Machine]));
    expect(told).toEqual({
      rows: [
        { name: "quota", rules: [{ equals: "5h 10% · Wk 9%" }, { equals: "5h 40% · wk 70%" }, rest] },
        { name: "load", rules: [{ equals: "12" }, rest] },
        { name: "eta", rules: [rest] }, { name: "eta" }, { name: "model" },
      ],
      by_agent: { codex: [{ name: "quota", rules: [{ equals: "5h 40% · wk 70%" }, rest] }] },
    });
    const text = JSON.stringify(told);
    for (const op of ["private-literal", "80", "WK", "starts_with", '"contains":"W', "gt", "ignore_case"]) expect(text).not.toContain(op);
    for (const agent of ["claude", "codex", null]) {
      for (const tokens of [...panes.map((p) => p.tokens), ...agents.map((a) => a.tokens)]) expect(paneTokenValues(told, agent, tokens)).toEqual(paneTokenValues(raw, agent, tokens));
    }
    expect(decidedRowTokens(raw, reportedTokenValues([machineWith([{ pane_id: "w1:p1", tokens: { load: "50" } }])]), reportedTokenValues([machineWith([{ pane_id: "w1:p1", tokens: { load: "95" } }, { pane_id: "w1:p2", tokens: { load: "12" } }])]))?.rows?.[1])
      .toEqual({ name: "load", rules: [{ equals: "12" }, { equals: "50" }, rest] });
    expect(decidedRowTokens(null, reportedTokenValues([machineWith(panes)]))).toBeNull();
    expect(decidedRowTokens(raw)).toEqual({
      rows: [{ name: "quota", rules: [rest] }, { name: "load", rules: [rest] }, { name: "eta", rules: [rest] }, { name: "eta" }, { name: "model" }],
      by_agent: { codex: [{ name: "quota", rules: [rest] }] },
    });
  });

  test("strips hidden token values immutably while keeping background role tags for filing", () => {
    const raw = parse(RULES_TOML);
    const panes = [
      { pane_id: "w1:p1", agent: "claude", tokens: { quota: "5h 100% · Wk 3%", load: "95", eta: "soon", model: "opus" } },
      { pane_id: "w1:p2", agent: "codex", tokens: { quota: "5h 40% · wk 70%", load: "12", eta: "  " } },
      { pane_id: "w1:p3", agent: "codex" },
      { pane_id: "w1:p4", agent: "  ", tokens: { load: "95" } },
      { pane_id: "w1:p5", agent: "claude", tokens: { load: "95" } },
    ];
    const agents = [
      { pane_id: "w1:p3", agent: "codex", tokens: { quota: "5h 10% · Wk 9%", load: 99 } },
      { pane_id: "w1:p4", agent: "codex" }, { pane_id: "w1:p5", agent: "codex" },
    ];
    const machines = [machineWith(panes, agents), { id: "away", state: "disconnected", snapshot: null } as unknown as Machine];
    const before = JSON.stringify(machines), shown = withoutHiddenTokens(raw, machines);
    expect(JSON.stringify(machines)).toBe(before);
    const snapshot = shown[0]!.snapshot!;
    expect(snapshot.panes.map((p) => p.tokens)).toEqual([{ eta: "soon", model: "opus" }, { quota: "5h 40% · wk 70%", load: "12", eta: "  " }, undefined, { load: "95" }, {}]);
    expect(snapshot.agents.map((a) => a.tokens)).toEqual([{ load: 99 }, undefined, undefined]);
    expect([snapshot.panes[1], shown[1], withoutHiddenTokens(null, machines)]).toEqual([machines[0]!.snapshot!.panes[1]!, machines[1]!, machines]);
    const told = decidedRowTokens(raw, reportedTokenValues(shown));
    expect(JSON.stringify(told)).not.toMatch(/private-literal|starts_with|"contains":"[^"]|"gt"|ignore_case/);
    panes.forEach((pane, i) => {
      const rec = agents.find((c) => c.pane_id === pane.pane_id), shownRec = snapshot.agents.find((c) => c.pane_id === pane.pane_id);
      const agent = pane.agent.trim() || rec?.agent || null;
      expect(paneTokenValues(told, agent, snapshot.panes[i]!.tokens ?? shownRec?.tokens)).toEqual(paneTokenValues(raw, agent, pane.tokens ?? rec?.tokens));
    });

    // Background role tag is kept for grouping while hidden from drawing
    const bgRaw = parse(`[ui.sidebar.agents]\nrows = [["agent", { token = "$role", rules = [{ equals = "background", ignore_case = true, hide = true }] }]]`);
    const bgShown = withoutHiddenTokens(bgRaw, [machineWith([{ pane_id: "w1:p1", agent: "claude", tokens: { role: "Background" } }, { pane_id: "w1:p2", agent: "claude", tokens: { role: "BACKGROUND-ish" } }])]);
    expect(bgShown[0]!.snapshot!.panes.map((p) => p.tokens)).toEqual([{ role: "Background" }, { role: "BACKGROUND-ish" }]);
    expect(paneTokenValues(decidedRowTokens(bgRaw, reportedTokenValues(bgShown)), "claude", { role: "Background" })).toEqual([]);
  });
});

describe("HerdrSidebarConfig", () => {
  test("notifies only on layout changes, handles invalid/missing/directory/oversized configs", async () => {
    const path = configFile(`[ui.sidebar.agents]\nrows = [["agent", "$quota"]]`);
    const config = new HerdrSidebarConfig(path, 10);
    expect(config.get()).toEqual({ rows: [{ name: "quota" }], by_agent: {} });
    const told: (AgentRowTokens | null)[] = [];
    const stop = config.subscribe((layout) => told.push(layout));
    try {
      writeFileSync(path, `# a comment\n[ui.sidebar.agents]\nrows = [["state_icon", "agent", "$quota"]]`);
      expect([config.get(), told]).toEqual([{ rows: [{ name: "quota" }], by_agent: {} }, []]);
      writeFileSync(path, `[ui.sidebar.agents]\nrows = [["agent", "$quota", "$summary"]]`);
      expect([config.get(), told]).toEqual([{ rows: [{ name: "quota" }, { name: "summary" }], by_agent: {} }, [{ rows: [{ name: "quota" }, { name: "summary" }], by_agent: {} }]]);
      await changed(config, () => writeFileSync(path, `[ui.sidebar.agents\nrows = [[`));
      expect(told[1]).toBeNull();
      await changed(config, () => { rmSync(path); writeFileSync(path, `[ui.sidebar.agents]\nrows = [["$eta"]]`); });
      expect(told[2]).toEqual({ rows: [{ name: "eta" }], by_agent: {} });
    } finally { stop(); }
    writeFileSync(path, `[ui.sidebar.agents]\nrows = [["$other", "$names"]]`);
    expect([config.get(), told.length]).toEqual([{ rows: [{ name: "other" }, { name: "names" }], by_agent: {} }, 3]);

    // Missing, directory replacement, and size cap
    expect(new HerdrSidebarConfig(configFile()).get()).toBeNull();
    const dirPath = configFile(`[ui.sidebar.agents]\nrows = [["$quota"]]`), dirCfg = new HerdrSidebarConfig(dirPath);
    expect(dirCfg.get()).toEqual({ rows: [{ name: "quota" }], by_agent: {} });
    rmSync(dirPath); mkdirSync(dirPath);
    expect(dirCfg.get()).toBeNull();
    expect(new HerdrSidebarConfig(configFile(`[ui.sidebar.agents]\nrows = [["$quota"]]\n#${"x".repeat(1024 * 1024)}`)).get()).toBeNull();
  });

  test.each(["\n", "\r\n"])("keeps custom rows with line-start BOMs using %j line endings", (newline) => {
    const path = configFile([
      "\uFEFF# herdr config", "\uFEFF[ui.sidebar.agents]",
      '\uFEFFrows = [["$quota", { token = "$summary", rules = [{ equals = "a\uFEFFb", hide = true }] }]]',
      "\uFEFF[ui.sidebar.agents.rows_by_agent]", '\uFEFFcodex = [["$progress"]]',
    ].join(newline));
    expect(new HerdrSidebarConfig(path).get()).toEqual({
      rows: [{ name: "quota" }, { name: "summary", rules: [{ equals: "a\uFEFFb", hide: true }] }],
      by_agent: { codex: [{ name: "progress" }] },
    });
  });

  test.each(['"""', "'''"])("preserves line-start BOMs inside %s multiline rule values", (quote) => {
    const path = configFile([
      '# Delimiters in comments do not open strings: """ \'\'\'', `literal = '"""'`, `basic = "''' and \\"quoted\\""`,
      "\uFEFF[ui.sidebar.agents]", `rows = [[{ token = "$summary", rules = [{ equals = ${quote}first`, "\uFEFFsecond", `${quote}, hide = true }] }]]`,
      "\uFEFF[ui.sidebar.agents.rows_by_agent]", 'codex = [["$progress"]]',
    ].join("\n"));
    expect(new HerdrSidebarConfig(path).get()).toEqual({
      rows: [{ name: "summary", rules: [{ equals: "first\n\uFEFFsecond\n", hide: true }] }],
      by_agent: { codex: [{ name: "progress" }] },
    });
  });

  test("honours escaped quotes and quote runs in multiline basic strings", () => {
    const path = configFile([
      "[ui.sidebar.agents]", 'rows = [[{ token = "$summary", rules = [{ equals = """first\\"""', "\uFEFFsecond", 'last""""", hide = true }] }]]',
      '\uFEFFrows_by_agent = { codex = [["$progress"]] }',
    ].join("\r\n"));
    expect(new HerdrSidebarConfig(path).get()).toEqual({
      rows: [{ name: "summary", rules: [{ equals: 'first"""\n\uFEFFsecond\nlast""', hide: true }] }],
      by_agent: { codex: [{ name: "progress" }] },
    });
  });

  test.skipIf(process.platform === "win32")("does not wait for a writer when the config is a FIFO", async () => {
    const path = configFile();
    expect(await Bun.spawn(["mkfifo", path]).exited).toBe(0);
    const child = Bun.spawn([process.execPath, "-e", `
      import { HerdrSidebarConfig } from ${JSON.stringify(new URL("./herdr-sidebar.ts", import.meta.url).href)};
      console.log(JSON.stringify(new HerdrSidebarConfig(${JSON.stringify(path)}).get()));
    `], { stdout: "pipe", stderr: "pipe", timeout: 2_000 });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe("null\n");
  });
});

describe("the machine events", () => {
  test("streams herdr sidebar updates and redacts hidden tokens in relayed snapshots (#2160)", async () => {
    const path = configFile(`[ui.sidebar.agents]\nrows = [["$quota"]]`), config = new HerdrSidebarConfig(path, 10);
    const s1 = await openEvents({ subscribe: () => () => undefined } as unknown as MachineManager, config, false);
    try {
      expect(s1.response.headers.get("content-type")).toBe("text/event-stream");
      expect(await s1.until(1)).toEqual([{ type: "herdr-sidebar", agents: { rows: [{ name: "quota" }], by_agent: {} } }]);
      writeFileSync(path, `[ui.sidebar.agents]\nrows = [["$quota", "$progress"]]`);
      expect((await s1.until(2))[1]).toEqual({ type: "herdr-sidebar", agents: { rows: [{ name: "quota" }, { name: "progress" }], by_agent: {} } });
    } finally { await s1.close(); }

    const p2 = configFile(`[ui.sidebar.agents]\nrows = [[{ token = "$quota", rules = [{ starts_with = "off", hide = true }] }, "$eta"]]`);
    const snapshot = machineWith([{ pane_id: "w1:p1", agent: "claude", tokens: { quota: "off · private", eta: "soon" } }]).snapshot!;
    const relayed: MachineEvent = { type: "machine-message", machine_id: "pc1", message: { type: "snapshot", snapshot } };
    const mgr2 = { subscribe: (l: (e: MachineEvent) => void) => { l({ type: "machines", machines: [] }); l(relayed); return () => undefined; }, ownWindowDrives: () => false } as unknown as MachineManager;
    let rawText = "";
    const s2 = await openEvents(mgr2, new HerdrSidebarConfig(p2, 10), true, (chunk) => { rawText += chunk; });
    try {
      const events = await s2.until(3);
      const told = events.find((e) => e.type === "machine-message")!;
      expect(told.type === "machine-message" && told.message.type === "snapshot" ? told.message.snapshot.panes[0]!.tokens : null).toEqual({ eta: "soon" });
      expect(rawText).not.toContain("off · private");
      expect(snapshot.panes[0]!.tokens).toEqual({ quota: "off · private", eta: "soon" });
    } finally { await s2.close(); }
  });

  test("never let a browser draw a value the rules hide, streamed, polled or after a reconnect, nor tell it their operands", async () => {
    const path = configFile(`[ui.sidebar.agents]\nrows = [[{ token = "$quota", rules = [{ equals = "private-literal", hide = true }, { starts_with = "off", hide = true }] }, { token = "$eta", rules = [{ equals = "soon", hide = true }] }, "$eta"]]`);
    const config = new HerdrSidebarConfig(path, 10), machine = machineWith([]);
    let emit: ((event: MachineEvent) => void) | undefined, rows: AgentRowTokens | null = null, held: Machine[] = [], text = "";
    const report = (tokens: Record<string, string>) => { machine.snapshot = machineWith([{ pane_id: "w1:p1", agent: "claude", tokens }]).snapshot; };
    const manager = {
      list: () => [machine],
      subscribe: (l: (e: MachineEvent) => void) => { emit = l; l({ type: "machines", machines: [machine] }); return () => undefined; },
      ownWindowDrives: () => false,
    } as unknown as MachineManager;
    const drawn = () => paneTokenValues(rows, "claude", held[0]?.snapshot?.panes[0]?.tokens);
    const apply = (event: MachineEvent) => {
      if (event.type === "herdr-sidebar") rows = event.agents;
      if (event.type === "machines") held = event.machines;
      expect(drawn().filter((v) => v.startsWith("off"))).toEqual([]);
    };
    const poll = async () => {
      const response = await handleMachineRequest(new Request("http://127.0.0.1:7317/api/machines"), manager, undefined, undefined, true, config);
      expect(response.status).toBe(200);
      const body = await response.text();
      text += body;
      apply({ type: "machines", machines: (JSON.parse(body) as { machines: Machine[] }).machines });
    };
    const open = () => openEvents(manager, config, true, (c) => { text += c; }, apply);

    report({ quota: "off · Z", eta: "soon" });
    await poll();
    expect(drawn()).toEqual(["soon"]);
    report({ quota: "5h 95%", eta: "later" });
    const first = await open();
    try {
      expect((await first.until(2)).map((e) => e.type)).toEqual(["herdr-sidebar", "machines"]);
      expect(drawn()).toEqual(["5h 95%", "later"]);
      report({ quota: "off · A", eta: "soon" });
      emit!({ type: "machines", machines: [machine] });
      expect((await first.until(3)).map((e) => e.type)).toEqual(["herdr-sidebar", "machines", "machines"]);
      expect(drawn()).toEqual(["soon"]);
      report({ quota: "off · B", eta: "soon" });
      await poll();
      emit!({ type: "machines", machines: [machine] });
      const rest = { contains: "", hide: true };
      expect((await first.until(5))[3]).toEqual({ type: "herdr-sidebar", agents: { rows: [{ name: "quota", rules: [rest] }, { name: "eta", rules: [rest] }, { name: "eta" }], by_agent: {} } });
    } finally { await first.close(); }
    report({ quota: "off · C", eta: "soon" });
    const second = await open();
    try {
      await second.until(2);
      expect(drawn()).toEqual(["soon"]);
      report({ quota: "5h 50%", eta: "later" });
      emit!({ type: "machines", machines: [machine] });
      await second.until(4);
      expect(drawn()).toEqual(["5h 50%", "later"]);
      writeFileSync(path, `[ui.sidebar.agents]\nrows = [[{ token = "$eta", rules = [{ contains = "late", hide = true }] }, { token = "$quota", rules = [{ starts_with = "off", hide = true }] }]]`);
      expect((await second.until(6)).slice(4).map((e) => e.type)).toEqual(["herdr-sidebar", "machines"]);
      expect(drawn()).toEqual(["5h 50%"]);
    } finally { await second.close(); }
    expect(text).not.toMatch(/private-literal|starts_with|"contains":"[^"]|"off ·/);
    writeFileSync(path, `[ui.sidebar.agents]\nrows = [["$eta"]]`);
    report({ quota: "off · D", eta: "soon" });
    await poll();
    writeFileSync(path, `[ui.sidebar.agents]\nrows = [[{ token = "$quota", rules = [{ starts_with = "off", hide = true }] }, "$eta"]]`);
    const third = await open();
    try { await third.until(2); expect(drawn()).toEqual(["soon"]); } finally { await third.close(); }
    expect(text).not.toMatch(/private-literal|starts_with|"contains":"[^"]/);
  });
});
