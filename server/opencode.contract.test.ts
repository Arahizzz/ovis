import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createServer } from "./index.ts";
import { forgetTranscriptState } from "./conversation.ts";
import { herdrRpc, paneRead, sessionSnapshot, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import type { CommandOutcome, ConversationPart, ConversationResponse, SlashCommand } from "../shared/protocol.ts";
import { CATALOG_SOURCE_BUDGET_MS, mergeCatalogSources } from "./catalog-sources.ts";
import { paneContext } from "./pane-context.ts";
import { closeOpenCodeNative, openCodeNativeState } from "./opencode-native.ts";
import { forgetOpenCodeService, openCodeServiceOptions, OPENCODE_HTTP_TIMEOUT_MS } from "./opencode-service.ts";
import { skillRowSelected } from "./opencode-skill-attach.ts";
import { withEnv, withTempDir, withTestServer, writeFiles } from "./server-test-helpers.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-opencode-contract-"));
const database = join(root, "opencode.db");
const fakeOpencode = join(root, "bin", "opencode");
const SESSION = "ses_contractTest01";
const PAGING_SESSION = "ses_contractPaging01";
const workspaces: string[] = [];
let paneId: string;
let pagingPaneId: string;
let server: ReturnType<typeof createServer>;
let db: Database;
let seq = 0;
let ids = 0;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const add = (type: string, data: Record<string, unknown>, session = SESSION): string => {
  const id = `msg_contract${(++ids).toString().padStart(4, "0")}`;
  seq += 3;
  db.query("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, session, type, seq, Date.now(), Date.now(), JSON.stringify(data));
  return id;
};
const turn = (prompt: string, answer: string, session = SESSION) => {
  add("user", { time: { created: Date.now() }, text: prompt, files: [], agents: [] }, session);
  add("assistant", {
    time: { created: Date.now(), completed: Date.now() }, agent: "build", model: { id: "contract-model", providerID: "test", variant: "high" },
    content: [{ type: "text", text: answer }], finish: "stop", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 20, write: 0 } },
  }, session);
  add("idle", { time: { created: Date.now() }, outcome: "succeeded" }, session);
};

async function pollUntil<T>(check: () => Promise<T | false | undefined> | T | false | undefined, onTimeout: () => string, timeoutMs = 5_000, stepMs = 50): Promise<T> {
  for (const deadline = Date.now() + timeoutMs;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(onTimeout());
    await Bun.sleep(stepMs);
  }
}

const reportSession = (session: string, targetPaneId = paneId) =>
  herdrRpc("pane.report_agent_session", { pane_id: targetPaneId, source: "herdr:opencode", agent: "opencode", agent_session_id: session, session_start_source: "select" });

const reportAgent = (targetPaneId: string, session: string, state: string) =>
  herdrRpc("pane.report_agent", { pane_id: targetPaneId, source: "herdr:opencode", agent: "opencode", agent_session_id: session, state });

const startOpencode = async (
  session: string | null,
  options: { program?: string; cwd?: string; label?: string; exec?: boolean; track?: string[] } = {},
): Promise<{ paneId: string; workspaceId: string }> => {
  const { program = fakeOpencode, cwd = root, label = `ovis-test-opencode-${session ?? "home"}`, exec = false, track = workspaces } = options;
  const created = await workspaceCreate({ cwd, label });
  track.push(created.workspace.workspace_id);
  const targetPaneId = created.root_pane.pane_id;
  await herdrRpc("pane.send_text", { pane_id: targetPaneId, text: `${exec ? "exec " : ""}${program}\n` });
  await pollUntil(
    async () => (await sessionSnapshot()).panes.find((candidate) => candidate.pane_id === targetPaneId)?.agent === "opencode",
    () => `test opencode did not start (${label})`,
    10_000,
  );
  if (session !== null) await reportSession(session, targetPaneId);
  return { paneId: targetPaneId, workspaceId: created.workspace.workspace_id };
};

async function openWs(port = server.port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const frames: Record<string, unknown>[] = [];
  const waiters = new Set<() => void>();
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    for (const wake of waiters) wake();
  });
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  const frame = (match: (seen: Record<string, unknown>) => boolean, from = 0, what = "frame not received", timeoutMs = 10_000) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => { waiters.delete(check); reject(new Error(what)); }, timeoutMs);
      const check = () => {
        const found = frames.slice(from).find(match);
        if (found) { clearTimeout(timeout); waiters.delete(check); resolve(found); }
      };
      waiters.add(check);
      check();
    });
  const send = (payload: Record<string, unknown>) => ws.send(JSON.stringify(payload));
  const attach = async (target: string, waitType: "pty-data" | "input-ready" = "pty-data") => {
    const ready = frame((message) => message.type === waitType && message.pane_id === target);
    send({ type: "attach", pane_id: target, cols: 80, rows: 24 });
    await ready;
  };
  const submit = (id: number, target: string, text: string, extra: Record<string, unknown> = {}) => {
    const answer = frame((message) => message.type === "submit-result" && message.id === id);
    send({ type: "submit", id, pane_id: target, text, payload: text, ...extra });
    return answer;
  };
  return { ws, frames, frame, send, attach, submit, close: () => ws.close() };
}

beforeAll(async () => {
  db = new Database(database, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, slug text NOT NULL, directory text NOT NULL, title text, version text NOT NULL, revert text, time_created integer NOT NULL, time_updated integer NOT NULL);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
    CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq);
  `);
  for (const session of [SESSION, PAGING_SESSION]) {
    db.query("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', 'contract', ?, 'Contract', '2.0.24', 0, 0)").run(session, root);
  }
  turn("Check chat", "Answer one");
  writeFiles(root, { "bin/opencode": "#!/bin/sh\nsleep 600\n" });
  chmodSync(fakeOpencode, 0o755);
  [{ paneId }, { paneId: pagingPaneId }] = await Promise.all([startOpencode(SESSION), startOpencode(PAGING_SESSION)]);
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), opencodeDb: database });
});

afterAll(async () => {
  server?.stop();
  for (const workspaceId of workspaces) await workspaceClose(workspaceId);
  db?.close();
  forgetTranscriptState();
  rmSync(root, { recursive: true, force: true });
});

const url = (path: string, params: Record<string, string>, targetPaneId = paneId) =>
  `http://127.0.0.1:${server.port}${path}?${new URLSearchParams({ pane_id: targetPaneId, ...params })}`;

const read = async (params: Record<string, string> = {}, targetPaneId = paneId): Promise<ConversationResponse> => {
  const response = await fetch(url("/api/pane/conversation", params, targetPaneId));
  expect(response.status).toBe(200);
  return await response.json() as ConversationResponse;
};

const outcomesAt = async (port: number, pane: string): Promise<CommandOutcome[]> =>
  ((await (await fetch(`http://127.0.0.1:${port}/api/pane/prompt?pane_id=${encodeURIComponent(pane)}`)).json()) as { outcomes?: CommandOutcome[] }).outcomes ?? [];

it("serves an OpenCode pane's session over HTTP, and an unchanged one as 304", async () => {
  const first = await fetch(url("/api/pane/conversation", {}));
  expect(first.status).toBe(200);
  const conversation = await first.json() as ConversationResponse;
  expect(conversation.source).toBe("opencode-transcript");
  expect(conversation.history_id).toBe(`opencode-${SESSION}`);
  expect(conversation.cursor).toBeNull();
  expect(conversation.turns.map((entry) => [entry.role, entry.parts])).toEqual([
    ["user", [{ kind: "text", text: "Check chat" }]],
    ["assistant", [{ kind: "text", text: "Answer one", phase: "final_answer" }]],
  ]);
  expect(conversation.metadata).toEqual({ model: "contract-model", reasoning_effort: "high", context: { used: 35, window: null } });
  const etag = first.headers.get("etag")!;
  expect((await fetch(url("/api/pane/conversation", {}), { headers: { "if-none-match": etag } })).status).toBe(304);
  turn("Check again", "Answer two");
  const changed = await fetch(url("/api/pane/conversation", {}), { headers: { "if-none-match": etag } });
  expect(changed.status).toBe(200);
  expect((await changed.json() as ConversationResponse).turns.length).toBe(4);
});

it("pages a long session, and answers 409 for a cursor from another history", async () => {
  db.transaction(() => {
    turn("Check chat", "Answer one", PAGING_SESSION);
    turn("Check again", "Answer two", PAGING_SESSION);
    for (let n = 0; n < 60; n++) turn(`p${n}`, `a${n}`, PAGING_SESSION);
  })();
  const newest = await read({}, pagingPaneId);
  expect(typeof newest.cursor).toBe("string");
  const older = await read({ before: newest.cursor! }, pagingPaneId);
  expect(older.history_id).toBe(newest.history_id);
  const prompts = [...older.turns, ...newest.turns].filter((entry) => entry.role === "user").map((entry) => (entry.parts[0] as { text: string }).text);
  expect(prompts).toEqual(["Check chat", "Check again", ...Array.from({ length: 60 }, (_, n) => `p${n}`)]);
  const refused = await fetch(url("/api/pane/conversation", { before: `opencode-ses_elsewhere:${newest.cursor!.split(":")[1]}` }, pagingPaneId));
  expect(refused.status).toBe(409);
  expect((await refused.json() as { error: { code: string } }).error.code).toBe("history_changed");
});

it("serves a cut tool output and a tool's picture by the refs the page gave them", async () => {
  add("user", { time: { created: Date.now() }, text: "open it", files: [] });
  add("assistant", {
    time: { created: Date.now() }, finish: "tool-calls",
    content: [{ type: "tool", id: "call_1", name: "read", state: {
      status: "completed", input: { path: "shot.png" },
      content: [{ type: "text", text: "z".repeat(5000) }, { type: "file", uri: `data:image/png;base64,${PNG.toString("base64")}`, mime: "image/png" }],
    } }],
  });
  const conversation = await read();
  const tool = conversation.turns.flatMap((entry) => entry.parts).filter((part): part is Extract<ConversationPart, { kind: "tool" }> => part.kind === "tool").at(-1)!;
  expect(tool.output_size).toBe(5000);
  const output = await fetch(url("/api/pane/conversation/tool-output", { ref: tool.output_ref! }));
  expect(output.status).toBe(200);
  expect(output.headers.get("cache-control")).toBe("private, no-store");
  expect(await output.text()).toBe("z".repeat(5000));
  expect((await fetch(url("/api/pane/conversation/tool-output", { ref: `${tool.output_ref!.split(":")[0]}:7` }))).status).toBe(404);

  const image = await fetch(url("/api/pane/conversation/image", { ref: tool.images![0]!.ref }));
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/png");
  expect(image.headers.get("cache-control")).toBe("private, no-store");
  expect(Buffer.from(await image.arrayBuffer()).equals(PNG)).toBe(true);
  expect((await fetch(url("/api/pane/conversation/image", { ref: tool.images![0]!.ref.replace(/:0$/, ":3") }))).status).toBe(404);
});

it("does not cache OpenCode image refs while parallel tool results stream in", async () => {
  const [earlierImage, laterImage] = [Buffer.from([...PNG, 0x01]), Buffer.from([...PNG, 0x02])];
  const file = (bytes: Buffer) => ({ type: "file", uri: `data:image/png;base64,${bytes.toString("base64")}`, mime: "image/png" });
  add("user", { time: { created: Date.now() }, text: "read both images", files: [] });
  const messageId = add("assistant", {
    time: { created: Date.now() }, finish: "tool-calls",
    content: [
      { type: "tool", id: "call_early", name: "read", state: { status: "running", input: { path: "earlier.png" }, content: [] } },
      { type: "tool", id: "call_later", name: "read", state: { status: "completed", input: { path: "later.png" }, content: [file(laterImage)] } },
    ],
  });
  const toolsOf = (conv: ConversationResponse) => conv.turns.at(-1)!.parts.filter((part): part is Extract<ConversationPart, { kind: "tool" }> => part.kind === "tool");
  const initialTools = toolsOf(await read());
  const ref = initialTools[1]!.images![0]!.ref;
  expect(ref).toBe(`opencode:${messageId}:0`);
  const firstImage = await fetch(url("/api/pane/conversation/image", { ref }));
  expect(firstImage.headers.get("cache-control")).toBe("private, no-store");
  expect(Buffer.from(await firstImage.arrayBuffer()).equals(laterImage)).toBe(true);

  db.query("UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?").run(JSON.stringify({
    time: { created: Date.now() }, finish: "tool-calls",
    content: [
      { type: "tool", id: "call_early", name: "read", state: { status: "completed", input: { path: "earlier.png" }, content: [file(earlierImage)] } },
      { type: "tool", id: "call_later", name: "read", state: { status: "completed", input: { path: "later.png" }, content: [file(laterImage)] } },
    ],
  }), Date.now() + 1, messageId);

  expect(toolsOf(await read()).map((tool) => tool.images?.[0]?.ref)).toEqual([`opencode:${messageId}:0`, `opencode:${messageId}:1`]);
  const updatedImage = await fetch(url("/api/pane/conversation/image", { ref }));
  expect(updatedImage.headers.get("cache-control")).toBe("private, no-store");
  expect(Buffer.from(await updatedImage.arrayBuffer()).equals(earlierImage)).toBe(true);
});

it("keeps the terminal for a session the store does not hold", async () => {
  await reportSession("ses_notInTheStore");
  try { expect(await read()).toEqual({ source: "scrollback", turns: [] }); } finally { await reportSession(SESSION); }
  expect((await read()).source).toBe("opencode-transcript");
});

it("greets an OpenCode at its home screen, which reports no session until its first prompt, and then shows that session (#3600)", async () => {
  const recorded = (name: string) => `${readFileSync(join(import.meta.dir, "fixtures", `${name}.txt`), "utf8").trim()}\n`.replaceAll("\n", "\r\n");
  const homeOpencode = join(root, "home-bin", "opencode");
  writeFiles(root, {
    "home-screen.txt": recorded("opencode-home-2.2.2-narrow"),
    "session-screen.txt": recorded("opencode-session-2.2.2"),
    "home-bin/opencode": `#!/bin/sh\nprintf '\\033[?1049h\\033[H'\ncat '${join(root, "home-screen.txt")}'\nread line\nprintf '\\033[2J\\033[H'\ncat '${join(root, "session-screen.txt")}'\nsleep 600\n`,
  });
  chmodSync(homeOpencode, 0o755);
  const drawn = (pane: string, value: string) => herdrRpc("pane.wait_for_output", {
    pane_id: pane, source: "visible", match: { type: "substring", value }, timeout_ms: 10000,
  }, undefined, 12000);
  const { paneId: target } = await startOpencode(null, { program: homeOpencode });
  await drawn(target, "Ask anything");
  const greeting = await read({}, target);
  expect(greeting).toMatchObject({ source: "opencode-transcript", turns: [], cursor: null, screen: true, metadata: { model: null, reasoning_effort: null } });
  expect(greeting.history_id).toStartWith(`unwritten:opencode:${target}:`);
  await herdrRpc("pane.send_text", { pane_id: target, text: "\n" });
  await drawn(target, "esc interrupt");
  expect(await read({}, target)).toMatchObject({ source: "scrollback", turns: [] });
  await reportSession(SESSION, target);
  expect(await read({}, target)).toMatchObject({ source: "opencode-transcript", history_id: `opencode-${SESSION}` });
});

it("counts an OpenCode pane's running subagent, holds the turn that ends meanwhile as BG, and leaves its card when it ends", async () => {
  const PARENT = "ses_contractSubagents";
  const CHILD = "ses_contractChild01";
  for (const column of ["parent_id text", "agent text", "model text"]) db.exec(`ALTER TABLE session_v2 ADD COLUMN ${column}`);
  db.query("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', 'contract', ?, 'Contract', '2.0.32', 0, 0)").run(PARENT, root);
  add("user", { time: { created: Date.now() }, text: "scan it in the background", files: [], agents: [] }, PARENT);
  db.query("INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, agent, time_created, time_updated) VALUES (?, 'global', ?, 'child', ?, 'Scan the repo', '2.0.32', 'explore', ?, ?)").run(CHILD, PARENT, root, Date.now(), Date.now());
  add("user", { time: { created: Date.now() }, text: "You are a subagent spawned by another session.\nscan" }, CHILD);
  const { paneId: target } = await startOpencode(PARENT);
  await withTestServer({ stateDir: join(root, "state-subagents"), opencodeDb: database, openCodeStateDir: join(root, "no-service") }, async (own) => {
    await own.server.statusReady;
    const client = await openWs(own.server.port);
    const statusFrame = (match: (seen: Record<string, unknown>) => boolean, what: string, from = 0) =>
      client.frame((seen) => seen.type === "pane-status" && seen.pane_id === target && match(seen), from, `no frame: ${what}`, 15_000);
    try {
      const started = client.frames.length;
      await reportAgent(target, PARENT, "working");
      await statusFrame((seen) => seen.agent_status === "working", "the turn at work", started);
      await own.fetch("/api/session");
      await statusFrame((seen) => seen.background_tasks === 1, "the running subagent counted", started);
      let from = client.frames.length;
      await reportAgent(target, PARENT, "idle");
      expect(await statusFrame((seen) => seen.background_wait === true, "the turn held on its subagent", from)).toMatchObject({ background_tasks: 1 });
      const { snapshot } = await (await own.fetch("/api/session")).json() as { snapshot: { panes: { pane_id: string; background_tasks?: number; background_wait?: true }[] } };
      expect(snapshot.panes.find((pane) => pane.pane_id === target)).toMatchObject({ background_tasks: 1, background_wait: true });
      const listed = await (await own.fetch(`/api/pane/omo-tasks?pane_id=${encodeURIComponent(target)}`)).json() as { tasks: { id: string; title: string; category: string | null; status: string }[] };
      expect(listed.tasks.map((task) => [task.id, task.title, task.category, task.status])).toEqual([[CHILD, "Scan the repo", "explore", "running"]]);

      from = client.frames.length;
      add("assistant", { time: { created: Date.now(), completed: Date.now() }, finish: "stop", content: [{ type: "text", text: "Three TODOs." }] }, CHILD);
      add("idle", { time: { created: Date.now() }, outcome: "succeeded" }, CHILD);
      add("synthetic", {
        time: { created: Date.now() }, description: "Scan the repo", metadata: { source: "subagent", childID: CHILD, agent: "explore", state: "completed" },
        text: `<subagent sessionID="${CHILD}" state="completed" description="Scan the repo">\nThree TODOs.\n</subagent>`,
      }, PARENT);
      await statusFrame((seen) => seen.background_tasks === 0, "the ended subagent no longer counted", from);
      const ended = await (await own.fetch(`/api/pane/omo-tasks?pane_id=${encodeURIComponent(target)}`)).json() as { tasks: { id: string; status: string }[] };
      expect(ended.tasks.map((task) => [task.id, task.status])).toEqual([[CHILD, "completed"]]);
      const response = await own.fetch(`/api/pane/conversation?${new URLSearchParams({ pane_id: target })}`);
      expect(response.status).toBe(200);
      const conversation = await response.json() as ConversationResponse;
      expect(conversation.turns.at(-1)?.parts).toEqual([{ kind: "task_result", tasks: [expect.objectContaining({ id: CHILD, title: "Scan the repo", agent: "explore", status: "completed", result: "Three TODOs." })] }]);
    } finally { client.close(); }
  });
}, 60_000);

describe("OpenCode v2 native service", () => {
  const NATIVE_SESSION = "ses_contractNative01";
  const nativeRoot = join(root, "native");
  const standIn = join(nativeRoot, "bin", "opencode");
  const typedLog = join(nativeRoot, "typed.log");
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let info: Record<string, unknown> = {};
  let fake: ReturnType<typeof Bun.serve>;
  let nativePane: string;
  let connected = Promise.withResolvers<void>();
  let duringLookup: (() => Promise<void>) | undefined;
  let onTyped: ((chunk: string, start: number, at: number) => void) | undefined;
  const typedWaiters = new Set<() => void>();
  let withholdLookups = false;
  let hangAll = false;
  let onHungRequest: (() => void) | undefined;
  const extraSessions = new Set<string>();
  const withheld = new Set<() => void>();
  let eventMode: "ok" | "slow" | "absent" | "error" = "ok";
  const requestsAt: number[] = [];
  const typed = (): string => existsSync(typedLog) ? readFileSync(typedLog, "latin1") : "";
  let clock = 0;

  const resetNative = () => { closeOpenCodeNative(); forgetOpenCodeService(); };
  const releaseWithheld = () => { for (const release of withheld) release(); withheld.clear(); };
  const push = (type: string, data: Record<string, unknown>): number => {
    clock = Math.max(clock + 10, Date.now());
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ id: `evt_${type}_${clock}`, created: clock, type, data })}\n\n`);
    for (const stream of streams) stream.enqueue(bytes);
    return clock;
  };
  const catalog = async (base: SlashCommand[]): Promise<SlashCommand[]> =>
    mergeCatalogSources("opencode", (await paneContext(nativePane)).pane, nativeRoot, base);
  const browserCatalog = async (): Promise<void> => {
    const { commands } = await (await fetch(`http://127.0.0.1:${server.port}/api/pane/commands?pane_id=${encodeURIComponent(nativePane)}`)).json() as { commands: SlashCommand[] };
    expect(commands.find((row) => row.name === "effect")?.provenance).toEqual({ transport: "native", verified: true });
  };
  const reportState = (state: string) => reportAgent(nativePane, NATIVE_SESSION, state);
  const untilStatus = (status: string, ...or: string[]) => pollUntil(
    async () => [status, ...or].includes((await sessionSnapshot()).panes.find((pane) => pane.pane_id === nativePane)?.agent_status ?? ""),
    () => `the pane did not report ${[status, ...or].join(" or ")}`,
  );
  const switchSessionDuringLookup = () => {
    const switched = Promise.withResolvers<void>();
    duringLookup = async () => { await reportSession("ses_contractReplacement", nativePane); switched.resolve(); };
    return switched.promise;
  };
  const typedSince = (before: number): Promise<string> => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { typedWaiters.delete(check); reject(new Error(`typed: ${JSON.stringify(typed().slice(before))}`)); }, 5_000);
    const check = () => {
      const text = typed().slice(before);
      if (!text.endsWith("\r")) return;
      clearTimeout(timeout);
      typedWaiters.delete(check);
      resolve(text);
    };
    typedWaiters.add(check);
    check();
  });
  const closedPrompt = async (): Promise<void> => {
    await herdrRpc("pane.send_text", { pane_id: nativePane, text: "\u000c" });
    await pollUntil(
      async () => typed().endsWith("\u000c") && !skillRowSelected((await paneRead({ paneId: nativePane, source: "visible", format: "ansi" })).text, "effect"),
      () => "the stand-in's closed prompt was not drawn",
      5_000,
      25,
    );
  };
  const prepareQueued = async (client: Awaited<ReturnType<typeof openWs>>, waitType: "pty-data" | "input-ready" = "pty-data") => {
    await client.attach(nativePane, waitType);
    await reportState("working");
    await untilStatus("working");
    await browserCatalog();
  };
  const scanned: SlashCommand[] = [
    { name: "review", description: "review", source: "builtin", provenance: { transport: "static", verified: false } },
    { name: "effect", description: "scanned", source: "skill", trigger: "@", provenance: { transport: "scan", verified: false } },
  ];

  beforeAll(async () => {
    const recorded = (name: string) => readFileSync(join(import.meta.dir, "fixtures", `opencode-autocomplete-2.0.32-ansi-narrow-${name}.ansi`), "utf8").replace(/\n/g, "\r\n");
    writeFiles(nativeRoot, {
      ".opencode/skills/effect/SKILL.md": "---\nname: effect\ndescription: Apply Effect\n---\nUse Effect.\n",
      "screen.txt": recorded("first-selected"),
      "accepted.txt": recorded("accepted"),
      "closed.txt": recorded("closed"),
      "bin/opencode": `#!${process.execPath}
const { appendFileSync, readFileSync, statSync } = require("node:fs");
let typed = "";
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  const at = performance.timeOrigin + performance.now();
  appendFileSync(${JSON.stringify(typedLog)}, chunk);
  const start = statSync(${JSON.stringify(typedLog)}).size - chunk.length;
  fetch(readFileSync(${JSON.stringify(join(nativeRoot, "fake.url"))}, "utf8") + "/test/typed", { method: "POST", headers: { "x-typed-start": String(start), "x-typed-at": String(at) }, body: chunk }).catch(() => {});
  const before = typed;
  typed += chunk.toString("latin1");
  if (!before.endsWith("@effect") && typed.endsWith("@effect")) process.stdout.write("\\u001b[2J\\u001b[H" + readFileSync(${JSON.stringify(join(nativeRoot, "screen.txt"))}, "utf8"));
  if (before.endsWith("@effect") && typed.endsWith("@effect\\t")) process.stdout.write("\\u001b[2J\\u001b[H" + readFileSync(${JSON.stringify(join(nativeRoot, "accepted.txt"))}, "utf8"));
  if (chunk.toString("latin1") === "\\u000c") process.stdout.write("\\u001b[2J\\u001b[H" + readFileSync(${JSON.stringify(join(nativeRoot, "closed.txt"))}, "utf8"));
});
`,
    });
    chmodSync(standIn, 0o755);
    fake = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(request) {
        const u = new URL(request.url);
        if (u.pathname === "/api/info") return Response.json(info);
        if (u.pathname === "/test/typed") return request.text().then((chunk) => {
          onTyped?.(chunk, Number(request.headers.get("x-typed-start")), Number(request.headers.get("x-typed-at")));
          for (const wake of typedWaiters) wake();
          return new Response(null, { status: 204 });
        });
        requestsAt.push(performance.timeOrigin + performance.now());
        if (u.pathname === "/api/event" && eventMode === "slow") return new Promise<Response>((resolve) => withheld.add(() => resolve(new Response(null, { status: 503 }))));
        if (u.pathname === "/api/event" && eventMode !== "ok") return new Response(null, { status: eventMode === "absent" ? 404 : 503 });
        if (hangAll && u.pathname !== "/api/info") {
          onHungRequest?.();
          return new Promise<Response>((resolve) => withheld.add(() => resolve(new Response(null, { status: 503 }))));
        }
        const held = decodeURIComponent(u.pathname.split("/").at(-1) ?? "");
        if (u.pathname.startsWith("/api/session/") && extraSessions.has(held)) return Response.json({ data: { id: held } });
        if (u.pathname === `/api/session/${NATIVE_SESSION}` && withholdLookups) {
          return new Promise<Response>((resolve) => withheld.add(() => resolve(Response.json({ data: { id: NATIVE_SESSION } }))));
        }
        if (u.pathname === `/api/session/${NATIVE_SESSION}`) {
          const gate = duringLookup;
          duringLookup = undefined;
          return (gate ? gate() : Promise.resolve()).then(() => Response.json({ data: { id: NATIVE_SESSION } }));
        }
        const directory = u.searchParams.get("location[directory]");
        if (u.pathname === "/api/command") return Response.json({ location: { directory }, data: [{ name: "review", description: "review changes" }, { name: "shipit", description: "Ship the change" }] });
        if (u.pathname === "/api/skill") return Response.json({ location: { directory }, data: [{ id: "effect", name: "effect", description: "Apply Effect", path: join(nativeRoot, ".opencode", "skills", "effect", "SKILL.md"), content: "Use Effect." }] });
        if (u.pathname === "/api/event") {
          let mine: ReadableStreamDefaultController<Uint8Array>;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) { mine = controller; streams.add(controller); connected.resolve(); controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n")); },
            cancel() { streams.delete(mine); },
          }), { headers: { "content-type": "text/event-stream" } });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    info = { version: "2.0.32", pid: process.pid, urls: [fake.url.origin], paths: { tmp: nativeRoot } };
    writeFiles(nativeRoot, {
      "fake.url": fake.url.origin,
      "service.json": JSON.stringify({ url: fake.url.origin, pid: process.pid, password: "native-secret", version: "2.0.32" }),
    });
    openCodeServiceOptions.stateDir = nativeRoot;
    nativePane = (await startOpencode(NATIVE_SESSION, { program: standIn, cwd: nativeRoot, label: "ovis-test-opencode-native", exec: true })).paneId;
  });

  afterAll(() => {
    closeOpenCodeNative();
    for (const stream of streams) stream.close();
    fake?.stop(true);
    delete openCodeServiceOptions.stateDir;
    forgetOpenCodeService();
  });

  it("replaces the scanned skills with the service's own rows, keeping builtins", async () => {
    const rows = await catalog(scanned);
    expect(rows.find((row) => row.name === "effect")).toMatchObject({ source: "skill", trigger: "@", description: "Apply Effect", provenance: { transport: "native", verified: true } });
    expect(rows.find((row) => row.name === "shipit")).toMatchObject({ provenance: { transport: "native", verified: true } });
    expect(rows.filter((row) => row.name === "review")).toEqual([scanned[0]!]);
  });

  it("ignores a service.json whose pid is not the process answering, and keeps the scanned rows", async () => {
    info = { ...info, pid: process.pid + 1 };
    resetNative();
    try { expect(await catalog(scanned)).toEqual(scanned); } finally { info = { ...info, pid: process.pid }; forgetOpenCodeService(); }
  });

  it("types @effect through the autocomplete once, and settles the send from the session's native events", async () => {
    const client = await openWs();
    try {
      connected = Promise.withResolvers<void>();
      expect(await client.submit(1, nativePane, "@effect apply it")).toMatchObject({ ok: true });
      await pollUntil(() => existsSync(typedLog) && typed().endsWith("\r"), () => `typed: ${existsSync(typedLog) ? JSON.stringify(typed()) : "nothing"}`);
      expect(typed()).toBe("@effect\t\u001b[200~apply it\u001b[201~\r");
      expect((await outcomesAt(server.port, nativePane)).map((outcome) => outcome.state)).toEqual(["accepted"]);
      await connected.promise;
      const item = (text: string, skills: string[]) => ({ type: "user", payload: { text, skills: skills.map((id) => ({ id, name: id, mention: { start: 0, end: id.length + 1, text: `@${id}` }, text: "Use Effect." })) }, delivery: "steer" });
      for (const [type, data] of [
        ["session.inbox.enqueued", { sessionID: "ses_other", inboxID: "msg_a", item: item("@effect apply it", ["effect"]) }],
        ["session.inbox.delivered", { sessionID: "ses_other", inboxID: "msg_a" }],
        ["session.execution.succeeded", { sessionID: "ses_other" }],
        ["session.inbox.enqueued", { sessionID: NATIVE_SESSION, inboxID: "msg_b", item: item("@effect apply it", []) }],
        ["session.inbox.enqueued", { sessionID: NATIVE_SESSION, inboxID: "msg_c", item: item("something else", ["effect"]) }],
        ["session.inbox.delivered", { sessionID: NATIVE_SESSION, inboxID: "msg_b" }],
        ["session.inbox.delivered", { sessionID: NATIVE_SESSION, inboxID: "msg_c" }],
        ["session.inbox.enqueued", { sessionID: NATIVE_SESSION, inboxID: "msg_e", item: item("@effect apply it", ["effect", "other"]) }],
        ["session.inbox.delivered", { sessionID: NATIVE_SESSION, inboxID: "msg_e" }],
        ["session.execution.succeeded", { sessionID: NATIVE_SESSION }],
        ["session.inbox.enqueued", { sessionID: NATIVE_SESSION, inboxID: "msg_f", item: item("@effect  apply it", ["effect"]) }],
        ["session.inbox.delivered", { sessionID: NATIVE_SESSION, inboxID: "msg_f" }],
        ["session.execution.succeeded", { sessionID: NATIVE_SESSION }],
        ["session.execution.started", { sessionID: NATIVE_SESSION }],
        ["session.inbox.enqueued", { sessionID: NATIVE_SESSION, inboxID: "msg_d", item: item("@effect apply it", ["effect"]) }],
        ["session.execution.succeeded", { sessionID: NATIVE_SESSION }],
        ["session.inbox.delivered", { sessionID: NATIVE_SESSION, inboxID: "msg_d" }],
        ["session.execution.started", { sessionID: NATIVE_SESSION }],
      ] as const) push(type, data as Record<string, unknown>);
      const settled = push("session.execution.succeeded", { sessionID: NATIVE_SESSION });
      const observed = await pollUntil(async () => {
        const [outcome] = await outcomesAt(server.port, nativePane);
        return outcome?.state === "result-observed" ? outcome : false;
      }, () => "outcome did not reach result-observed");
      expect(observed.evidence).toEqual([{ kind: "native", at: new Date(settled).toISOString() }]);
    } finally { client.close(); }
  });

  it("queues @effect while the pane works, and types it through the autocomplete once when the pane is ready", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      await prepareQueued(client);
      const completed = typedSince(before);
      expect(await client.submit(2, nativePane, "@effect apply it", { delivery: "queue" })).toMatchObject({ ok: true, pending: { state: "queued" } });
      expect(typed().length).toBe(before);
      await reportState("idle");
      const delivered = await client.frame((message) => message.type === "pending-messages" && Array.isArray(message.removed) && message.removed.length > 0);
      expect(JSON.stringify(delivered.removed)).not.toContain("error");
      expect(await completed).toBe("@effect\t\u001b[200~apply it\u001b[201~\r");
    } finally { client.close(); }
  });

  it("pastes a queued agent-only message whole when the pane is ready, its @effect left as text", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      await prepareQueued(client);
      const completed = typedSince(before);
      expect(await client.submit(5, nativePane, "@effect apply it", { delivery: "queue", agent_only: true })).toMatchObject({ ok: true, pending: { state: "queued" } });
      await reportState("idle");
      await client.frame((message) => message.type === "pending-messages" && Array.isArray(message.removed) && message.removed.length > 0);
      expect(await completed).toBe("\u001b[200~@effect apply it\u001b[201~\r");
    } finally { client.close(); }
  });

  it("pastes an agent-only message queued while the pane is ready at once, its @effect left as text", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      await client.attach(nativePane);
      await reportState("working");
      await untilStatus("working");
      await reportState("idle");
      await untilStatus("idle", "done");
      await browserCatalog();
      const completed = typedSince(before);
      expect(await client.submit(6, nativePane, "@effect apply it", { delivery: "queue", agent_only: true })).toMatchObject({ ok: true });
      expect(await completed).toBe("\u001b[200~@effect apply it\u001b[201~\r");
    } finally { client.close(); }
  });

  it("types nothing when the pane's session changes while an immediate send waits on the service", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      await browserCatalog();
      const switched = switchSessionDuringLookup();
      const answer = await client.submit(3, nativePane, "@effect apply it");
      await switched;
      expect(answer).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(typed().slice(before)).toBe("");
    } finally { duringLookup = undefined; client.close(); await reportSession(NATIVE_SESSION, nativePane); }
  });

  it("types nothing when the pane's session changes while a queued send waits on the service", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      await prepareQueued(client);
      expect(await client.submit(4, nativePane, "@effect apply it", { delivery: "queue" })).toMatchObject({ ok: true, pending: { state: "queued" } });
      const switched = switchSessionDuringLookup();
      const from = client.frames.length;
      await reportState("idle");
      await switched;
      const ended = await client.frame((message) => message.type === "pending-messages"
        && ((Array.isArray(message.removed) && message.removed.length > 0)
          || (Array.isArray(message.messages) && (message.messages as { state: string }[]).some((item) => item.state === "held" || item.state === "uncertain"))), from);
      expect(JSON.stringify(ended)).toContain("pending_target_changed");
      expect(typed().slice(before)).toBe("");
    } finally { duringLookup = undefined; client.close(); await reportSession(NATIVE_SESSION, nativePane); }
  });

  it("settles a send whose own message arrives before anything after its Enter can run", async () => {
    const client = await openWs();
    let settled = 0;
    let started = false;
    onTyped = (chunk) => {
      if (!started) { started = true; withholdLookups = true; }
      if (!chunk.includes("\r") || settled) return;
      const item = { type: "user", payload: { text: "@effect barrier check", skills: [{ id: "effect", name: "effect", mention: { start: 0, end: 7, text: "@effect" }, text: "Use Effect." }] }, delivery: "steer" };
      push("session.inbox.enqueued", { sessionID: NATIVE_SESSION, inboxID: "msg_barrier", item });
      push("session.execution.started", { sessionID: NATIVE_SESSION });
      push("session.inbox.delivered", { sessionID: NATIVE_SESSION, inboxID: "msg_barrier" });
      settled = push("session.execution.succeeded", { sessionID: NATIVE_SESSION });
    };
    try {
      await browserCatalog();
      expect(await client.submit(6, nativePane, "@effect barrier check")).toMatchObject({ ok: true });
      const observed = await pollUntil(async () => {
        const current = (await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect barrier check");
        return current?.state === "result-observed" ? current : false;
      }, () => `outcome did not settle (events pushed: ${settled !== 0})`);
      expect(observed.evidence).toEqual([{ kind: "native", at: new Date(settled).toISOString() }]);
    } finally { onTyped = undefined; withholdLookups = false; releaseWithheld(); client.close(); }
  });

  it("delivers a queued message completely when Tab leaves the skill unconfirmed", async () => {
    const acceptedPath = join(nativeRoot, "accepted.txt");
    const accepted = readFileSync(acceptedPath, "utf8");
    const client = await openWs();
    const before = typed().length;
    try {
      writeFileSync(acceptedPath, readFileSync(join(nativeRoot, "screen.txt"), "utf8"));
      await client.attach(nativePane, "input-ready");
      await reportState("working");
      await browserCatalog();
      expect(await client.submit(1494, nativePane, "@effect fallback", { delivery: "queue" })).toMatchObject({ ok: true, pending: { state: "queued" } });
      const settled = client.frame((message) => message.type === "pending-messages" && (
        Array.isArray(message.removed) && message.removed.length > 0
        || Array.isArray(message.messages) && message.messages.some((entry) => entry.state === "uncertain" || entry.state === "held")));
      await reportState("idle");
      expect(await settled).toMatchObject({ removed: [{ outcome: "sent" }] });
      expect(await typedSince(before)).toBe("@effect\t\u001b[200~ fallback\u001b[201~\r");
      expect((await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect fallback")).toMatchObject({ state: "terminal-required", unattached_skills: ["effect"] });
    } finally { writeFileSync(acceptedPath, accepted); client.close(); await reportState("idle"); }
  });

  it.each(["immediate", "queue"] as const)("refuses a confirmed Tab agent switch during %s delivery without Enter", async (delivery) => {
    const [selectedPath, acceptedPath] = [join(nativeRoot, "screen.txt"), join(nativeRoot, "accepted.txt")];
    const [selected, accepted] = [readFileSync(selectedPath, "utf8"), readFileSync(acceptedPath, "utf8")];
    const client = await openWs();
    await closedPrompt();
    const before = typed().length;
    let uncertainId: string | undefined;
    try {
      await browserCatalog();
      writeFileSync(selectedPath, selected.replace("MiniMax", "Build · MiniMax"));
      writeFileSync(acceptedPath, accepted.replace("MiniMax", "Plan · MiniMax"));
      if (delivery === "queue") {
        await client.attach(nativePane, "input-ready");
        const working = client.frame((message) => message.type === "pane-status" && message.pane_id === nativePane && message.agent_status === "working");
        await reportState("working");
        await working;
      }
      const submitted = client.submit(1493, nativePane, "@effect switched agent", delivery === "queue" ? { delivery } : {});
      if (delivery === "queue") {
        expect(await submitted).toMatchObject({ ok: true, pending: { state: "queued" } });
        const refused = client.frame((message) => message.type === "pending-messages" && Array.isArray(message.messages)
          && message.messages.some((entry) => entry.state === "uncertain" && entry.error?.code === "submit_changed"));
        await reportState("idle");
        const item = ((await refused).messages as Array<{ id: string; state: string; error?: { code: string; message: string } }>).find((entry) => entry.state === "uncertain");
        uncertainId = item?.id;
        expect(item?.error).toMatchObject({ code: "submit_changed" });
        expect(item?.error?.message).toContain(JSON.stringify("Build"));
        expect(item?.error?.message).toContain(JSON.stringify("Plan"));
      } else {
        const result = await submitted;
        expect(result).toMatchObject({ ok: false, code: "submit_changed" });
        expect(result.message).toEqual(expect.stringContaining(JSON.stringify("Build")));
        expect(result.message).toEqual(expect.stringContaining(JSON.stringify("Plan")));
      }
      expect(typed().slice(before)).toBe("@effect\t");
      expect((await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect switched agent")).toBeUndefined();
    } finally {
      writeFileSync(selectedPath, selected);
      writeFileSync(acceptedPath, accepted);
      if (uncertainId) {
        const discarded = client.frame((message) => message.type === "pending-result" && message.id === 1495);
        client.send({ type: "pending-action", id: 1495, pane_id: nativePane, pending_id: uncertainId, action: "discard" });
        expect(await discarded).toMatchObject({ ok: true });
      }
      client.close();
      await reportState("idle");
    }
  });

  it("attaches @effect and records the send after the pane's OpenCode session changed, with no catalog request since", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      await browserCatalog();
      extraSessions.add("ses_contractNative02");
      await reportSession("ses_contractNative02", nativePane);
      expect(await client.submit(7, nativePane, "@effect after switch")).toMatchObject({ ok: true });
      expect(await typedSince(before)).toBe("@effect\t\u001b[200~after switch\u001b[201~\r");
      const outcome = (await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect after switch");
      expect(outcome?.state).toBe("accepted");
      expect(outcome?.note).toBeUndefined();
    } finally { client.close(); await reportSession(NATIVE_SESSION, nativePane); }
  });

  it("attaches @effect and records the send on a fresh server that never served a catalog", async () => {
    extraSessions.add("ses_contractFresh01");
    const { paneId: freshPane } = await startOpencode("ses_contractFresh01", { program: standIn, cwd: nativeRoot, label: "ovis-test-opencode-native-fresh", exec: true });
    await withTestServer({ stateDir: join(root, "state-fresh") }, async (fresh) => {
      const client = await openWs(fresh.server.port);
      const before = typed().length;
      try {
        expect(await client.submit(8, freshPane, "@effect fresh start")).toMatchObject({ ok: true });
        expect(await typedSince(before)).toBe("@effect\t\u001b[200~fresh start\u001b[201~\r");
        expect((await outcomesAt(fresh.server.port, freshPane)).find((entry) => entry.text === "@effect fresh start")?.state).toBe("accepted");
      } finally { client.close(); }
    });
  });

  it("types within the attach budget without inventing a skill record when a cold service hangs", async () => {
    const client = await openWs();
    const before = typed().length;
    const first = Promise.withResolvers<boolean>();
    const hung = Promise.withResolvers<void>();
    const budget = Promise.withResolvers<() => void>();
    let expired = false;
    const realSetTimeout = globalThis.setTimeout;
    const realTimeout = AbortSignal.timeout;
    const deadline = Promise.withResolvers<never>();
    const deadlineTimer = realSetTimeout(() => deadline.reject(new Error("OpenCode attach budget or hung request was not observed")), 10_000);
    const ready = Promise.race([Promise.all([budget.promise, hung.promise]), deadline.promise]);
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((...[callback, delay, ...args]: Parameters<typeof setTimeout>) => {
      if (delay !== CATALOG_SOURCE_BUDGET_MS) return realSetTimeout(callback, delay, ...args);
      const handle = realSetTimeout(callback, delay, ...args);
      clearTimeout(handle);
      budget.resolve(() => { expired = true; callback(...args); });
      return handle;
    }, realSetTimeout));
    const httpTimeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === OPENCODE_HTTP_TIMEOUT_MS ? new AbortController().signal : realTimeout(ms));
    try {
      resetNative();
      extraSessions.add("ses_contractHang01");
      await reportSession("ses_contractHang01", nativePane);
      hangAll = true;
      onHungRequest = () => hung.resolve();
      onTyped = (_chunk, start) => { if (start === before) first.resolve(expired); };
      const submitted = client.submit(9, nativePane, "@effect while hung");
      const [expire] = await ready;
      expect(typed().length).toBe(before);
      expire();
      timers.mockRestore();
      httpTimeout.mockRestore();
      expect(await submitted).toMatchObject({ ok: true });
      expect(await Promise.race([first.promise, deadline.promise])).toBe(true);
      const sent = await typedSince(before);
      expect(sent.startsWith("@effect\t")).toBe(false);
      expect(sent).toContain("@effect while hung");
      expect((await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect while hung")).toBeUndefined();
    } finally {
      clearTimeout(deadlineTimer);
      timers.mockRestore();
      httpTimeout.mockRestore();
      hangAll = false;
      onHungRequest = undefined;
      onTyped = undefined;
      releaseWithheld();
      client.close();
      await reportSession(NATIVE_SESSION, nativePane);
      resetNative();
    }
  });

  it("reads only its own server's OpenCode state, never the default one, for the list, a cold send and its watch", async () => {
    let defaultAsked = 0;
    const decoy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { defaultAsked++; return Response.json({ version: "2.0.32", pid: process.pid }); } });
    try {
      await withTempDir("ovis-opencode-default-state-", async (xdg) => {
        writeFiles(xdg, { "opencode/service.json": JSON.stringify({ url: decoy.url.origin, pid: process.pid, password: "decoy", version: "2.0.32" }) });
        await withEnv({ XDG_STATE_HOME: xdg }, async () => {
          delete openCodeServiceOptions.stateDir;
          resetNative();
          try {
            await withTestServer({ stateDir: join(root, "state-own"), openCodeStateDir: nativeRoot }, async (own) => {
              const client = await openWs(own.server.port);
              const before = typed().length;
              try {
                extraSessions.add("ses_contractOwnState01");
                await reportSession("ses_contractOwnState01", nativePane);
                const listed = await (await own.fetch(`/api/pane/commands?pane_id=${encodeURIComponent(nativePane)}`)).json() as { commands: SlashCommand[] };
                expect(listed.commands.find((row) => row.name === "shipit")?.provenance?.transport).toBe("native");
                extraSessions.add("ses_contractOwnState02");
                await reportSession("ses_contractOwnState02", nativePane);
                expect(await client.submit(11, nativePane, "@effect from own state")).toMatchObject({ ok: true });
                expect(await typedSince(before)).toBe("@effect\t\u001b[200~from own state\u001b[201~\r");
                expect((await outcomesAt(own.server.port, nativePane)).find((entry) => entry.text === "@effect from own state")?.state).toBe("accepted");
                expect(defaultAsked).toBe(0);
              } finally { client.close(); }
            });
          } finally { openCodeServiceOptions.stateDir = nativeRoot; resetNative(); await reportSession(NATIVE_SESSION, nativePane); }
        });
      });
    } finally { decoy.stop(true); }
  });

  it("reads a cold @ send by the v1 rule when the running v2 service says the pane's session is not its own", async () => {
    const client = await openWs();
    const before = typed().length;
    try {
      resetNative();
      await reportSession("ses_contractNotHeld01", nativePane);
      expect(await client.submit(12, nativePane, "@effect not this service")).toMatchObject({ ok: true });
      expect((await typedSince(before)).startsWith("@effect\t")).toBe(false);
      expect((await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect not this service")).toBeUndefined();
    } finally { client.close(); await reportSession(NATIVE_SESSION, nativePane); resetNative(); }
  });

  it("answers the catalog and a cold @ send without opening an opencode.json that is a FIFO", async () => {
    const fifo = join(nativeRoot, "opencode.json");
    expect(await Bun.spawn(["mkfifo", fifo]).exited).toBe(0);
    const text = crypto.randomUUID();
    const writer = Bun.spawn(["sh", "-c", 'echo ready; printf %s "$2" > "$1"', "sh", fifo, text], { stdout: "pipe" });
    expect(new TextDecoder().decode((await writer.stdout.getReader().read()).value)).toBe("ready\n");
    for (const until = Date.now() + 5_000; existsSync(`/proc/${writer.pid}/stat`);) {
      const stat = readFileSync(`/proc/${writer.pid}/stat`, "utf8");
      if (stat.charAt(stat.lastIndexOf(") ") + 2) === "S") break;
      if (Date.now() > until) throw new Error("the FIFO's writer never waited in its open");
      await new Promise((resolve) => setImmediate(resolve));
    }
    const client = await openWs();
    const before = typed().length;
    try {
      expect((await fetch(`http://127.0.0.1:${server.port}/api/pane/commands?pane_id=${encodeURIComponent(nativePane)}`)).status).toBe(200);
      resetNative();
      extraSessions.add("ses_contractFifo01");
      await reportSession("ses_contractFifo01", nativePane);
      hangAll = true;
      expect(await client.submit(10, nativePane, "@effect past the fifo")).toMatchObject({ ok: true });
      expect(await typedSince(before)).toContain("@effect past the fifo");
      expect((await outcomesAt(server.port, nativePane)).find((entry) => entry.text === "@effect past the fifo")).toBeUndefined();
      const fd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        await writer.exited;
        const handed = Buffer.alloc(text.length + 1);
        expect(handed.subarray(0, readSync(fd, handed)).toString()).toBe(text);
      } finally { closeSync(fd); }
    } finally {
      writer.kill();
      rmSync(fifo, { force: true });
      hangAll = false;
      releaseWithheld();
      client.close();
      await reportSession(NATIVE_SESSION, nativePane);
      resetNative();
    }
  });

  it("never waits on the event stream before the first key, in all three delivery paths", async () => {
    const client = await openWs();
    const gaps: Record<string, number> = {};
    let id = 100;
    try {
      await client.attach(nativePane);
      for (const mode of ["slow", "absent", "error"] as const) {
        for (const path of ["immediate", "queued", "prompt"] as const) {
          resetNative();
          eventMode = mode;
          const typedFirst = Promise.withResolvers<number>();
          const text = path === "prompt" ? `/review ${mode}` : `@effect ${path} ${mode}`;
          const request = ++id;
          if (path === "queued") { await reportState("working"); await untilStatus("working"); }
          const before = typed().length;
          let since = performance.timeOrigin + performance.now();
          requestsAt.length = 0;
          onTyped = (_chunk, start, at) => {
            if (start === before) typedFirst.resolve(at - Math.max(since, ...requestsAt.filter((requestAt) => requestAt <= at)));
          };
          const completed = typedSince(before);
          const answer = await client.submit(request, nativePane, text, path === "queued" ? { delivery: "queue" } : {});
          expect(answer).toMatchObject({ ok: true });
          if (path === "queued") { since = performance.timeOrigin + performance.now(); await reportState("idle"); }
          gaps[`${path}/${mode}`] = Math.round(await typedFirst.promise);
          await completed;
          if (path === "queued") await client.frame((message) => message.type === "pending-messages"
            && Array.isArray(message.removed) && message.removed.some((item) => item.id === (answer.pending as { id: string }).id));
          onTyped = undefined;
          releaseWithheld();
        }
      }
      console.log(`first-key gaps (ms): ${JSON.stringify(gaps)}`);
      expect(Object.entries(gaps).filter(([, gap]) => gap >= 1_000)).toEqual([]);
    } finally { eventMode = "ok"; onTyped = undefined; releaseWithheld(); client.close(); }
  }, 90_000);

  it("closes the shared stream when its last verified pane ends or stops being OpenCode", async () => {
    const lifecycleRoot = join(nativeRoot, "lifecycle");
    const sleeper = join(lifecycleRoot, "bin", "opencode");
    const leaver = join(lifecycleRoot, "leaving", "opencode");
    const leave = join(lifecycleRoot, "leave.fifo");
    writeFiles(lifecycleRoot, { "bin/opencode": "#!/bin/sh\nsleep 600\n", "leaving/opencode": `#!/bin/sh\nread _ < '${leave}'\n` });
    chmodSync(sleeper, 0o755);
    chmodSync(leaver, 0o755);
    expect(await Bun.spawn(["mkfifo", leave]).exited).toBe(0);
    let opened = Promise.withResolvers<void>();
    let closed = Promise.withResolvers<void>();
    const sessions = new Set(["ses_lifecycleEnd", "ses_lifecycleAgent", "ses_lifecycleHandover"]);
    const second = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch(request) {
      const u = new URL(request.url);
      if (u.pathname === "/api/info") return Response.json({ version: "2.0.32", pid: process.pid, urls: [], paths: { tmp: lifecycleRoot } });
      const session = decodeURIComponent(u.pathname.split("/").at(-1) ?? "");
      if (u.pathname.startsWith("/api/session/") && sessions.has(session)) return Response.json({ data: { id: session } });
      const directory = u.searchParams.get("location[directory]");
      if (u.pathname === "/api/command") return Response.json({ location: { directory }, data: [] });
      if (u.pathname === "/api/skill") return Response.json({ location: { directory }, data: [{ id: "effect", name: "effect", path: "/builtin/effect.md", content: "x" }] });
      if (u.pathname === "/api/event") {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n")); opened.resolve(); },
          cancel() { closed.resolve(); },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(null, { status: 404 });
    } });
    writeFileSync(join(lifecycleRoot, "service.json"), JSON.stringify({ url: second.url.origin, pid: process.pid, password: "lifecycle", version: "2.0.32" }));
    const within = <T>(promise: Promise<T>, what: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen (native ${JSON.stringify(openCodeNativeState())})`)), 15_000); })]).finally(() => clearTimeout(timer));
    };
    const started: string[] = [];
    const startPane = (session: string, program = sleeper) => startOpencode(session, { program, cwd: lifecycleRoot, label: `ovis-test-opencode-${session}`, track: started });
    const verify = async (pane: string) => {
      const rows = await mergeCatalogSources("opencode", (await paneContext(pane)).pane, lifecycleRoot, []);
      expect(rows.some((row) => row.name === "effect" && row.provenance?.transport === "native")).toBe(true);
    };
    resetNative();
    openCodeServiceOptions.stateDir = lifecycleRoot;
    let leaving: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const ending = await startPane("ses_lifecycleEnd");
      await verify(ending.paneId);
      await within(opened.promise, "the stream opening for the first pane");
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [ending.paneId] });
      await workspaceClose(ending.workspaceId);
      await within(closed.promise, "the stream closing after the last verified pane ended");
      expect(openCodeNativeState()).toEqual({ stream: false, panes: [] });

      [opened, closed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const changing = await startPane("ses_lifecycleAgent", leaver);
      await verify(changing.paneId);
      await within(opened.promise, "the stream opening for the second pane");
      leaving = Bun.spawn(["sh", "-c", `printf '\\n' > '${leave}'`]);
      await within(leaving.exited, "the stand-in OpenCode being told to leave");
      await within(closed.promise, "the stream closing after the last verified pane stopped being OpenCode");
      expect(openCodeNativeState()).toEqual({ stream: false, panes: [] });

      [opened, closed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const handed = await startPane("ses_lifecycleHandover");
      await verify(handed.paneId);
      await within(opened.promise, "the stream opening for the handed-over pane");
      const replaced = server;
      server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), opencodeDb: database });
      await server.statusReady;
      replaced.stop();
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [handed.paneId] });
      await workspaceClose(handed.workspaceId);
      await within(closed.promise, "the stream closing after the replacement collector saw the pane close");
      expect(openCodeNativeState()).toEqual({ stream: false, panes: [] });
    } finally {
      for (const workspaceId of started) await workspaceClose(workspaceId).catch(() => {});
      leaving?.kill();
      rmSync(leave, { force: true });
      closeOpenCodeNative();
      second.stop(true);
      openCodeServiceOptions.stateDir = nativeRoot;
      forgetOpenCodeService();
    }
  }, 60_000);
});
