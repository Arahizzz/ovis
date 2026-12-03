import { afterAll, beforeAll, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { herdrRpc, paneRead, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import type { ConversationResponse } from "../shared/protocol.ts";
import rolloutHeaders from "./fixtures/codex-rollout-headers.json";

const root = mkdtempSync(join(tmpdir(), "ovis-codex-binding-"));
const codexHome = join(root, "codex"), codexBin = join(root, "bin", "codex"), dbPath = join(codexHome, "state_5.sqlite");
const threads = {
  resumed: "01a0c7a1-56d9-7e20-9f08-f7a2d973bc01", matched: "01a0c7a1-56d9-7e20-9f08-f7a2d973bc02",
  other: "01a0c7a1-56d9-7e20-9f08-f7a2d973bc03", fresh: "01a0c7a1-56d9-7e20-9f08-f7a2d973bc04",
  hinted: "01a0c7a1-56d9-7e20-9f08-f7a2d973bc05", short: "01a0c7a1-56d9-7e20-9f08-f7a2d973bc06",
};
const shortAnswers = ["세 사진을 확인하고 한 장으로 합칠게요. 이미지 편집을 위해 imagegen 스킬을 사용할게요.", "세 화면이 모두 보이도록, 올려주신 순서대로 가로로 나란히 배치할게요."];
const answers = {
  resumed: "The resumed thread answers from its own rollout, found by the id on the command line without any screen match.",
  matched: "The matched thread was recognised on screen once, and stays bound while tool output scrolls its answer away.",
  other: "Another pane in the same repository started this thread later, and it is that pane's own conversation entirely.",
  fresh: "A third Codex pane started this fresh thread in the repository, and only the pane that typed its question owns it.",
  hinted: "Only herdr names this thread for its pane, and nothing on that pane's screen or in any other pane contradicts it.",
};
const workspaces: string[] = [];
let server: ReturnType<typeof createServer>, rows = 10;

const withDb = <T>(fn: (db: Database) => T): T => { const db = new Database(dbPath); try { return fn(db); } finally { db.close(); } };
const writeRollout = (file: string, meta: Record<string, unknown>, user: string | null, replies: string[], phase?: string) => {
  const path = join(codexHome, "sessions", file);
  const items: unknown[] = [{ type: "session_meta", payload: meta }];
  if (user !== null) items.push({ type: "response_item", timestamp: "2026-09-24T00:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: user }] } });
  for (const text of replies) items.push({ type: "response_item", timestamp: "2026-09-24T00:00:05Z", payload: { type: "message", role: "assistant", ...(phase ? { phase } : {}), content: [{ type: "output_text", text }] } });
  writeFileSync(path, items.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return path;
};
const rollout = (name: keyof typeof answers) => writeRollout(`rollout-2026-09-24T00-00-00-${threads[name]}.jsonl`, { id: threads[name], cwd: root }, `question for ${name}`, [answers[name]], "final_answer");
const insertThread = (id: string, path: string, cwd: string, first: string | null, opts: { created?: number; updated?: number; source?: string } = {}): (() => void) => {
  const created = opts.created ?? 1, updated = opts.updated ?? created, source = opts.source ?? "cli";
  withDb((db) => db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?)").run(id, path, cwd, created, updated, source, first));
  return () => withDb((db) => db.query("DELETE FROM threads WHERE id = ?").run(id));
};
const newerThread = (source = "cli", id = `01a0c7a1-56d9-7e20-9f08-f7a2d973bc${rows++}`, path = join(codexHome, "sessions", "missing.jsonl"), first: string | null = null) =>
  insertThread(id, path, root, first, { created: Math.ceil(Date.now() / 1000) + 1, source });

const codexRunning = async (paneId: string, not?: string): Promise<string> => {
  for (let i = 0; i < 100; i++) {
    const info = await herdrRpc<{ process_info?: { foreground_processes?: { pid: number; argv?: string[] }[] } }>("pane.process_info", { pane_id: paneId });
    const pids = (info.process_info?.foreground_processes ?? []).filter((fg) => {
      let argv = fg.argv ?? [];
      if (argv.length === 0 && process.platform === "linux") { try { argv = readFileSync(`/proc/${fg.pid}/cmdline`, "utf8").split("\0"); } catch { return false; } }
      return argv.includes(codexBin);
    }).map((p) => String(p.pid)).join(",");
    if (pids !== "" && pids !== not) return pids;
    await Bun.sleep(100);
  }
  throw new Error(`no codex process in ${paneId}`);
};

const pane = async (label: string, command: string, cwd = root, owned = workspaces): Promise<string> => {
  const created = await workspaceCreate({ cwd, label: `ovis-test-codex-binding-${label}` });
  owned.push(created.workspace.workspace_id);
  const paneId = created.root_pane.pane_id;
  await herdrRpc("pane.send_text", { pane_id: paneId, text: `${command}\n` });
  await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "codex", state: "working" });
  await codexRunning(paneId);
  return paneId;
};
const read = async (paneId: string): Promise<ConversationResponse> => (await (await fetch(`http://127.0.0.1:${server.port}/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`)).json()) as ConversationResponse;
const waitScreen = async (paneId: string, answer: string, visible: boolean): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    const recent = await paneRead({ paneId, source: "recent", lines: 400, stripAnsi: true });
    if (recent.text.replace(/\s+/g, " ").includes(answer.slice(0, 48)) === visible) return;
    await Bun.sleep(100);
  }
  throw new Error(visible ? `the answer never showed in ${paneId}` : `the answer is still on screen in ${paneId}`);
};
const onScreen = (paneId: string, answer: string) => waitScreen(paneId, answer, true);
const reportThread = (paneId: string, thread: string) => herdrRpc("pane.report_agent_session", { pane_id: paneId, source: "herdr:codex", agent: "codex", seq: Date.now(), agent_session_id: thread });
const lastAnswer = (c: ConversationResponse) => c.turns.at(-1)?.parts.map((p) => (p.kind === "text" ? p.text : "")).join("") ?? null;

async function startFloodedMatched(label: string, extraEnv = "", owned = workspaces): Promise<string> {
  const paneId = await pane(label, `FLOOD_ON_ENTER=1 ${extraEnv}${codexBin} --say`, root, owned);
  for (let i = 0; i < 30 && lastAnswer(await read(paneId)) !== answers.matched; i++) await Bun.sleep(100);
  expect(lastAnswer(await read(paneId))).toBe(answers.matched);
  await herdrRpc("pane.send_text", { pane_id: paneId, text: "\n" });
  await waitScreen(paneId, answers.matched, false);
  return paneId;
}

beforeAll(() => {
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  withDb((db) => {
    db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, first_user_message TEXT)");
    for (const name of ["resumed", "matched"] as const) db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 1, 1, 'cli', ?)").run(threads[name], rollout(name), root, `question for ${name}`);
  });
  mkdirSync(join(root, "bin"));
  for (const [name, content] of [["matched", answers.matched], ["other", answers.other], ["fresh", answers.fresh], ["short", shortAnswers.join("\n")]] as const) writeFileSync(join(root, "bin", `${name}.txt`), `${content}\n`);
  writeFileSync(codexBin, `#!/bin/sh\n[ -n "$SCREEN_FILE" ] && cat "$SCREEN_FILE"\nname="\${2:-matched}"\n[ "$1" = --say ] || [ "$1" = --both ] && echo "› question for $name"\n[ "$1" = --say ] || [ "$1" = --quote ] || [ "$1" = --both ] && cat "$(dirname "$0")/$name.txt"\n[ "$1" = --both ] && cat "$(dirname "$0")/matched.txt"\nif [ -n "$FLOOD_ON_ENTER" ]; then read -r _; else sleep 600; fi\nseq 1 600\n[ -n "$THEN" ] && cat "$(dirname "$0")/$THEN.txt"\nsleep 600\n`);
  chmodSync(codexBin, 0o755);
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "push"), codexHome });
});
afterAll(async () => { server?.stop(); for (const id of workspaces) await workspaceClose(id); rmSync(root, { recursive: true, force: true }); });

it.each([false, true])("reads a resumed rollout by its interactive header (answer visible: %s) (#4691)", async (visible) => {
  const cwd = join(root, `classifier-${visible}`), UUID_IN_NAME = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
  mkdirSync(cwd);
  const cases = rolloutHeaders.cases.map((f) => {
    const id = UUID_IN_NAME.exec(f.file)?.[1] ?? String(f.payload.id);
    const answer = visible ? Bun.CryptoHasher.hash("sha384", f.name, "base64") + " is the unique response of this thread." : `The thread of the fixture "${f.name}" answers this from its own rollout file.`;
    const meta = JSON.parse(JSON.stringify(f.payload).replaceAll('"{{CWD}}"', JSON.stringify(cwd))) as Record<string, unknown>;
    return { fixture: f, id, answer, path: writeRollout(f.file, meta, `question for ${f.name}`, [answer], "final_answer") };
  });
  withDb((db) => { for (const { fixture: f, id, path } of cases) db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 1, 1, 'cli', ?)").run(id, path, cwd, `question for ${f.name}`); });
  const opened = workspaces.length;
  try {
    for (const { fixture: f, id, answer } of cases) {
      const command = `${codexBin} resume ${id}`;
      let paneId: string;
      if (visible) {
        const screenPath = join(root, "classifier-screen.txt"); writeFileSync(screenPath, `› question for ${f.name}\n\n• ${answer}\n`);
        paneId = await pane(`classifier-${id.slice(-4)}`, `FLOOD_ON_ENTER=1 SCREEN_FILE=${screenPath} ${command}`, cwd);
        await codexRunning(paneId); await onScreen(paneId, answer);
      } else paneId = await pane(`classifier-${id.slice(-4)}`, command, cwd);
      const conv = await read(paneId);
      if (f.interactive) expect([f.name, conv.source, lastAnswer(conv)]).toEqual([f.name, "codex-transcript", answer]);
      else { expect([f.name, conv.source]).toEqual([f.name, "scrollback"]); expect(lastAnswer(conv)).not.toBe(answer); }
    }
  } finally {
    withDb((db) => { for (const { id } of cases) db.query("DELETE FROM threads WHERE id = ?").run(id); });
    for (const ws of workspaces.splice(opened)) await workspaceClose(ws);
  }
}, 180_000);

it.each([
  { label: "a literal short first answer (regression)", dir: "short-first", id: "01a0c7a1-56d9-7e20-9f08-f7a2d973bd42", prompt: "Reply with only the number 42.", reply: "42", withPeer: false },
  { label: "a short first exchange beside another Codex pane", dir: "short-greeting", id: "01a0c7a1-56d9-7e20-9f08-f7a2d973bd43", prompt: "hello", reply: "Hello! What would you like to work on?", withPeer: true },
])("reads $label through the conversation endpoint", async ({ dir, id, prompt, reply, withPeer }) => {
  const cwd = join(root, dir), screen = join(cwd, "screen.txt"), opened = workspaces.length;
  mkdirSync(cwd);
  const path = writeRollout(`rollout-2026-10-14T00-00-00-${id}.jsonl`, { id, cwd }, prompt, [reply], "final_answer");
  writeFileSync(screen, `OpenAI Codex (v0.162.1)\n\n• Model changed to gpt-5\n\n› ${prompt}\n\n• ${reply}\n\n› \nSHORT_SCREEN_READY\n`);
  const paneId = await pane("short-first", `SCREEN_FILE=${screen} ${codexBin}`, cwd);
  let peerId: string | null = null;
  if (withPeer) {
    const peer = join(cwd, "peer.txt"); writeFileSync(peer, "OpenAI Codex (v0.162.1)\n› Other task\n• A different conversation.\n› \n");
    peerId = await pane("short-peer", `SCREEN_FILE=${peer} ${codexBin}`, cwd);
  }
  const remove = insertThread(id, path, cwd, prompt, { created: Math.ceil(Date.now() / 1000) + 2 });
  try {
    await onScreen(paneId, "SHORT_SCREEN_READY");
    if (peerId) await onScreen(peerId, "A different conversation.");
    const conv = await read(paneId);
    expect([conv.source, lastAnswer(conv)]).toEqual(["codex-transcript", reply]);
  } finally { remove(); for (const ws of workspaces.splice(opened)) await workspaceClose(ws); }
});

it("reads the thread a Codex TUI was resumed on while none of its answers is on screen, until a newer thread begins", async () => {
  const paneId = await pane("resumed", `${codexBin} resume ${threads.resumed}`), conv = await read(paneId);
  expect([conv.source, lastAnswer(conv)]).toEqual(["codex-transcript", answers.resumed]);
  const remove = newerThread();
  try { expect((await read(paneId)).source).toBe("scrollback"); } finally { remove(); }
});

it("keeps a matched rollout while tool output scrolls the answer away, and drops it for another process", async () => {
  const paneId = await startFloodedMatched("matched"), first = await codexRunning(paneId);
  expect(lastAnswer(await read(paneId))).toBe(answers.matched);
  await herdrRpc("pane.send_keys", { pane_id: paneId, keys: ["ctrl+c"] });
  await herdrRpc("pane.send_text", { pane_id: paneId, text: `${codexBin}\n` });
  await codexRunning(paneId, first);
  expect((await read(paneId)).source).toBe("scrollback");
}, 20_000);

it("reads a thread whose answers are all short by its newest answers on screen, and never rebinds a matched pane by them", async () => {
  insertThread(threads.short, writeRollout(`rollout-2026-09-24T00-00-00-${threads.short}.jsonl`, { id: threads.short, cwd: root }, "question for short", shortAnswers), root, "question for short");
  const owned: string[] = [];
  try {
    const shortPane = await pane("short", `${codexBin} --say short`, root, owned);
    await onScreen(shortPane, shortAnswers[1]!);
    expect(lastAnswer(await read(shortPane))).toBe(shortAnswers.join(""));
    const gone = insertThread("01a0c7a1-56d9-7e20-9f08-f7a2d973bd01", join(codexHome, "sessions", "rollout-2026-09-24T00-00-00-01a0c7a1-56d9-7e20-9f08-f7a2d973bd01.jsonl"), root, "unread");
    try { expect((await read(shortPane)).source).toBe("scrollback"); } finally { gone(); }
    expect((await read(shortPane)).source).toBe("codex-transcript");
    const forkId = "01a0c7a1-56d9-7e20-9f08-f7a2d973bd02";
    const forked = insertThread(forkId, writeRollout(`rollout-2026-09-24T00-00-00-${forkId}.jsonl`, { id: forkId, cwd: root, history_base: { thread_id: "01a0c7a1-56d9-7e20-9f08-f7a2d973bd03", end_ordinal_exclusive: 3, end_byte_offset: 400 } }, null, ["Done."]), root, "unread");
    try { expect((await read(shortPane)).source).toBe("scrollback"); } finally { forked(); }
    expect((await read(shortPane)).source).toBe("codex-transcript");
    const bound = await startFloodedMatched("bound-short", "THEN=short ", owned);
    await onScreen(bound, shortAnswers[1]!);
    expect(lastAnswer(await read(bound))).toBe(answers.matched);
    withDb((db) => db.transaction(() => {
      for (let i = 0; i < 32; i++) {
        const id = `01a0c7a1-56d9-7e20-9f08-f7a2d973c${String(i).padStart(3, "0")}`;
        const later = writeRollout(`rollout-2026-09-25T00-00-00-${id}.jsonl`, { id, cwd: root }, null, i === 0 ? shortAnswers : [`Unrelated answer number ${i}.`]);
        db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 1, 9999999999, 'cli', 'later')").run(id, later, root);
      }
    })());
    expect((await read(shortPane)).source).toBe("scrollback");
  } finally {
    withDb((db) => db.query("DELETE FROM threads WHERE id = ? OR first_user_message = 'later'").run(threads.short));
    for (const id of owned) await workspaceClose(id);
  }
}, 30_000);

it("drops a matched rollout once a newer interactive thread begins in its cwd, as /new does, not for a subagent or codex exec", async () => {
  const paneId = await startFloodedMatched("renewed");
  const spawned = [newerThread(JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: threads.matched, depth: 1, agent_role: null } } })), newerThread("exec")];
  try {
    expect(lastAnswer(await read(paneId))).toBe(answers.matched);
    const remove = newerThread();
    try { expect((await read(paneId)).source).toBe("scrollback"); } finally { remove(); }
  } finally { for (const r of spawned) r(); }
}, 30_000);

it("keeps a matched rollout when the newer thread shows in another Codex pane, whether or not its chat was opened", async () => {
  const paneId = await startFloodedMatched("mine"), remove = newerThread("cli", threads.other, rollout("other"), "question for other");
  try {
    expect((await read(paneId)).source).toBe("scrollback");
    const quoting = await pane("quoting", `${codexBin} --quote other`); await onScreen(quoting, answers.other);
    expect((await read(paneId)).source).toBe("scrollback");
    const otherPane = await pane("theirs", `${codexBin} --say other`); await onScreen(otherPane, answers.other);
    expect([lastAnswer(await read(paneId)), lastAnswer(await read(otherPane))]).toEqual([answers.matched, answers.other]);
  } finally { remove(); }
}, 30_000);

it("finds a pane's thread however many codex exec runs the repo had since", async () => {
  const paneId = await pane("burst", `${codexBin} --say`); await onScreen(paneId, answers.matched);
  const removes = Array.from({ length: 40 }, () => newerThread("exec"));
  try { expect(lastAnswer(await read(paneId))).toBe(answers.matched); } finally { for (const r of removes) r(); }
}, 30_000);

it("claims nothing for a pane whose screen matches this pane's thread as well, nor for a closed pane", async () => {
  const paneId = await startFloodedMatched("unique"), remove = newerThread("cli", threads.fresh, rollout("fresh"), "question for fresh");
  try {
    const both = await pane("both", `${codexBin} --both fresh`); await onScreen(both, answers.fresh);
    expect((await read(paneId)).source).toBe("scrollback");
    await workspaceClose(workspaces.pop()!);
    const theirs = await pane("owner", `${codexBin} --say fresh`); await onScreen(theirs, answers.fresh);
    expect(lastAnswer(await read(paneId))).toBe(answers.matched);
    await workspaceClose(workspaces.pop()!);
    expect((await read(paneId)).source).toBe("scrollback");
  } finally { remove(); }
}, 40_000);

it("takes the thread herdr has for a Codex pane as a hint: the shared daemon reports every TUI's thread to the pane that started it", async () => {
  const remove = newerThread("cli", threads.other, rollout("other"), "question for other");
  try {
    const daemon = await pane("daemon", `${codexBin} --say other`), resumed = await pane("resumer", `${codexBin} resume ${threads.resumed}`);
    await onScreen(daemon, answers.other); await reportThread(daemon, threads.resumed);
    expect((await herdrRpc<{ agent: { agent_session?: { value?: string } } }>("agent.get", { target: daemon })).agent.agent_session?.value).toBe(threads.resumed);
    expect([lastAnswer(await read(daemon)), lastAnswer(await read(resumed))]).toEqual([answers.other, answers.resumed]);
    const silent = await pane("silent", codexBin); await reportThread(silent, threads.resumed);
    expect((await read(silent)).source).toBe("scrollback");
  } finally { remove(); }
  insertThread(threads.hinted, rollout("hinted"), root, "question for hinted");
  const alone = await pane("hinted", codexBin); await reportThread(alone, threads.hinted);
  expect((await read(alone)).source).toBe("scrollback");
  writeFileSync(join(root, "bin", "hinted.txt"), `${answers.hinted}\n`);
  const shown = await pane("hinted-shown", `${codexBin} --say hinted`); await reportThread(shown, threads.hinted); await onScreen(shown, answers.hinted);
  expect(lastAnswer(await read(shown))).toBe(answers.hinted);
}, 40_000);
