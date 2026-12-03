import { describe, expect, it, spyOn } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { HerdrPane, InteractivePrompt, PromptAnswer } from "../shared/protocol.ts";
import { handlePromptRequest, OpenCodePromptState, promptWaitEnded, shownPromptText } from "./prompt.ts";
import * as service from "./opencode-service.ts";
import type { OpenCodeFormInfo } from "./opencode-service.ts";
import { withEnv, withFakeUnixRpc } from "./server-test-helpers.ts";

const deferred = <T>() => Promise.withResolvers<T>();
let serial = 0;

const formEvents = (JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "opencode-form-2.2.2.json"), "utf8")) as { events: { type: string; data: { id?: string; form?: OpenCodeFormInfo } }[] }).events;
const questions = formEvents.filter((e) => e.type === "form.created").map((e) => [
  { ...e.data.form!, sessionID: "ses_fixture01" },
  formEvents.find((ended) => ended.type !== "form.created" && ended.data.id === e.data.form!.id)!.type,
] as const);
const recorded: Record<string, unknown>[] = (JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "opencode-permission-2.2.2.json"), "utf8")) as { events: { type: string; data: Record<string, unknown> }[] })
  .events.filter((e) => e.type === "permission.asked").map((e) => ({ ...e.data, sessionID: "ses_fixture01" }));
const commands = (JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "opencode-permission-command-2.2.2.json"), "utf8")) as {
  cases: { condition: string; executed: string; permission: { id: string } & Record<string, unknown>; message: { data: { id: string; content: { state: { input: Record<string, unknown> } }[] } } }[];
}).cases.map((r) => ({ ...r, permission: { ...r.permission, sessionID: "ses_fixture01" } }));
const command = (condition: string) => commands.find((r) => r.condition === condition)!;
const asked = (action: string): Record<string, unknown> => action === "shell" ? command("long").permission : recorded.find((r) => r.action === action)!;

interface Fixture {
  forms: OpenCodeFormInfo[];
  session: string | null;
  closed: boolean;
  replies: unknown[];
  sent: string[];
  version: string;
  permissions: unknown[];
  permissionReplies: { path: string; body: unknown }[];
  permissionReply?: () => Response;
  permissionListing?: () => Promise<Response>;
  messages: Record<string, unknown>;
  messageReads: number;
  listing?: () => Promise<Response>;
  replying?: () => Promise<Response>;
  snapshot?: () => Promise<void>;
  serviceFile: string;
  working(): void;
  readResponse(): Promise<Response>;
  read(): Promise<InteractivePrompt>;
  watch(state: OpenCodePromptState, session: string): Promise<string | null | undefined>;
  answer(prompt: InteractivePrompt, choice: Omit<PromptAnswer, "pane_id" | "prompt_id">, signal?: AbortSignal): Promise<Response>;
  counted: { answers: number; ways: (string | null)[] };
}

async function fixture(run: (f: Fixture) => Promise<void>, init: { single?: boolean; perms?: unknown[] } = {}) {
  const paneId = `oc_${++serial}`, session = "ses_fixture01";
  const url = new URL(`http://localhost/api/pane/prompt?pane_id=${paneId}`);
  const answerUrl = new URL("http://localhost/api/pane/prompt/answer");
  const counted = { answers: 0, ways: [] as (string | null)[] };
  let f!: Fixture;
  await withFakeUnixRpc(async (req) => {
    const pane = { pane_id: paneId, agent: f.session ? "opencode" : null, agent_status: "blocked", agent_session: f.session ? { agent: "opencode", source: "herdr:opencode", kind: "id", value: f.session } : null };
    if (req.method.startsWith("pane.send")) f.sent.push(req.method);
    const result = req.method === "session.snapshot" ? { snapshot: { panes: f.closed ? [] : [pane], layouts: [] } } : { read: { text: "" } };
    if (req.method === "session.snapshot" && f.snapshot) { const hold = f.snapshot; f.snapshot = undefined; await hold(); }
    return { result };
  }, async (rpc) => {
    const root = rpc.dir;
    const options = { openCodeStateDir: root, onAnswering: () => (way: string | null) => { counted.ways.push(way); if (way !== null) counted.answers += 1; } };
    const svc = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (request.method === "GET" && pathname === "/api/info") return Response.json({ version: f.version, pid: process.pid, urls: [], paths: { tmp: root } });
        if (request.method === "GET" && pathname.endsWith("/permission")) { const l = f.permissionListing; f.permissionListing = undefined; return l ? l() : Response.json({ data: f.permissions }); }
        if (request.method === "GET" && pathname.startsWith("/api/session/ses_fixture01/message/")) {
          f.messageReads += 1;
          const m = f.messages[decodeURIComponent(pathname.split("/").at(-1)!)];
          return m ? Response.json(m) : Response.json({ _tag: "NotFound" }, { status: 404 });
        }
        if (request.method === "POST" && pathname.includes("/permission/")) { f.permissionReplies.push({ path: pathname, body: await request.json() }); return f.permissionReply?.() ?? new Response(null, { status: 204 }); }
        if (request.method === "GET") { const l = f.listing; f.listing = undefined; return l ? l() : Response.json(f.forms); }
        f.replies.push(await request.json());
        return f.replying ? f.replying() : new Response(null, { status: 204 });
      },
    });
    const checkNoLeak = (text: string) => { expect(text).not.toContain("fixture-password"); expect(text).not.toContain(svc.url.origin); };
    f = {
      counted, serviceFile: join(root, "service.json"), working: () => promptWaitEnded(paneId), session, closed: false,
      forms: init.perms ? [] : [{ id: "form_a", sessionID: session, title: "Fixture", metadata: { kind: "question" }, fields: init.single ? [{ key: "q0", type: "string", custom: true }] : [{ key: "q0", type: "string", custom: true }, { key: "q1", type: "string", custom: true }] }],
      replies: [], sent: [], version: "2.0.32", permissions: init.perms ?? [], permissionReplies: [],
      messages: Object.fromEntries(commands.map(({ message }) => [message.data.id, message])), messageReads: 0,
      async readResponse() { const r = await handlePromptRequest(new Request(url), url, options); if (!r) throw new Error("Missing prompt response"); return r; },
      async read() { const r = await f.readResponse(); expect(r.status).toBe(200); const text = await r.text(); checkNoLeak(text); return (JSON.parse(text) as { prompt: InteractivePrompt }).prompt; },
      watch(state, value) { const pane = { pane_id: paneId, agent: "opencode", agent_status: "blocked", agent_session: { agent: "opencode", source: "herdr:opencode", kind: "id", value } } as HerdrPane; return shownPromptText(pane, [pane], { openCodeStateDir: root, openCodeState: state, ompLookups: new Map() }); },
      async answer(prompt, choice, signal) {
        const r = await handlePromptRequest(new Request(answerUrl, { method: "POST", signal, body: JSON.stringify({ pane_id: paneId, prompt_id: prompt.id, ...choice }) }), answerUrl, options);
        expect(r).not.toBeNull(); checkNoLeak(await r!.clone().text()); return r!;
      },
    };
    writeFileSync(f.serviceFile, JSON.stringify({ url: svc.url.origin, password: "fixture-password", pid: process.pid }));
    try { await withEnv({ HERDR_SOCKET: rpc.socketPath }, async () => { await run(f); expect(f.sent).toEqual([]); }); }
    finally { svc.stop(true); }
  }, { prefix: "opencode-answer-" });
}

describe("OpenCode answer ordering", () => {
  it("asks for the verified service on Windows too, never leaks credentials, and rejects stale ids", async () => {
    const askedSpy = spyOn(service, "openCodeService");
    try {
      await fixture(async (f) => {
        const prompt = await f.read();
        expect((await f.answer({ ...prompt, id: `${prompt.id}-stale` }, { custom_text: "answered" })).status).toBe(409);
        expect(f.counted.answers).toBe(0);
        expect((await f.answer(prompt, { custom_text: "answered" })).status).toBe(200);
        expect([f.replies.length, f.counted.answers, f.counted.ways.at(-1)]).toEqual([1, 1, "native"]);
      }, { single: true });
      expect(askedSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(askedSpy.mock.calls.every((call) => call[2]?.onWindows === true)).toBe(true);
    } finally { askedSpy.mockRestore(); }
  });

  it("retries failed replies, handles multiselect/custom/next/back drafts, and avoids extra polls", async () => {
    await fixture(async (f) => {
      const prompt = await f.read();
      f.replying = async () => new Response(null, { status: 503 });
      expect((await f.answer(prompt, { custom_text: "submitted" })).status).toBe(502);
      const polled = await f.read();
      expect([polled.id, polled.default_custom_text]).toEqual([prompt.id, undefined]);
      f.replying = undefined;
      expect((await f.answer(prompt, { custom_text: "later correction" })).status).toBe(200);
      expect(f.replies).toEqual([{ answer: { q0: "submitted" } }, { answer: { q0: "later correction" } }]);
    }, { single: true });

    await fixture(async (f) => {
      f.forms[0]!.fields = [{ key: "q0", type: "multiselect", required: false }];
      expect((await f.answer(await f.read(), { custom_text: "" })).status).toBe(200);
      expect(f.replies).toEqual([{ answer: { q0: [] } }]);
    });

    await fixture(async (f) => {
      f.forms[0]!.fields = [{ key: "q0", type: "multiselect", custom: true, options: [{ value: "a", label: "A" }] }];
      const prompt = await f.read();
      expect(prompt.custom_option_index).toBe(1);
      expect((await f.answer(prompt, { custom_text: "own" })).status).toBe(200);
      expect(f.replies).toEqual([{ answer: { q0: ["own"] } }]);
    });

    await fixture(async (f) => {
      f.forms[0]!.fields = [{ key: "q0", type: "multiselect", custom: true, options: [{ value: "a", label: "A" }] }];
      expect((await f.answer(await f.read(), { option_indices: [0], custom_text: "own" })).status).toBe(200);
      expect(f.replies).toEqual([{ answer: { q0: ["a", "own"] } }]);
    });

    await fixture(async (f) => {
      const card = await f.read();
      expect((await f.answer(card, { step_next: true, custom_text: "first" })).status).toBe(400);
      expect((await f.answer(card, { step_next: true })).status).toBe(400);
      expect([f.replies, f.counted.answers]).toEqual([[], 0]);
    }, { single: true });

    await fixture(async (f) => {
      const first = await f.read();
      let reads = 0;
      const list = async (): Promise<Response> => { reads++; f.listing = list; return Response.json(f.forms); };
      f.listing = list;
      expect((await f.answer(first, { custom_text: "first" })).status).toBe(200);
      expect(reads).toBe(1);
      f.listing = undefined;
      expect((await f.answer(await f.read(), { step_back: true, draft: { option_indices: [], custom_text: "not submitted yet" } })).status).toBe(200);
      expect((await f.answer(await f.read(), { custom_text: "revised first" })).status).toBe(200);
      expect((await f.read()).default_custom_text).toBe("not submitted yet");
      expect([f.replies, f.counted.answers]).toEqual([[], 0]);
    });
  });

  it.each(["string", "select", "multiselect"] as const)("enforces optional and required %s questions", async (type) => {
    for (const required of [false, true]) {
      await fixture(async (f) => {
        f.forms[0]!.fields = [{ key: "q0", type, required, options: type === "string" ? [] : [{ value: "a", label: "A" }] }];
        const prompt = await f.read();
        if (!required) expect(prompt.optional).toBe(true);
        const res = await f.answer(prompt, type === "multiselect" ? { option_indices: [] } : { custom_text: "" });
        expect(res.status).toBe(required ? 400 : 200);
        expect(f.replies).toEqual(required ? [] : [{ answer: { q0: type === "multiselect" ? [] : "" } }]);
      });
    }
  });

  it("preserves or invalidates drafts on metadata, field, form-id, and session changes", async () => {
    await fixture(async (f) => {
      expect((await f.answer(await f.read(), { custom_text: "saved first" })).status).toBe(200);
      const prompt = await f.read();
      f.forms[0]!.metadata = { kind: "question", timestamp: 123 };
      expect((await f.read()).id).toBe(prompt.id);
      expect((await f.read()).steps?.[1]?.current).toBe(true);
      f.forms[0]!.fields[0]!.key = "replacement";
      const replacement = await f.read();
      expect([replacement.id !== prompt.id, replacement.steps?.[0]?.current, replacement.default_custom_text]).toEqual([true, true, undefined]);
    });

    await fixture(async (f) => {
      expect((await f.answer(await f.read(), { custom_text: "old secret" })).status).toBe(200);
      f.forms[0]!.id = "form_replacement";
      expect((await f.read()).default_custom_text).toBeUndefined();
    });

    await fixture(async (f) => {
      expect((await f.answer(await f.read(), { custom_text: "old session" })).status).toBe(200);
      f.session = "ses_fixture02"; f.forms[0]!.sessionID = f.session;
      expect((await f.read()).steps?.[0]?.current).toBe(true);
    });

    await fixture(async (f) => {
      expect((await f.answer(await f.read(), { custom_text: "old session" })).status).toBe(200);
      f.session = null; expect(await f.read()).toBeNull();
      f.session = "ses_fixture01"; expect((await f.read()).steps?.[0]?.current).toBe(true);
    });
  });

  it.each(["switch", "close", "abort"] as const)("refuses an answer when %s happens during form lookup", async (change) => {
    await fixture(async (f) => {
      const prompt = await f.read();
      const entered = deferred<void>(), release = deferred<void>(), controller = new AbortController();
      f.listing = async () => { entered.resolve(); await release.promise; return Response.json(f.forms); };
      const answering = f.answer(prompt, { custom_text: "private answer" }, controller.signal);
      await entered.promise;
      if (change === "switch") f.session = "ses_fixture02";
      if (change === "close") f.closed = true;
      if (change === "abort") controller.abort();
      release.resolve();
      expect([(await answering).status, f.replies]).toEqual([409, []]);
    }, { single: true });
  });

  it("handles concurrent read/answer races and superseded lookups", async () => {
    await fixture(async (f) => {
      const first = await f.read();
      const entered = deferred<void>(), release = deferred<void>();
      f.listing = async () => { entered.resolve(); await release.promise; return Response.json([]); };
      const oldRead = f.read();
      await entered.promise;
      expect((await f.answer(first, { custom_text: "saved first" })).status).toBe(200);
      release.resolve();
      expect([(await oldRead).steps?.[1]?.current, (await f.read()).steps?.[1]?.current]).toEqual([true, true]);
    });

    await fixture(async (f) => {
      const prompt = await f.read();
      const entered = deferred<void>(), release = deferred<void>();
      f.listing = async () => { entered.resolve(); await release.promise; return Response.json(f.forms); };
      const answering = f.answer(prompt, { custom_text: "first" });
      await entered.promise;
      expect((await f.read()).id).toBe(prompt.id);
      release.resolve();
      expect([(await answering).status, f.replies]).toEqual([200, [{ answer: { q0: "first" } }]]);
    }, { single: true });

    await fixture(async (f) => {
      await f.read();
      const entered = deferred<void>(), release = deferred<void>();
      f.snapshot = async () => { entered.resolve(); await release.promise; };
      const oldRead = f.read();
      await entered.promise;
      f.session = "ses_fixture02"; f.forms[0]!.sessionID = f.session;
      expect((await f.answer(await f.read(), { custom_text: "session B" })).status).toBe(200);
      release.resolve(); await oldRead;
      expect((await f.read()).steps?.[1]?.current).toBe(true);
    });

    await fixture(async (f) => {
      f.forms = [];
      const prompt = await f.read();
      expect(prompt.fallback).toBe(true);
      const entered = deferred<void>(), release = deferred<void>();
      f.listing = async () => { f.listing = async () => { entered.resolve(); await release.promise; return Response.json([]); }; return Response.json([]); };
      const answering = f.answer(prompt, { option_index: prompt.options.findIndex((o) => o.label === "Enter") });
      await entered.promise;
      f.session = "ses_fixture02"; await f.read();
      release.resolve();
      expect((await answering).status).toBe(409);
    });

    await fixture(async (f) => {
      await f.read();
      const entered = deferred<void>(), release = deferred<void>(), oldForms = structuredClone(f.forms);
      f.listing = async () => { entered.resolve(); await release.promise; return Response.json(oldForms); };
      const oldRead = f.readResponse();
      await entered.promise;
      f.session = "ses_fixture02"; f.forms[0]!.sessionID = f.session;
      const current = await f.read();
      release.resolve();
      expect([(await oldRead).status, (await f.read()).id]).toEqual([409, current.id]);
    });
  });

  it.each(["empty", "permission", "missing", "error", "slow", "malformed"] as const)("keeps the fallback card when native lookup is %s", async (kind) => {
    await fixture(async (f) => {
      const release = deferred<Response>();
      if (kind === "empty") f.forms = [];
      if (kind === "permission") f.forms[0]!.metadata = { kind: "permission" };
      if (kind === "missing") rmSync(f.serviceFile);
      if (kind === "error") f.listing = async () => new Response(null, { status: 503 });
      if (kind === "slow") f.listing = () => release.promise;
      if (kind === "malformed") f.listing = async () => Response.json([{ ...f.forms[0], fields: [null] }]);
      try { expect((await f.read()).fallback).toBe(true); } finally { release.resolve(Response.json([])); }
    });
  });

  it.each(["error", "slow", "missing"] as const)("keeps card identity and edits across transient %s", async (kind) => {
    await fixture(async (f) => {
      const prompt = await f.read();
      const release = deferred<Response>();
      if (kind === "error") f.listing = async () => new Response(null, { status: 503 });
      if (kind === "slow") f.listing = () => release.promise;
      if (kind === "missing") rmSync(f.serviceFile);
      try {
        expect((await f.read()).id).toBe(prompt.id);
        if (kind !== "missing") expect((await f.read()).id).toBe(prompt.id);
      } finally { release.resolve(Response.json(f.forms)); }
    });
  });

  it.each(["session", "working", "settled"] as const)("acknowledges a delivered answer despite concurrent %s", async (change) => {
    await fixture(async (f) => {
      const entered = deferred<void>(), release = deferred<void>();
      f.replying = async () => { entered.resolve(); await release.promise; return new Response(null, { status: 204 }); };
      const answering = f.answer(await f.read(), { custom_text: "first" });
      await entered.promise;
      if (change === "session") f.session = "ses_fixture02";
      if (change === "working") f.working();
      if (change === "settled") { f.forms = []; await f.read(); }
      release.resolve();
      expect([(await answering).status, f.replies]).toEqual([200, [{ answer: { q0: "first" } }]]);
    }, { single: true });
  });

  it("reports reply_unconfirmed on reply timeout and bounds unresponsive service lookups", async () => {
    await fixture(async (f) => {
      const release = deferred<Response>();
      f.replying = () => release.promise;
      try {
        const response = await f.answer(await f.read(), { custom_text: "accepted upstream" });
        expect((await response.json() as { error: { code: string } }).error.code).toBe("reply_unconfirmed");
        expect(f.replies).toEqual([{ answer: { q0: "accepted upstream" } }]);
      } finally { release.resolve(new Response(null, { status: 204 })); }
    }, { single: true });

    await fixture(async (f) => {
      const prompt = await f.read();
      const release = deferred<Response>();
      f.listing = () => release.promise;
      const start = performance.now();
      try {
        expect((await f.answer(prompt, { custom_text: "first" })).status).toBe(502);
        expect(performance.now() - start).toBeLessThan(2_500);
        expect(f.replies).toEqual([]);
      } finally { release.resolve(Response.json(f.forms)); }
    });
  }, 5_000);

  it("drops closed forms without fallback, unless an unshowable permission, permission error, or other session holds it", async () => {
    for (const [form, gone] of questions) {
      await fixture(async (f) => {
        f.forms = [form];
        const prompt = await f.read();
        expect(prompt).toMatchObject({ agent: "opencode", options: [{ label: "Red" }, { label: "Blue" }, {}] });
        f.forms = [];
        expect(await f.read(), gone).toBeNull();
        expect([(await f.answer(prompt, { option_index: 0 })).status, f.replies]).toEqual([409, []]);
      });
    }
    await fixture(async (f) => {
      f.forms = [questions[0]![0]]; f.permissions = [asked("shell")]; f.messages = {};
      expect((await f.read()).fallback).toBe(true);
      f.forms = []; expect((await f.read())?.fallback).toBe(true);
    });
    await fixture(async (f) => {
      f.forms = [questions[0]![0]];
      expect((await f.read()).fallback).toBeUndefined();
      f.forms = []; f.permissionListing = async () => new Response(null, { status: 503 });
      expect((await f.read())?.fallback).toBe(true);
    });
    await fixture(async (f) => {
      const watch = new OpenCodePromptState();
      f.forms = [questions[0]![0]];
      expect(await f.watch(watch, "ses_fixture01")).toEqual(expect.any(String));
      f.session = "ses_fixture02"; expect((await f.read()).fallback).toBe(true);
      f.forms = []; await f.watch(watch, "ses_fixture01");
      expect((await f.read())?.fallback).toBe(true);
    });
  });
});

describe("OpenCode permission card", () => {
  it.each([[0, "once"], [1, "always"], [2, "reject"]] as const)("answers the pending request through its service: option %i is %s, no key typed", async (index, decision) => {
    await fixture(async (f) => {
      const prompt = await f.read();
      expect(prompt).toMatchObject({ kind: "approval", agent: "opencode", body: `$ ${command("long").executed}` });
      expect(prompt.options).toHaveLength(3);
      expect((await f.answer(prompt, { option_index: index })).status).toBe(200);
      expect(f.permissionReplies).toEqual([{ path: `/api/session/ses_fixture01/permission/${String(asked("shell").id)}/reply`, body: { decision } }]);
      expect([f.counted.answers, f.counted.ways]).toEqual([1, ["native"]]);
    }, { perms: [asked("shell")] });
  });

  it("handles answered/gone requests, reused ids, cached message reads, version changes, and stale listings", async () => {
    await fixture(async (f) => {
      const prompt = await f.read();
      f.permissions = [];
      expect(await f.read()).toBeNull();
      expect([(await f.answer(prompt, { option_index: 0 })).status, f.permissionReplies]).toEqual([409, []]);
    }, { perms: [asked("edit")] });

    await fixture(async (f) => {
      f.permissionReply = () => Response.json({ _tag: "PermissionNotFoundError" }, { status: 404 });
      expect([(await f.answer(await f.read(), { option_index: 1 })).status, f.permissionReplies.length]).toEqual([409, 1]);
    }, { perms: [asked("webfetch")] });

    await fixture(async (f) => {
      expect((await f.read()).body).toBe(`$ ${command("short").executed}`);
      f.permissions = [{ ...command("long").permission, id: command("short").permission.id }];
      expect((await f.read()).body).toBe(`$ ${command("long").executed}`);
      for (const { permission, executed } of commands) {
        f.permissions = [permission];
        const before = f.messageReads;
        expect([(await f.read()).body, (await f.read()).body]).toEqual([`$ ${executed}`, `$ ${executed}`]);
        expect(f.messageReads).toBeLessThanOrEqual(before + 1);
      }
    }, { perms: [command("short").permission] });

    await fixture(async (f) => {
      const prompt = await f.read();
      f.snapshot = async () => { f.snapshot = async () => { f.version = "3.0.0"; service.forgetOpenCodeService(); }; };
      expect([(await f.answer(prompt, { option_index: 1 })).status, f.permissionReplies]).toEqual([502, []]);
    }, { perms: [asked("shell")] });

    await fixture(async (f) => {
      const prompt = await f.read();
      const entered = deferred<void>(), release = deferred<void>(), listed = [...f.permissions];
      f.permissionListing = async () => { entered.resolve(); await release.promise; return Response.json({ data: listed }); };
      const older = f.read();
      await entered.promise;
      f.permissions = [];
      expect((await f.read())?.id).not.toBe(prompt.id);
      release.resolve();
      expect((await older)?.kind).not.toBe("approval");
    }, { perms: [asked("shell")] });
  });

  it.each(["version", "build", "shape", "session", "size", "message", "streaming"] as const)("leaves the request to the fallback card: %s not read", async (kind) => {
    await fixture(async (f) => {
      if (kind === "version") f.version = "3.0.0";
      if (kind === "build") f.version = "2.unknown";
      if (kind === "shape") f.permissions = [{ ...asked("shell"), resources: "ls -la ." }];
      if (kind === "session") f.permissions = [{ ...asked("shell"), sessionID: "ses_other" }];
      const { message } = command("long"), call = message.data.content[0]!;
      const withState = (state: Record<string, unknown>) => ({ ...message, data: { ...message.data, content: [{ ...call, state: { ...call.state, ...state } }] } });
      if (kind === "size") f.messages = { [message.data.id]: withState({ input: { command: "echo " + "x".repeat(12_000) } }) };
      if (kind === "message") f.messages = {};
      if (kind === "streaming") f.messages = { [message.data.id]: withState({ status: "streaming" }) };
      expect((await f.read()).fallback).toBe(true);
    }, { perms: [asked("shell")] });
  });
});
