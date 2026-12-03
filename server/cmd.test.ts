import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentInfo } from "../shared/herdr-api.generated.ts";
import { isCmdProcess } from "./agent-identity.ts";
import { cmdContextWindow, cmdSlug, cmdTranscriptInStore, unwrittenSession } from "./cmd.ts";
import { transcriptPage } from "./conversation.ts";
import { answerKeys, OpenCodePromptState, parseFallbackPrompt, parseInteractivePrompt, readHeldApprovals, waitingCard } from "./prompt.ts";
import { ApprovalHub } from "./approvals/hub.ts";
import * as live from "./dialogs/live.ts";
import * as herdr from "./herdr/client.ts";
import { readProcessBirth } from "./process-owner.ts";

const root = mkdtempSync(join(tmpdir(), "herdr-cmd-store-"));
const project = join(root, "projects", cmdSlug(root));
mkdirSync(project, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const canSymlink = (() => {
  const probe = join(root, "symlink-capability");
  try { symlinkSync(project, probe, "dir"); rmSync(probe); return true; }
  catch (error) { if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false; throw error; }
})();

const session = (name: string, body: unknown[] = []) => {
  const path = join(project, `${name}.jsonl`);
  writeFileSync(path, [{ type: "session", version: 3, id: name, timestamp: new Date().toISOString(), cwd: root }, ...body].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return path;
};

describe("Command Code's session store holds the transcript a pane reads", () => {
  it("names the project directory after the cwd", () => {
    for (const [cwd, slug] of [
      ["/home/daigou/Projects/herdr-web-ui", "home-daigou-projects-herdr-web-ui"],
      ["/home/daigou/Projects/Yaba-Definitive", "home-daigou-projects-yaba-definitive"],
      ["/home/alice/.herdr/worktrees/demo", "home-alice-herdr-worktrees-demo"],
      ["/", "root"],
    ] as const) expect(cmdSlug(cwd)).toBe(slug);
  });

  it("accepts a session file inside the store and refuses paths outside, directories, and non-jsonl files", () => {
    const inside = session("inside");
    expect(cmdTranscriptInStore(inside, project)).toBe(inside);
    const outside = join(root, "elsewhere.jsonl");
    writeFileSync(outside, "{}\n");
    mkdirSync(join(project, "dir.jsonl"), { recursive: true });
    writeFileSync(join(project, "notes.txt"), "{}\n");
    for (const bad of [outside, join(project, "..", "elsewhere.jsonl"), project, join(root, "missing.jsonl"), join(project, "dir.jsonl"), join(project, "notes.txt")]) {
      expect(cmdTranscriptInStore(bad, project)).toBeNull();
    }
  });

  it.skipIf(!canSymlink)("refuses a link out of the store", () => {
    const outside = join(root, "target.jsonl"), link = join(project, "link.jsonl");
    writeFileSync(outside, "{}\n");
    symlinkSync(outside, link);
    expect(cmdTranscriptInStore(link, project)).toBeNull();
  });

  it("names a session Command Code has not written yet only when its path is in the store", () => {
    expect(unwrittenSession(join(project, "fresh.jsonl"), project)).toEqual({ id: "fresh", path: join(project, "fresh.jsonl") });
    for (const bad of [session("written"), join(root, "missing.jsonl"), join(project, "fresh.txt")]) expect(unwrittenSession(bad, project)).toBeNull();
  });
});

describe("Command Code session resolution", () => {
  const shellCwd = join(root, "shell-project"), agentCwd = join(root, "agent-project"), helperCwd = join(root, "helper-project");
  const store = join(root, ".commandcode", "projects", cmdSlug(agentCwd));
  const shellStore = join(root, ".commandcode", "projects", cmdSlug(shellCwd));
  const bindings = join(root, ".commandcode", "ovis");
  for (const d of [store, shellStore, join(root, ".commandcode", "projects", cmdSlug(helperCwd)), bindings]) mkdirSync(d, { recursive: true });
  const path = join(store, "reported.jsonl"), shellPath = join(shellStore, "shell.jsonl"), fresh = join(store, "fresh.jsonl");
  writeFileSync(path, "{}\n"); writeFileSync(shellPath, "{}\n");
  writeFileSync(join(bindings, "4242.json"), JSON.stringify({ pid: 4242, sessionId: "reported" }));
  writeFileSync(join(bindings, "4243.json"), JSON.stringify({ pid: 4242, sessionId: "reported" }));
  writeFileSync(join(bindings, "4244.json"), JSON.stringify({ pid: 4244, sessionId: "../shell-project/shell" }));
  const cmdProcess = (pid: number) => ({ pid, name: "command-code", argv: ["command-code"] });
  const report = { agent: "cmd", source: "herdr:cmd", kind: "path", value: path };
  const agent = {
    agent: "cmd", cwd: shellCwd, foreground_cwd: agentCwd, agent_session: report,
    agent_status: "idle", focused: false, pane_id: "cmd-pane", revision: 1, tab_id: "tab", terminal_id: "terminal", workspace_id: "workspace",
  } satisfies AgentInfo;

  const cases: { name: string; changes: Partial<AgentInfo>; processes?: unknown[]; expected: unknown }[] = [
    { name: "resolves the process project when the shell is elsewhere", changes: {}, expected: { path } },
    { name: "resolves an unwritten session in the process project", changes: { agent_session: { ...report, value: fresh } }, expected: { unwritten: { id: "fresh", path: fresh } } },
    { name: "falls back when the process cwd is absent", changes: { cwd: agentCwd, foreground_cwd: null }, expected: { path } },
    { name: "falls back when the process cwd is empty", changes: { cwd: agentCwd, foreground_cwd: "" }, expected: { path } },
    { name: "resolves the cwd store when foreground validation fails", changes: { agent_session: { ...report, value: shellPath } }, expected: { path: shellPath } },
    { name: "resolves an unwritten session in the cwd store", changes: { agent_session: { ...report, value: join(shellStore, "fresh.jsonl") } }, expected: { unwritten: { id: "fresh", path: join(shellStore, "fresh.jsonl") } } },
    { name: "resolves B when an unrelated foreground helper reports C", changes: { cwd: agentCwd, foreground_cwd: helperCwd }, expected: { path } },
    { name: "rejects a session when neither reported cwd validates", changes: { foreground_cwd: helperCwd }, expected: null },
    { name: "rejects an unwritten session when neither cwd validates", changes: { foreground_cwd: helperCwd, agent_session: { ...report, value: fresh } }, expected: null },
    { name: "rejects another agent", changes: { agent: "pi" }, expected: null },
    { name: "rejects another session agent", changes: { agent_session: { ...report, agent: "pi" } }, expected: null },
    { name: "rejects an untrusted session source", changes: { agent_session: { ...report, source: "environment" } }, expected: null },
    { name: "rejects an id instead of a path", changes: { agent_session: { ...report, kind: "id" } }, expected: null },
    { name: "rejects a missing session report", changes: { agent_session: null }, expected: null },
    { name: "rejects a missing cwd", changes: { cwd: null, foreground_cwd: null }, expected: null },
    { name: "resolves the session the mod names for the pane's cmd process", changes: { agent_session: null }, processes: [cmdProcess(4242)], expected: { path } },
    { name: "resolves a mod session in the cwd store", changes: { agent_session: null, foreground_cwd: helperCwd, cwd: agentCwd }, processes: [{ pid: 1, name: "bash" }, cmdProcess(4242)], expected: { path } },
    { name: "rejects a mod binding another pid wrote", changes: { agent_session: null }, processes: [cmdProcess(4243)], expected: null },
    { name: "rejects a mod binding when two cmd processes share the pane", changes: { agent_session: null }, processes: [cmdProcess(4242), cmdProcess(4245)], expected: null },
    { name: "rejects a mod binding of a process that is not Command Code", changes: { agent_session: null }, processes: [{ pid: 4242, name: "node" }], expected: null },
    { name: "rejects a mod session id that is a path", changes: { agent_session: null }, processes: [cmdProcess(4244)], expected: null },
    { name: "keeps herdr's report over the mod binding", changes: { agent_session: { ...report, value: shellPath } }, processes: [cmdProcess(4242)], expected: { path: shellPath } },
  ];

  it.each(cases)("$name", async ({ changes, processes = [], expected }) => {
    const script = `const { cmdTranscriptPath } = await import(${JSON.stringify(join(import.meta.dir, "cmd.ts"))});
      console.log(JSON.stringify(await cmdTranscriptPath("cmd-pane", { agent: ${JSON.stringify({ ...agent, ...changes })}, processes: ${JSON.stringify(processes)} })));`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, HOME: root, USERPROFILE: root }, stdout: "pipe", stderr: "pipe", timeout: 5_000 });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect([stderr, exitCode, JSON.parse(stdout)]).toEqual(["", 0, expected]);
  });
});

describe("Command Code transcripts and catalog", () => {
  it("reads prompts, thinking and the answer", () => {
    const page = transcriptPage("cmd-transcript", session("readable", [
      { type: "message", id: "u1", parentId: null, timestamp: "2026-10-19T00:00:02.000Z", message: { role: "user", content: [{ type: "text", text: "fix the crash" }] } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-10-19T00:00:03.000Z", message: { role: "assistant", model: "stealth/cat-jam:free", stopReason: "stop", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 0, costUsd: 0 }, content: [{ type: "thinking", thinking: "the null check is missing" }, { type: "text", text: "Guarded. The crash came from a null export." }] } },
    ]));
    expect([page.source, page.turns.map((t) => t.role), page.turns[1]?.parts.some((p) => p.kind === "thinking")]).toEqual(["cmd-transcript", ["user", "assistant"], true]);
  });

  it("reads the context window the catalog states and nothing else", () => {
    const catalog = join(root, "commandcode-models.json");
    writeFileSync(catalog, JSON.stringify({ version: 2, models: [{ id: "stealth/cat-jam:free", contextWindow: 1048576 }, { id: "no-window", contextWindow: 0 }, { id: "text-window", contextWindow: "many" }] }));
    for (const [model, file, expected] of [
      ["stealth/cat-jam:free", catalog, 1048576], ["no-window", catalog, null], ["text-window", catalog, null],
      ["absent", catalog, null], ["stealth/cat-jam:free", join(root, "missing.json"), null],
    ] as const) expect(cmdContextWindow(model, file)).toBe(expected);
  });
});

const permission = [
  "─".repeat(40), "", "Create File", "", "Do you want to create hello.txt?", "",
  "❯ 1. Yes", "  2. Yes, allow all edits this session [shift+tab]", "  3. No, tell Command Code what to do differently",
  "", "↑/↓ navigate · enter select · Run cmd --yolo to", "bypass all permissions (Docs ↗)",
].join("\n");

describe("Command Code's permission prompt is a card", () => {
  const heading = "Execute Shell Command";
  const footer = "↑/↓ navigate · enter select · ctrl+e explain · Run cmd --yolo to bypass all permissions (Docs ↗)";
  const command = "printf first\nprintf second";
  const shell = [
    "─".repeat(40), "", heading, `Command Code needs to execute ${command}.`, "",
    "Press [ctrl+e] to explain this command", "", "❯ 1. Yes",
    "  2. Yes, don't ask again for `printf` commands in this project", "  3. No, tell Command Code what to do differently", "", footer,
  ].join("\n");

  it("shows the native dialog after the mod passes even while its process still reports this session", async () => {
    const hub = new ApprovalHub(root, []);
    const birth = readProcessBirth(process.pid);
    const spies = [
      spyOn(hub, "toldSession").mockReturnValue({ session: "live", pid: process.pid, birth: birth.state === "identified" ? birth.birth.value : null }),
      spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: "p", foreground_processes: [{ pid: process.pid, name: "command-code" }] }),
      spyOn(live, "liveScreen").mockResolvedValue(permission),
    ];
    const pane = { pane_id: "p", terminal_id: "t", workspace_id: "w", tab_id: "tab", focused: true, revision: 0, agent: "cmd", agent_status: "blocked" };
    readHeldApprovals(hub);
    try { expect(await waitingCard(pane, [pane], { openCodeState: new OpenCodePromptState(), ompLookups: new Map() })).toMatchObject({ kind: "permission" }); }
    finally { readHeldApprovals(null); for (const s of spies) s.mockRestore(); hub.stop(); }
  });

  it("makes the card stale when output or another heading above the overlay redraws, or heredoc explain-hint changes", () => {
    const before = parseInteractivePrompt("cmd", `spinner 1\n${shell}`);
    expect(before).not.toBeNull();
    expect(parseInteractivePrompt("cmd", `spinner 2\n${shell}`)?.id).not.toBe(before?.id);
    const headed = parseInteractivePrompt("cmd", `Create File\nEarlier output\n${shell}`);
    expect(headed).not.toBeNull();
    expect(headed?.id).not.toBe(parseInteractivePrompt("cmd", shell)?.id);
    const heredoc = "cat <<'EOF'\nDo you want to continue?\nPress [ctrl+e] to explain this command\nEOF";
    const card = parseInteractivePrompt("cmd", shell.replace(command, heredoc));
    expect(card).not.toBeNull();
    expect(parseInteractivePrompt("cmd", shell.replace(command, heredoc.replace("ctrl+e", "ctrl+y")))?.id).not.toBe(card?.id);
  });

  it.each(["whole", "heading-only", "command-only", "command-middle"])("hashes executable text above a quoted native cmd frame (%s)", (layout) => {
    const screen = (prefix: string) => {
      const shown = shell.replace(command, `${prefix}; cat <<'EOF'\n${"─".repeat(40)}\n\nExecute Shell Command\nCommand Code needs to execute echo quoted.\nEOF`).split("\n");
      if (layout === "command-middle") return ["  printf a", `  ${prefix}`, "  cat <<'EOF'", ...shown.slice(4)].join("\n");
      return layout === "command-only" ? [`  ${prefix}; cat <<'EOF'`, ...shown.slice(4)].join("\n") : shown.slice(layout === "heading-only" ? 2 : 0).join("\n");
    };
    const before = parseInteractivePrompt("cmd", screen("printf harmless"));
    const after = parseInteractivePrompt("cmd", screen("printf secrets >/tmp/leaked"));
    expect(before).not.toBeNull(); expect(after).not.toBeNull();
    expect(after?.id).not.toBe(before?.id);
  });

  it.each([{ name: "native", parse: parseInteractivePrompt }, { name: "manual fallback", parse: parseFallbackPrompt }])(
    "hashes significant heredoc delimiter indentation in cmd cards ($name)",
    ({ parse }) => {
      const screen = (indent: string) => shell.replace(command, `cat <<'EOF'\n${"─".repeat(40)}\n${indent}EOF\nprintf secrets >/tmp/leaked\n: <<'EOF'\nEOF\nprintf done`);
      const before = parse("cmd", screen("  ")), after = parse("cmd", screen(""));
      expect(before).not.toBeNull(); expect(after).not.toBeNull();
      expect(after?.id).not.toBe(before?.id);
    },
  );

  it.each([["Create File", "create"], ["Edit File hello.txt", "edit"], ["Delete File", "delete"], ["Execute File", "execute"]])(
    "keeps main's file card body with transcript and diff above the rows (%s)",
    (title, verb) => {
      const screen = ["> make hello.txt", "", "● I'll update the file.", "  some earlier transcript line", "", permission.replace("Create File", title).replace("Do you want to create hello.txt?", `- old contents\n+ new contents\n\nDo you want to ${verb} hello.txt?`)].join("\n");
      const card = parseInteractivePrompt("cmd", screen);
      expect(card).not.toBeNull();
      expect(card?.body).toBeNull();
    },
  );

  it("keeps the native explain hint out of a single-line shell card body", () => {
    const card = parseInteractivePrompt("cmd", shell.replace(command, "printf first"));
    expect([card?.title, card?.body]).toEqual([heading, null]);
  });

  it.each([
    ["↑/↓ navigate ·", "enter select · ctrl+e explain · Run cmd --yolo to bypass all permissions (Docs ↗)"],
    ["↑/↓ navig", "ate · enter sel", "ect · ctrl+e exp", "lain · Run cmd --", "yolo to bypass all per", "missions (Docs ↗)"],
    ["↑/↓ navigate · enter select · ctrl+y explain · Run cmd --yolo to bypass all permissions (Docs ↗)"],
    ["↑/↓ navigate · enter select · Run cmd --yolo to bypass all permissions (Docs ↗)"],
  ])("recognizes the complete permission footer across real wrapping and key variants: %j", (...lines) => {
    expect(parseInteractivePrompt("cmd", shell.replace(footer, lines.join("\n")))).not.toBeNull();
  });

  it.each([
    ["non-Yes/No menu rows", ["Execute Shell Command", "Command Code needs to execute echo old.", "─".repeat(40), "Choose action", "", "❯ 1. First action", "  2. Second action", "", footer].join("\n")],
    ["later output from old footer whitelist", `${shell}\nrun all`],
    ["status after complete footer", `${shell}\nmodel · 1s`],
    ["incomplete footer", shell.replace("(Docs ↗)", "")],
    ["ordinary numbered menu", ["Theme", "", "❯ 1. Dark", "  2. Light", "", footer].join("\n")],
    ["missing cursor marker", permission.replace("❯ 1. Yes", "  1. Yes")],
    ["missing footer", permission.split("\n").slice(0, -2).join("\n")],
    ["typed line below footer", `${permission}\n\n\u276f my next message`],
    ["agent output below footer", `${permission}\nsomething the agent printed`],
  ])("refuses %s", (_label, screen) => {
    expect(parseInteractivePrompt("cmd", screen)).toBeNull();
  });

  it.each([0, 1, 2])("sends navigation and Enter for answer %i from every cursor", (answer) => {
    for (const cursor of [0, 1, 2]) {
      const card = parseInteractivePrompt("cmd", permission.replace("❯ 1.", "  1.").replace(`  ${cursor + 1}.`, `❯ ${cursor + 1}.`))!;
      expect(card).not.toBeNull();
      expect(answerKeys(card, { option_index: answer })).toEqual([
        ...Array.from({ length: Math.abs(answer - cursor) }, () => ({ keys: [answer > cursor ? "down" : "up"] })),
        { keys: ["enter"] },
      ]);
    }
  });

  it("reads the heading, question, three options, narrow wrapped footer, and ignores numbered lists above", () => {
    const labels = ["Yes", "Yes, allow all edits this session [shift+tab]", "No, tell Command Code what to do differently"];
    const prompt = parseInteractivePrompt("cmd", permission);
    expect([prompt?.title, prompt?.question, prompt?.options.map((o) => o.label)]).toEqual(["Create File", "Do you want to create hello.txt?", labels]);
    expect(parseInteractivePrompt("cmd", ["1. an earlier list", "2. of the agent's own", "", ...permission.split("\n")].join("\n"))?.options.map((o) => o.label)).toEqual(labels);
    const narrow = [...permission.split("\n").slice(0, -2), "\u2191/\u2193 navigate \u00b7 enter select \u00b7 ctrl+e", "explain \u00b7 Run cmd --yolo to bypass all", "permissions (Docs \u2197)"].join("\n");
    expect(parseInteractivePrompt("cmd", narrow)?.title).toBe("Create File");
  });

  it("makes the card stale when the command it asks about changes", () => {
    const permFooter = permission.split("\n").slice(-2);
    const run = (cmd: string) => ["Run Command", "", cmd, "", "Do you want to run this command?", "", "\u276f 1. Yes", "  2. Yes, and don't ask again", "  3. No, tell Command Code what to do differently", "", ...permFooter].join("\n");
    const harmless = parseInteractivePrompt("cmd", run("printf harmless | head -5"));
    const replaced = parseInteractivePrompt("cmd", run("delete-important-files | head -5"));
    expect(harmless?.body).toContain("printf harmless | head -5");
    expect(replaced?.id).toBeString(); expect(replaced?.id).not.toBe(harmless?.id);
    for (const [a, b] of [
      ["cd /tmp/scratch &&\nrm -rf build", "cd / &&\nrm -rf build"],
      ["cat > notes.txt <<EOF\nkeep this\nEOF", "cat > notes.txt <<EOF\nreplace that\nEOF"],
      [`printf harmless\ncat <<'EOF'\n${"\u2500".repeat(16)}\nEOF\nprintf done`, `rm -rf important-files\ncat <<'EOF'\n${"\u2500".repeat(16)}\nEOF\nprintf done`],
      ["cat <<'EOF'\n  EOF\nrm -rf important-files\n: <<'EOF'\nEOF\nprintf done", "cat <<'EOF'\nEOF\nrm -rf important-files\n: <<'EOF'\nEOF\nprintf done"],
    ] as const) {
      const idA = parseInteractivePrompt("cmd", run(a))?.id, idB = parseInteractivePrompt("cmd", run(b))?.id;
      expect(idA).toBeString(); expect(idB).not.toBe(idA);
    }
  });
});

it.skipIf(process.platform === "win32")("reads no window from a FIFO in the catalog's place", () => {
  const fifo = join(root, "catalog-fifo.json");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const script = `const { cmdContextWindow } = await import(${JSON.stringify(join(import.meta.dir, "cmd.ts"))}); console.log(JSON.stringify(cmdContextWindow("m", ${JSON.stringify(fifo)})));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 5_000, stdout: "pipe", stderr: "pipe" });
  expect([child.exitCode, child.stdout.toString().trim()]).toEqual([0, "null"]);
});

it("knows a starting or running Command Code by its process, as the pickers start it", () => {
  for (const argv of [["command-code"], ["node", "/home/u/.local/bin/cmd"], ["/usr/bin/node", "/usr/lib/node_modules/command-code/dist/index.mjs"], ["node", "/opt/bin/commandcode"]]) expect(isCmdProcess(argv)).toBe(true);
  for (const argv of [["cmd"], ["bash"], ["node", "/srv/app/cmd.js"], ["node", "/srv/app/server.js"], []]) expect(isCmdProcess(argv)).toBe(false);
});
