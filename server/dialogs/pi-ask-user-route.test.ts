import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PiAskBridgeState, PiAskSubmitReply, PiAskSubmitRequest } from "../../shared/pi-ask-bridge.ts";
import type { InteractivePrompt } from "../../shared/protocol.ts";
import { handlePromptRequest, promptWaitEnded } from "../prompt.ts";
import { startFakeUnixRpc, withEnv, withTempDir } from "../server-test-helpers.ts";
import fixture from "../fixtures/pi-ask-user-1.2.0-bridge.json";

// Above Linux pid_max (2**22) so /proc/<pid>/environ never resolves to a live host process.
const PID = 2 ** 22 + 4242;
const posix = process.platform !== "win32";
const PI_SELECT = "────────────────────────\n Choose a color\n\n → Red\n   Blue\n\n ↑↓ navigate  enter select  escape/ctrl+c cancel";

interface Bridge {
  state: PiAskBridgeState;
  reply: PiAskSubmitReply;
  submits: PiAskSubmitRequest[];
  broken?: boolean;
}

interface BridgedPane {
  status: string;
  foreground: number;
  onState?: () => void;
  keys: string[];
  onScreen?: () => void;
  screen?: string;
  foregroundList?: number[];
  argv?: string[];
  others: Map<number, PiAskBridgeState>;
  bridge: Bridge;
  session: string;
  root: string;
  read(): Promise<InteractivePrompt | null>;
  answer(id: string, choice: object): Promise<{ status: number; body: { error?: { code: string } } }>;
}

const answerForm = (state: PiAskBridgeState) => ({ ...state.flows[0]!, flowId: "flow:answer", toolCallId: undefined, source: "answer" });
const noCall = (pane: { session: string; bridge: Bridge }) => {
  writeFileSync(pane.session, fixture.transcript.slice(0, 2).map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  pane.bridge.state.openCalls = [];
};
async function expectNoCardOrKeys(pane: BridgedPane) {
  const card = await pane.read();
  if (card) await pane.answer(card.id, { option_index: 0 });
  expect(card).toBeNull();
  expect(pane.keys).toEqual([]);
}

async function withBridgedPane(
  run: (pane: BridgedPane) => Promise<void>,
  options: { bridge?: boolean; written?: boolean; others?: number[] } = {},
) {
  await withTempDir("pau-", async (root) => {
    const id = `pi-ask-user-${randomUUID()}`;
    const store = join(root, "sessions", "--proj--");
    mkdirSync(store, { recursive: true });
    const session = join(store, "2026-10-28T06-40-21-815Z_268a1f60-5ac8-45fa-8ecc-5a6b3a0ecdd7.jsonl");
    if (options.written !== false) writeFileSync(session, fixture.transcript.slice(0, 4).map((e) => JSON.stringify(e)).join("\n") + "\n");
    const bridge: Bridge = {
      state: { ...structuredClone(fixture.state), pid: PID, sessionFile: session } as PiAskBridgeState,
      reply: fixture.accepted.reply as PiAskSubmitReply,
      submits: [],
    };
    const served = options.bridge === false ? null : (() => {
      mkdirSync(join(root, "herdr-web-ui-ask"), { mode: 0o700 });
      return Bun.serve({
        unix: join(root, "herdr-web-ui-ask", `${PID}.sock`),
        fetch: async (request) => {
          if (new URL(request.url).pathname === "/v1/state") {
            pane.onState?.();
            return bridge.broken ? new Response("broken", { status: 500 }) : Response.json(bridge.state);
          }
          bridge.submits.push(await request.json() as PiAskSubmitRequest);
          return Response.json(bridge.reply);
        },
      });
    })();
    const others = new Map((options.others ?? []).map((pid) => [pid, { version: 1, pid, sessionFile: session, flows: [], openCalls: [] } as PiAskBridgeState]));
    const otherServers = [...others.keys()].map((pid) => Bun.serve({
      unix: join(root, "herdr-web-ui-ask", `${pid}.sock`),
      fetch: () => Response.json(others.get(pid)),
    }));
    const pane: BridgedPane = {
      status: "blocked", foreground: PID, keys: [], others, bridge, session, root,
      read: async () => {
        const url = new URL(`http://127.0.0.1/api/pane/prompt?pane_id=${id}`);
        const res = (await handlePromptRequest(new Request(url), url))!;
        expect(res.status).toBe(200);
        return (await res.json() as { prompt: InteractivePrompt | null }).prompt;
      },
      answer: async (prompt, choice) => {
        const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
        const res = (await handlePromptRequest(new Request(url, { method: "POST", body: JSON.stringify({ pane_id: id, prompt_id: prompt, ...choice }) }), url))!;
        return { status: res.status, body: await res.json() as { error?: { code: string } } };
      },
    };
    const rpc = startFakeUnixRpc((req) => {
      const params = req.params as { keys?: string[]; text?: string } | undefined;
      if (req.method === "session.snapshot") return { result: { snapshot: { panes: [{ pane_id: id, agent: "pi", agent_status: pane.status, terminal_id: id, focused: false }], layouts: [] } } };
      if (req.method === "pane.read") { pane.onScreen?.(); return { result: { read: { text: pane.screen ?? fixture.screen } } }; }
      if (req.method === "pane.get") return { result: { pane: { pane_id: id, scroll: { offset_from_bottom: 0 } } } };
      if (req.method === "pane.process_info") return { result: { process_info: { foreground_processes: (pane.foregroundList ?? [pane.foreground, ...others.keys()]).map((pid) => ({ pid, argv: pane.argv ?? ["pi"] })) } } };
      if (req.method === "pane.send_keys" || req.method === "pane.send_text") { pane.keys.push(...(params?.keys ?? [`text:${params?.text}`])); return { result: {} }; }
      if (req.method === "agent.get") return { result: { agent: { agent: "pi", agent_session: { agent: "pi", source: "herdr:pi", kind: "path", value: session } } } };
      return { error: { code: "unexpected_fixture_rpc", message: `Unexpected test RPC ${req.method}` } };
    }, { prefix: "pau-rpc-" });
    try {
      await withEnv({ HERDR_SOCKET: rpc.socketPath, PI_CODING_AGENT_DIR: root, PI_CODING_AGENT_SESSION_DIR: undefined }, () => run(pane));
    } finally {
      promptWaitEnded(id);
      rpc.close();
      await served?.stop(true);
      for (const s of otherServers) await s.stop(true);
    }
  });
}

test("pi-ask's form is a card, one question per step, and its answers go to pi-ask by value", async () => {
  if (!posix) return;
  await withBridgedPane(async (pane) => {
    const scope = (await pane.read())!;
    expect(scope).toMatchObject({
      agent: "pi", kind: "question", title: "Release plan", question: "Which part should ship first?", multi_select: false, custom_option_index: 2, optional: true,
      options: [{ label: "Server (Recommended)", description: "Bridge and prompt route" }, { label: "Client", description: "Card polish only" }, { label: "Type your own answer", description: null }],
      steps: [{ label: "Scope", answered: false, current: true }, { label: "Checks", answered: false, current: false }, { label: "Tone", answered: false, current: false }],
    });
    expect(scope.can_step_back).toBeFalsy();
    expect(scope.checks_with_text).toBeUndefined();

    expect((await pane.answer(scope.id, { option_index: 0 })).status).toBe(200);
    const checks = (await pane.read())!;
    expect(checks).toMatchObject({ question: "Which checks should run before the push?", multi_select: true, can_step_back: true, checks_with_text: true });
    expect(checks.options.map((o) => o.label)).toEqual(["Unit tests", "Browser QA", "Lint", "Type your own answer"]);
    expect((await pane.answer(checks.id, { option_indices: [0, 1], custom_text: "typecheck" })).status).toBe(200);
    const tone = (await pane.read())!;
    expect(tone.options[0]).toEqual({ label: "Short", description: "Pi's ask_user questions show as chat cards." });
    expect((await pane.answer(tone.id, { step_index: 0 })).status).toBe(200);
    const again = (await pane.read())!;
    expect(again).toMatchObject({ question: "Which part should ship first?", default_option_index: 0 });
    expect((await pane.answer(again.id, { option_index: 0 })).status).toBe(200);
    const checksAgain = (await pane.read())!;
    expect(checksAgain).toMatchObject({ default_option_indices: [0, 1], default_custom_text: "typecheck" });
    expect((await pane.answer(checksAgain.id, { option_indices: [0, 1], custom_text: "typecheck" })).status).toBe(200);
    expect(pane.bridge.submits).toEqual([]);
    expect((await pane.answer((await pane.read())!.id, { custom_text: "Plain and short" })).status).toBe(200);

    expect(pane.bridge.submits).toEqual([{ ...fixture.accepted.request, createdAt: fixture.started.createdAt, sessionFile: pane.session } as PiAskSubmitRequest]);
    pane.bridge.state = { ...pane.bridge.state, flows: [] };
    appendFileSync(pane.session, JSON.stringify(fixture.transcript[4]) + "\n");
    pane.status = "idle";
    expect(await pane.read()).toBeNull();
  });
});

test("pi-ask navigation supports forward/back steps, skips, drafts, and rejects invalid moves", async () => {
  if (!posix) return;
  await withBridgedPane(async (pane) => {
    const first = (await pane.read())!;
    expect(first.steps?.map((s) => s.can_navigate ?? false)).toEqual([false, true, true]);
    expect(first.can_step_next).toBe(true);
    for (const choice of [{ step_next: true, option_index: 0 }, { step_next: true, step_back: true }, { step_next: true, step_index: 1 }]) {
      expect((await pane.answer(first.id, choice)).status).toBe(400);
    }
    expect((await pane.answer(first.id, { step_index: 2 })).status).toBe(200);
    const last = (await pane.read())!;
    expect(last.steps?.map((s) => s.answered)).toEqual([false, false, false]);
    expect(last.steps?.findIndex((s) => s.current)).toBe(2);
    expect(last.can_step_next ?? false).toBe(false);
    expect((await pane.answer(last.id, { step_next: true })).status).toBe(400);
    expect((await pane.answer(last.id, { step_index: 0 })).status).toBe(200);
    expect((await pane.answer((await pane.read())!.id, { step_next: true, draft: { option_indices: [], custom_text: "kept" } })).status).toBe(200);
    const second = (await pane.read())!;
    expect(second.steps?.findIndex((s) => s.current)).toBe(1);
    expect(second.steps?.map((s) => s.answered)).toEqual([true, false, false]);
    expect((await pane.answer(second.id, { step_back: true })).status).toBe(200);
    expect((await pane.read())?.default_custom_text).toBe("kept");
    expect(pane.bridge.submits).toEqual([]);
    expect(pane.keys).toEqual([]);
  });

  await withBridgedPane(async (pane) => {
    expect((await pane.answer((await pane.read())!.id, { custom_text: "" })).status).toBe(200);
    expect((await pane.answer((await pane.read())!.id, { step_back: true, draft: { option_indices: [], custom_text: "typecheck" } })).status).toBe(200);
    const scope = (await pane.read())!;
    expect(scope.steps!.map((s) => s.answered)).toEqual([false, true, false]);
    expect(scope.steps!.map((s) => s.can_navigate ?? false)).toEqual([false, true, true]);
    expect(scope.drafts_saved).toBe(true);
    expect((await pane.answer(scope.id, { step_index: 1 })).status).toBe(200);
    expect(await pane.read()).toMatchObject({ question: "Which checks should run before the push?", default_custom_text: "typecheck" });
    expect((await pane.answer((await pane.read())!.id, { step_index: 2 })).status).toBe(200);
    expect((await pane.answer((await pane.read())!.id, { step_back: true })).status).toBe(200);
    expect((await pane.answer((await pane.read())!.id, { option_indices: [], custom_text: "typecheck" })).status).toBe(200);
    expect((await pane.answer((await pane.read())!.id, { custom_text: "" })).status).toBe(200);
    expect(pane.bridge.submits.map((s) => s.response)).toEqual([{ kind: "answer", mode: "submit", answers: { checks: { values: [], customText: "typecheck" } } }]);
  });

  // Typed answer from composer keeps saved multi-select checks
  await withBridgedPane(async (pane) => {
    await pane.answer((await pane.read())!.id, { option_index: 0 });
    await pane.answer((await pane.read())!.id, { option_indices: [0, 1] });
    await pane.answer((await pane.read())!.id, { step_index: 1 });
    expect((await pane.answer((await pane.read())!.id, { custom_text: "typecheck" })).status).toBe(200);
    expect((await pane.answer((await pane.read())!.id, { option_index: 0 })).status).toBe(200);
    expect(pane.bridge.submits.map((s) => s.response)).toEqual([{
      kind: "answer", mode: "submit", answers: { scope: { values: ["server"] }, checks: { values: ["unit", "browser"], customText: "typecheck" }, tone: { values: ["short"] } },
    }]);
  });
});

test("an answer is refused when stale, out of range, reopened, or turned down by pi-ask", async () => {
  if (!posix) return;
  await withBridgedPane(async (pane) => {
    const scope = (await pane.read())!;
    expect((await pane.answer(scope.id, { option_index: 2 })).status).toBe(400);
    expect((await pane.answer(scope.id, { option_indices: [0] })).status).toBe(400);
    expect((await pane.answer(scope.id, { option_index: 1 })).status).toBe(200);
    expect((await pane.answer(scope.id, { option_index: 1 })).body.error?.code).toBe("prompt_changed");
    await pane.answer((await pane.read())!.id, { option_indices: [2] });

    pane.bridge.reply = fixture.refused.reply as PiAskSubmitReply;
    const refused = await pane.answer((await pane.read())!.id, { option_index: 1 });
    expect(refused.status).toBe(502);
    expect(refused.body.error?.code).toBe("reply_failed");

    pane.bridge.reply = { ok: false, error: "flow_not_found", message: "Ask flow is not active." };
    expect((await pane.answer((await pane.read())!.id, { option_index: 1 })).body.error?.code).toBe("prompt_changed");
    const expected = { kind: "answer" as const, mode: "submit" as const, answers: { scope: { values: ["client"] }, checks: { values: ["lint"] }, tone: { values: ["long"] } } };
    expect(pane.bridge.submits.map((s) => s.response)).toEqual([expected, expected]);
  });

  await withBridgedPane(async (pane) => {
    await pane.answer((await pane.read())!.id, { option_index: 0 });
    await pane.answer((await pane.read())!.id, { option_indices: [0] });
    const last = (await pane.read())!;
    const flow = pane.bridge.state.flows[0]!;
    pane.bridge.state = { ...pane.bridge.state, flows: [{ ...flow, createdAt: flow.createdAt + 1, questions: [{ ...flow.questions[0]!, prompt: "Ship to production?" }, ...flow.questions.slice(1)] }] };
    expect((await pane.answer(last.id, { option_index: 0 })).body.error?.code).toBe("prompt_changed");
    expect(pane.bridge.submits).toEqual([]);
    expect(await pane.read()).toMatchObject({ question: "Ship to production?", steps: [{ answered: false, current: true }, { answered: false }, { answered: false }] });
  });
});

test("the card follows pi's live branch, skips dropped forms, and handles Object.prototype question ids", async () => {
  if (!posix) return;
  await withBridgedPane(async (pane) => {
    appendFileSync(pane.session, JSON.stringify(fixture.transcript[4]) + "\n");
    pane.bridge.state.flows[0]!.createdAt += 1;
    pane.bridge.state.openCalls = ["toolu_feat1202ask"];
    expect(await pane.read()).toMatchObject({ question: "Which part should ship first?", title: "Release plan", steps: [{ label: "Scope" }, { label: "Checks" }, { label: "Tone" }] });
    pane.bridge.state.openCalls = [];
    expect(await pane.read()).toBeNull();
  });

  await withBridgedPane(async (pane) => {
    const live = pane.bridge.state.flows[0]!;
    pane.bridge.state.flows = [{ ...live, flowId: "tool:earlier", toolCallId: "earlier", createdAt: 1 }, { ...live, flowId: "flow:1:x", toolCallId: undefined, createdAt: 2 }, live];
    expect(await pane.read()).toMatchObject({ question: "Which part should ship first?", title: "Release plan", steps: [{ label: "Scope" }, { label: "Checks" }, { label: "Tone" }] });
  });

  await withBridgedPane(async (pane) => {
    const [scope, checks] = pane.bridge.state.flows[0]!.questions;
    pane.bridge.state.flows[0]!.questions = [{ ...scope!, id: "__proto__" }, { ...checks!, id: "constructor" }];
    const first = (await pane.read())!;
    expect(first.steps!.map((s) => s.answered)).toEqual([false, false]);
    expect((await pane.answer(first.id, { option_index: 0 })).status).toBe(200);
    const second = (await pane.read())!;
    expect(second.default_option_indices).toBeUndefined();
    expect((await pane.answer(second.id, { option_indices: [1] })).status).toBe(200);
    const answers = (pane.bridge.submits[0]!.response as { answers: Record<string, unknown> }).answers;
    expect(Object.hasOwn(answers, "__proto__")).toBe(true);
    expect(answers["__proto__"]).toEqual({ values: ["server"] });
    expect(answers["constructor"]).toEqual({ values: ["browser"] });
  });
});

test.each([
  ["no extension while blocked", { bridge: false }, (p: BridgedPane) => { expect(p.status).toBe("blocked"); }],
  ["answer form without tool call", {}, (p: BridgedPane) => { noCall(p); p.bridge.state.flows = [answerForm(p.bridge.state)]; }],
  ["mismatched sessionFile", {}, (p: BridgedPane) => { p.bridge.state.sessionFile = join(p.root, "other.jsonl"); }],
  ["unwritten session with answer form", { written: false }, (p: BridgedPane) => { p.bridge.state.flows = [answerForm(p.bridge.state)]; p.bridge.state.openCalls = []; }],
  ["unwritten session with broken bridge", { written: false }, (p: BridgedPane) => { p.bridge.broken = true; }],
  ["broken bridge with no call", {}, (p: BridgedPane) => { noCall(p); p.bridge.broken = true; }],
  ["other foreground pi holds answer form", { others: [PID + 7] }, (p: BridgedPane) => { noCall(p); p.bridge.state.flows = []; p.others.get(PID + 7)!.flows = [answerForm(p.bridge.state)]; }],
  ["form opens during screen read", {}, (p: BridgedPane) => { noCall(p); const form = answerForm(p.bridge.state); p.bridge.state.flows = []; p.onScreen = () => { p.bridge.state.flows = [form]; }; }],
  ["pi select screen with bridged extension idle", {}, (p: BridgedPane) => { noCall(p); p.screen = PI_SELECT; p.bridge.state.flows = []; }],
  ["pi select screen with bridged extension open", {}, (p: BridgedPane) => { noCall(p); p.screen = PI_SELECT; p.bridge.state.flows = [answerForm(p.bridge.state)]; }],
  ["form opens during last state check", {}, (p: BridgedPane) => { noCall(p); p.screen = PI_SELECT; p.bridge.state.flows = []; p.onState = () => { p.bridge.state.flows = [answerForm(p.bridge.state)]; }; }],
  ["open call on live branch without reported form", {}, (p: BridgedPane) => { noCall(p); p.bridge.state.flows = []; p.bridge.state.openCalls = ["toolu_feat1202ask"]; }],
  ["null openCalls with empty flows", {}, (p: BridgedPane) => { p.bridge.state.flows = []; p.bridge.state.openCalls = null; }],
  ["plain pi pane gets no generic card", { bridge: false }, (p: BridgedPane) => { noCall(p); p.bridge.state.flows = []; }],
] as const)("never falls back to guessed keys: %s", async (_label, opts, setup) => {
  if (!posix) return;
  await withBridgedPane(async (pane) => {
    setup(pane);
    await expectNoCardOrKeys(pane);
  }, opts as Parameters<typeof withBridgedPane>[1]);
});

test("pi native dialogs, OmO panes, and foreground races preserve safe routing", async () => {
  if (!posix) return;
  // Unbridged pi keeps its own native select dialog card
  await withBridgedPane(async (pane) => {
    pane.screen = PI_SELECT;
    const card = (await pane.read())!;
    expect(card).toMatchObject({ question: "Choose a color", options: [{ label: "Red" }, { label: "Blue" }] });
    expect((await pane.answer(card.id, { option_index: 0 })).status).toBe(200);
    expect(pane.keys).toEqual(["enter"]);
  }, { bridge: false });

  // OmO pane labelled `pi` by herdr keeps the generic fallback card
  await withBridgedPane(async (pane) => {
    noCall(pane);
    pane.argv = ["bun", "/home/u/lib/node_modules/omo-ai/bin/omo.js"];
    expect((await pane.read())?.fallback).toBe(true);
  }, { bridge: false });

  // Bridged pi coming to foreground during answer blocks key delivery
  await withBridgedPane(async (pane) => {
    noCall(pane);
    pane.screen = PI_SELECT;
    pane.foregroundList = [PID + 50];
    const card = (await pane.read())!;
    expect(card).toMatchObject({ question: "Choose a color" });
    pane.onScreen = () => { pane.foregroundList = [PID]; };
    expect((await pane.answer(card.id, { option_index: 0 })).body.error?.code).toBe("prompt_changed");
    expect(pane.keys).toEqual([]);
  });

  // Another bridged pi with an open form coming to foreground blocks key delivery
  await withBridgedPane(async (pane) => {
    noCall(pane);
    pane.screen = PI_SELECT;
    pane.others.get(PID + 9)!.flows = [answerForm(pane.bridge.state)];
    pane.foregroundList = [PID + 50];
    const card = (await pane.read())!;
    expect(card).toMatchObject({ question: "Choose a color" });
    pane.onScreen = () => { pane.foregroundList = [PID + 9]; };
    expect((await pane.answer(card.id, { option_index: 0 })).status).toBe(409);
    expect(pane.keys).toEqual([]);
  }, { others: [PID + 9] });

  // Bridged answer never leaves for a pi no longer in foreground
  await withBridgedPane(async (pane) => {
    pane.bridge.state.flows[0]!.questions = [pane.bridge.state.flows[0]!.questions[0]!];
    const card = (await pane.read())!;
    let reads = 0;
    pane.onState = () => { if (++reads === 2) pane.foreground = PID + 1; };
    expect((await pane.answer(card.id, { option_index: 0 })).status).toBe(409);
    expect(pane.bridge.submits).toEqual([]);
  });
});

test.each([
  ["no bridge", { bridge: false }, () => undefined],
  ["wrong sessionFile", {}, (p: BridgedPane) => { p.bridge.state.sessionFile = join(p.root, "other.jsonl"); }],
  ["wrong pid", {}, (p: BridgedPane) => { p.bridge.state.pid = PID + 1; }],
  ["multiple open calls", {}, (p: BridgedPane) => {
    p.bridge.state.flows = [p.bridge.state.flows[0]!, { ...p.bridge.state.flows[0]!, flowId: "tool:other", toolCallId: "other" }];
    p.bridge.state.openCalls = ["toolu_feat1202ask", "other"];
  }],
  ["empty openCalls", {}, (p: BridgedPane) => { p.bridge.state.openCalls = []; }],
  ["null openCalls", {}, (p: BridgedPane) => { p.bridge.state.openCalls = null; }],
  ["world-enterable socket dir", {}, (p: BridgedPane) => { chmodSync(join(p.root, "herdr-web-ui-ask"), 0o755); }],
  ["flow without toolCallId", {}, (p: BridgedPane) => { p.bridge.state.flows = [{ ...p.bridge.state.flows[0]!, toolCallId: undefined }]; }],
] as const)("no card when idle and fact disagrees: %s", async (_label, opts, change) => {
  if (!posix) return;
  await withBridgedPane(async (pane) => {
    pane.status = "idle";
    change(pane);
    expect(await pane.read()).toBeNull();
  }, opts);
});
