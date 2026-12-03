import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createServer } from "./index.ts";
import { herdrRpc, sessionSnapshot, subscribeEvents, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import { opencodeAuthHeader, type OpenCodeFormInfo } from "./opencode-service.ts";
import type { InteractivePrompt, ServerMessage } from "../shared/protocol.ts";
import { OpenCodePromptState } from "./prompt.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-opencode-prompt-contract-"));
const fakeOpencode = join(root, "bin", "opencode");
const workspaces: string[] = [];
let server: ReturnType<typeof createServer>;
let mockService: ReturnType<typeof Bun.serve>;
let mockPort = 0;
const PASSWORD = "test-secret-password";
const SESSION_SINGLE = "ses_opencodeQuestion01";
const SESSION_MULTI = "ses_opencodeQuestion02";

let pendingForms: Record<string, OpenCodeFormInfo[]> = {};
let receivedReplies: Array<{ sessionID: string; formID: string; answer: Record<string, string | string[]>; auth: string }> = [];
let replyStatusOverride = 0;

beforeAll(async () => {
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(fakeOpencode, "#!/bin/sh\nsleep 600\n");
  chmodSync(fakeOpencode, 0o755);
  mockService = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      if (req.method === "GET" && url.pathname === "/api/info") return Response.json({ version: "2.0.32", pid: process.pid, urls: [url.origin], paths: { tmp: root } });
      const listMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/form$/);
      if (req.method === "GET" && listMatch) {
        return new Response(JSON.stringify({ data: pendingForms[decodeURIComponent(listMatch[1]!)] ?? [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const replyMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)\/reply$/);
      if (req.method === "POST" && replyMatch) {
        if (replyStatusOverride > 0) { const s = replyStatusOverride; replyStatusOverride = 0; return new Response("Simulated error", { status: s }); }
        const sessionID = decodeURIComponent(replyMatch[1]!), formID = decodeURIComponent(replyMatch[2]!);
        const body = (await req.json()) as { answer: Record<string, string | string[]> };
        receivedReplies.push({ sessionID, formID, answer: body.answer, auth });
        pendingForms[sessionID] = (pendingForms[sessionID] ?? []).filter((f) => f.id !== formID);
        return new Response(null, { status: 204 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  mockPort = mockService.port ?? 0;
  writeFileSync(join(root, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${mockPort}`, pid: process.pid, password: PASSWORD }));
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "server-state"), openCodeStateDir: root });
  await server.statusReady;
});

afterAll(async () => {
  mockService?.stop(true);
  server?.stop();
  for (const id of workspaces) await workspaceClose(id).catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

async function setupOpencodePane(sessionID: string, label: string): Promise<string> {
  const created = await workspaceCreate({ cwd: root, label: `test-opencode-${label}` });
  workspaces.push(created.workspace.workspace_id);
  const paneId = created.root_pane.pane_id;
  const started = Promise.withResolvers<void>(), detected = Promise.withResolvers<void>();
  const subscription = subscribeEvents([{ type: "pane.agent_status_changed", pane_id: paneId }], {
    onStarted: () => started.resolve(),
    onEvent: (frame) => { if (frame.data?.agent === "opencode") detected.resolve(); },
    onError: (error) => { started.reject(error); detected.reject(error); },
  });
  const timeout = setTimeout(() => detected.reject(new Error("test opencode did not start")), 10_000);
  try {
    await started.promise;
    await herdrRpc("pane.send_text", { pane_id: paneId, text: `${fakeOpencode}\n` });
    await detected.promise;
  } finally { clearTimeout(timeout); subscription.close(); }
  await herdrRpc("pane.report_agent_session", { pane_id: paneId, source: "herdr:opencode", agent: "opencode", agent_session_id: sessionID, session_start_source: "select" });
  await herdrRpc("pane.report_agent", { pane_id: paneId, source: "herdr:opencode", agent: "opencode", agent_session_id: sessionID, state: "blocked" });
  const pane = (await sessionSnapshot()).panes.find((p) => p.pane_id === paneId);
  expect([pane?.agent_session?.agent, pane?.agent_status]).toEqual(["opencode", "blocked"]);
  return paneId;
}

async function setupForm(sessionID: string, label: string, id: string, title: string, fields: OpenCodeFormInfo["fields"]): Promise<string> {
  receivedReplies = [];
  pendingForms[sessionID] = [{ id, sessionID, title, metadata: { kind: "question" }, fields }];
  return setupOpencodePane(sessionID, label);
}

function frameWhere(ws: WebSocket, holds: () => boolean): Promise<void> {
  if (holds()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener("message", check); reject(new Error("expected websocket frame")); }, 10_000);
    const check = () => { if (!holds()) return; clearTimeout(timer); ws.removeEventListener("message", check); resolve(); };
    ws.addEventListener("message", check);
  });
}

async function readCard(paneId: string): Promise<InteractivePrompt> {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/pane/prompt?pane_id=${encodeURIComponent(paneId)}`);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect([text.includes(PASSWORD), text.includes(`http://127.0.0.1:${mockPort}`)]).toEqual([false, false]);
  const body = JSON.parse(text) as { prompt: InteractivePrompt | null };
  if (!body.prompt) throw new Error("Expected a native question card");
  return body.prompt;
}

async function postAnswer(paneId: string, promptId: string, payload: Record<string, unknown>, expectedStatus = 200): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${server.port}/api/pane/prompt/answer`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pane_id: paneId, prompt_id: promptId, ...payload }),
  });
  expect(res.status).toBe(expectedStatus);
  return res.text();
}

describe("opencode prompt contract", () => {
  it("exposes optional questions and sends empty answers through the native service", async () => {
    const paneId = await setupForm("ses_opencodeOptional", "optional", "form_optional", "Optional", [
      { key: "text", type: "string", required: false },
      { key: "choice", type: "select", required: false, options: [{ value: "a", label: "A" }] },
      { key: "checks", type: "multiselect", required: false, options: [{ value: "a", label: "A" }] },
    ]);
    for (const multi of [false, false, true]) {
      const prompt = await readCard(paneId);
      expect(prompt.optional).toBe(true);
      await postAnswer(paneId, prompt.id, multi ? { option_indices: [] } : { custom_text: "" });
    }
    expect(receivedReplies.map((r) => r.answer)).toEqual([{ text: "", choice: "", checks: [] }]);
  });

  it("drops buffered answers when the server stops", async () => {
    const paneId = await setupForm("ses_opencodeRestart", "restart", "form_restart", "Restart", [
      { key: "first", type: "string", custom: true }, { key: "second", type: "string", custom: true },
    ]);
    await postAnswer(paneId, (await readCard(paneId)).id, { custom_text: "buffered" });
    expect((await readCard(paneId)).steps?.[1]?.current).toBe(true);
    const clear = spyOn(OpenCodePromptState.prototype, "clear");
    try { server.stop(); expect(clear).toHaveBeenCalledTimes(1); } finally { clear.mockRestore(); }
    server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "server-state"), openCodeStateDir: root });
    await server.statusReady;
    expect((await readCard(paneId)).steps?.[0]?.current).toBe(true);
  });

  it("detects single question form and answers it via native HTTP API", async () => {
    const paneId = await setupForm(SESSION_SINGLE, "single", "form_single_1", "Configuration", [{
      key: "q0", type: "string", title: "Color choice", description: "What is your favorite color?", custom: true,
      options: [{ value: "blue", label: "Blue", description: "The ocean" }, { value: "red", label: "Red", description: "The fire" }],
    }]);
    const prompt = await readCard(paneId);
    expect([prompt.agent, prompt.kind, prompt.question, prompt.options.length, prompt.custom_option_index]).toEqual(["opencode", "question", "What is your favorite color?", 3, 2]);
    const answerText = await postAnswer(paneId, prompt.id, { option_index: 1 });
    expect([answerText.includes(PASSWORD), answerText.includes(`http://127.0.0.1:${mockPort}`), JSON.parse(answerText)]).toEqual([false, false, { ok: true }]);
    expect(receivedReplies).toEqual([{ sessionID: SESSION_SINGLE, formID: "form_single_1", answer: { q0: "red" }, auth: opencodeAuthHeader(PASSWORD) }]);
  });

  it("handles multi-question form sequentially with server-side buffering", async () => {
    const paneId = await setupForm(SESSION_MULTI, "multi", "form_multi_1", "Project Setup", [
      { key: "framework", type: "string", title: "Framework", description: "Which frontend framework?", custom: false, options: [{ value: "react", label: "React" }, { value: "vue", label: "Vue" }] },
      { key: "tools", type: "multiselect", custom: true, title: "Tools", description: "Select tooling", options: [{ value: "eslint", label: "ESLint" }, { value: "prettier", label: "Prettier" }, { value: "tailwind", label: "Tailwind CSS" }] },
    ]);
    const step1 = await readCard(paneId);
    expect([step1.question, step1.steps?.length, step1.steps?.[0]?.current, step1.steps?.[0]?.answered]).toEqual(["Which frontend framework?", 2, true, false]);
    await postAnswer(paneId, step1.id, { option_index: 0 });
    expect(receivedReplies).toHaveLength(0);
    const step2 = await readCard(paneId);
    expect([step2.question, step2.multi_select, step2.steps?.[0]?.answered, step2.steps?.[1]?.current]).toEqual(["Select tooling", true, true, true]);
    await postAnswer(paneId, step2.id, { option_indices: [0, 2], custom_text: "custom-tool" });
    expect(receivedReplies).toMatchObject([{ sessionID: SESSION_MULTI, formID: "form_multi_1", answer: { framework: "react", tools: ["eslint", "tailwind", "custom-tool"] } }]);
  });

  it("tells a prompt watch when an answer moves the card to the form's next question, the pane still blocked", async () => {
    const paneId = await setupForm("ses_opencodeWatched", "watched", "form_watched", "Watched", [
      { key: "first", type: "string", custom: true }, { key: "second", type: "string", custom: true },
    ]);
    const frames: ServerMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as ServerMessage));
    const changes = () => frames.filter((f) => f.type === "prompt-changed" && f.pane_id === paneId).length;
    try {
      await frameWhere(ws, () => frames.some((f) => f.type === "snapshot"));
      ws.send(JSON.stringify({ type: "prompt-watch", pane_id: paneId, enabled: true }));
      await frameWhere(ws, () => changes() === 1);
      await postAnswer(paneId, (await readCard(paneId)).id, { custom_text: "one" });
      expect((await readCard(paneId)).steps?.[1]?.current).toBe(true);
      await frameWhere(ws, () => changes() === 2);
    } finally { ws.close(); }
  }, 30_000);

  it("handles custom text answers for OpenCode questions", async () => {
    const paneId = await setupForm("ses_opencodeCustom01", "custom", "form_custom_1", "Feedback", [
      { key: "comments", type: "string", title: "Comments", description: "Any extra comments?", options: [], custom: true },
    ]);
    const prompt = await readCard(paneId);
    expect(prompt.custom_option_index).toBe(0);
    await postAnswer(paneId, prompt.id, { custom_text: "Everything looks great!" });
    expect(receivedReplies).toMatchObject([{ answer: { comments: "Everything looks great!" } }]);
  });

  it("allows stepping back to previous questions in a multi-step form and revising answers", async () => {
    const session = "ses_opencodeStepBack01";
    const paneId = await setupForm(session, "stepback", "form_stepback_1", "Multi-Step Wizard", [
      { key: "framework", type: "string", title: "Framework", description: "Which frontend framework?", custom: false, options: [{ value: "react", label: "React" }, { value: "vue", label: "Vue" }] },
      { key: "styling", type: "string", title: "Styling", description: "Which styling library?", custom: false, options: [{ value: "tailwind", label: "Tailwind" }, { value: "vanilla", label: "Vanilla CSS" }] },
      { key: "notes", type: "string", title: "Notes", description: "Any extra notes?", options: [], custom: true },
    ]);
    const prompt0 = await readCard(paneId);
    expect([!!prompt0.can_step_back, prompt0.steps?.[0]?.current]).toEqual([false, true]);
    await postAnswer(paneId, prompt0.id, { option_index: 0 });
    const prompt1 = await readCard(paneId);
    expect([prompt1.can_step_back, prompt1.steps?.[0]?.answered, prompt1.steps?.[1]?.current]).toEqual([true, true, true]);
    await postAnswer(paneId, prompt1.id, { step_back: true });
    const prompt0Again = await readCard(paneId);
    expect([!!prompt0Again.can_step_back, prompt0Again.default_option_index]).toEqual([false, 0]);
    await postAnswer(paneId, prompt0Again.id, { option_index: 1 });
    await postAnswer(paneId, (await readCard(paneId)).id, { option_index: 0 });
    const prompt2 = await readCard(paneId);
    expect(prompt2.can_step_back).toBe(true);
    await postAnswer(paneId, prompt2.id, { step_index: 0 });
    const prompt0Jumped = await readCard(paneId);
    expect(prompt0Jumped.default_option_index).toBe(1);
    await postAnswer(paneId, prompt0Jumped.id, { option_index: 1 });
    const prompt1Adv = await readCard(paneId);
    expect(prompt1Adv.default_option_index).toBe(0);
    await postAnswer(paneId, prompt1Adv.id, { option_index: 0 });
    await postAnswer(paneId, (await readCard(paneId)).id, { custom_text: "All set!" });
    expect(receivedReplies).toMatchObject([{ sessionID: session, formID: "form_stepback_1", answer: { framework: "vue", styling: "tailwind", notes: "All set!" } }]);
  });

  it("preserves form identity when reply fails with non-409 error and allows retry", async () => {
    const paneId = await setupForm("ses_opencodeRetry", "retry", "form_retry_1", "Deploy Options", [
      { key: "target", type: "select", description: "Deploy Target", options: [{ label: "Staging", value: "staging" }, { label: "Production", value: "production" }] },
    ]);
    const prompt = await readCard(paneId);
    replyStatusOverride = 500;
    await postAnswer(paneId, prompt.id, { option_index: 0 }, 502);
    const retryPrompt = await readCard(paneId);
    expect([retryPrompt.id, retryPrompt.default_option_index]).toEqual([prompt.id, undefined]);
    await postAnswer(paneId, prompt.id, { option_index: 0 });
  }, 20_000);

  it("handles multiple concurrent OpenCode instances independently without draft crosstalk", async () => {
    const SESSION_A = "ses_opencodeMultiInstanceA", SESSION_B = "ses_opencodeMultiInstanceB";
    pendingForms[SESSION_A] = [{
      id: "form_a_1", sessionID: SESSION_A, title: "Instance A Setup", metadata: { kind: "question" },
      fields: [
        { key: "service_name", type: "string", description: "Service Name", options: [], custom: true },
        { key: "env", type: "select", description: "Environment", options: [{ label: "Staging", value: "staging" }, { label: "Production", value: "production" }] },
      ],
    }];
    pendingForms[SESSION_B] = [{
      id: "form_b_1", sessionID: SESSION_B, title: "Instance B Database", metadata: { kind: "question" },
      fields: [{ key: "db", type: "select", description: "Database Engine", options: [{ label: "PostgreSQL", value: "postgres" }, { label: "SQLite", value: "sqlite" }] }],
    }];
    const paneIdA = await setupOpencodePane(SESSION_A, "instance-a");
    const paneIdB = await setupOpencodePane(SESSION_B, "instance-b");
    receivedReplies = [];
    const promptA1 = await readCard(paneIdA);
    await readCard(paneIdB);
    await postAnswer(paneIdA, promptA1.id, { custom_text: "AuthService" });
    const promptBCheck = await readCard(paneIdB);
    expect(promptBCheck.question).toBe("Database Engine");
    await postAnswer(paneIdB, promptBCheck.id, { option_index: 0 });
    expect(receivedReplies).toMatchObject([{ sessionID: SESSION_B, formID: "form_b_1", answer: { db: "postgres" } }]);
    const promptA2 = await readCard(paneIdA);
    expect(promptA2.can_step_back).toBe(true);
    await postAnswer(paneIdA, promptA2.id, { option_index: 1 });
    expect(receivedReplies).toMatchObject([
      { sessionID: SESSION_B, formID: "form_b_1", answer: { db: "postgres" } },
      { sessionID: SESSION_A, formID: "form_a_1", answer: { service_name: "AuthService", env: "production" } },
    ]);
  }, 25_000);
});
