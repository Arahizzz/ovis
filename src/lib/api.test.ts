import { afterEach, expect, it, jest } from "bun:test";
import { MAX_ATTACHMENT_BYTES } from "../../shared/attachments.ts";
import { NOTICE_VERSION } from "../../shared/telemetry-notice.ts";
import {
  ApiError, AttachmentTooLargeError, cancelUsageLogin, changeTelemetry, errorFrom, fapInterrupt,
  fetchAgentCatalog, fetchAgentKinds, fetchPanePromptState, fetchPaneSummaries, fetchTelemetry,
  movePaneBeside, requestRelay, SUMMARY_REQUEST_MS, swapPaneWith, uploadPaneImage, verifySourceBoot,
} from "./api.ts";
import { chatReadDeadlineMs } from "./chatReadDeadline.ts";
import { movingHerdrFocusOn } from "./followFocus.ts";
import { setCurrentLanguage } from "./i18n.ts";
import { DEFAULT_SETTINGS, telemetrySettingsSnapshot } from "./settings.ts";
import { withGlobals, withProperties } from "./test-helpers.ts";

const realFetch = globalThis.fetch;
const abortSignalStatics = Object.getOwnPropertyDescriptors(AbortSignal);
const STILL_HEIC = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63]);

afterEach(() => {
  globalThis.fetch = realFetch;
  Object.defineProperties(AbortSignal, { any: abortSignalStatics.any!, timeout: abortSignalStatics.timeout! });
  jest.useRealTimers();
});

const withoutAbortSignalStatics = (...names: ("any" | "timeout")[]) => {
  for (const name of names) Object.defineProperty(AbortSignal, name, { value: undefined, configurable: true });
};

function heldFetch() {
  const requests: { url: string; signal: AbortSignal; answer: (response: Response) => void }[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init!.signal!;
    requests.push({ url, signal, answer: resolve });
    const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (signal.aborted) fail(); else signal.addEventListener("abort", fail, { once: true });
  })) as typeof fetch;
  return requests;
}

it.each([
  ["en", "This PC is in an account. Add PCs from your account.", "That PC is in an account. Add it from that account."],
  ["ko", "이 PC는 계정에 연결돼 있어요. 계정에서 PC를 추가하세요.", "그 PC는 계정에 연결돼 있어요. 그 계정에서 추가하세요."],
  ["ja", "この PC はアカウントに接続されています。PC はアカウントから追加してください。", "その PC はアカウントに接続されています。そのアカウントから追加してください。"],
  ["zh", "这台 PC 已连接到账号。请从你的账号添加 PC。", "那台 PC 已连接到账号。请从对应的账号添加。"],
] as const)("code-based PC add refusals name the right PC in %s", async (language, source, target) => {
  setCurrentLanguage(language);
  try {
    for (const [code, detail] of [["pc_add_source_bound", source], ["pc_add_target_bound", target]] as const) {
      expect(await errorFrom("/api/machines/relay", Response.json({ error: { code, message: "Server fallback" } }, { status: 409 })))
        .toMatchObject({ status: 409, code, detail });
    }
  } finally { setCurrentLanguage("en"); }
});

it.each([
  ["an outcome", Response.json({ kind: "interrupted", session: "t7", outcome: "stopped" }), []],
  ["unavailable", Response.json({ error: { code: "unavailable" } }), []],
  ["waiting_human", Response.json({ error: { code: "waiting_human" } }), ["refused waiting_human"]],
  ["taken_over", Response.json({ error: { code: "taken_over" } }), ["refused taken_over"]],
  ["another refusal", Response.json({ error: { code: "unsupported" } }), ["key"]],
  ["an older PC", Response.json({ error: { code: "not_found" } }, { status: 404 }), ["key"]],
] as const)("a person's Stop through FAP answered with %s presses the Stop key only where FAP left it to the client", async (_answer, response, expected) => {
  const requests: unknown[] = [], done: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => { requests.push([url, JSON.parse(String(init.body))]); return response.clone(); }) as typeof fetch;
  await fapInterrupt("t7", "local", () => done.push("key"), (why) => done.push(`refused ${why}`));
  expect([done, requests]).toEqual([[...expected], [["/api/fap", { contract: "fap/1", verb: "interrupt", args: { session: "t7" } }]]]);
});

it("reports a refused cancellation instead of allowing a terminal handoff", async () => {
  globalThis.fetch = (async (_url: string) => Response.json({ error: { code: "login_not_found", message: "Not found" } }, { status: 404 })) as typeof fetch;
  await expect(cancelUsageLogin("fixture-login")).rejects.toMatchObject({ status: 404, code: "login_not_found" });
});

it("suppresses this PC's focus frames until swapPaneWith or movePaneBeside answers", async () => {
  for (const changed of [true, false]) {
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = (async (_url: string) => response.promise) as typeof fetch;
    const pending = swapPaneWith("source", "target", "office");
    try { expect([movingHerdrFocusOn("office"), movingHerdrFocusOn("local")]).toEqual([true, false]); }
    finally { response.resolve(Response.json({ ok: true, changed, reason: changed ? null : "same_pane", target_pane_id: "target" })); await pending; }
    expect(movingHerdrFocusOn("office")).toBe(false);
  }
  const response = Promise.withResolvers<Response>(), sent: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => { sent.push({ url, body: JSON.parse(String(init?.body)) }); return response.promise; }) as typeof fetch;
  const pending = movePaneBeside("source", "target", "up", "office");
  try { expect([movingHerdrFocusOn("office"), movingHerdrFocusOn("local")]).toEqual([true, false]); }
  finally { response.resolve(Response.json({ ok: true, changed: true, reason: null })); }
  expect(await pending).toEqual({ ok: true, changed: true, reason: null });
  expect(sent).toEqual([{ url: "/api/machines/office/pane/move", body: { pane_id: "source", target_pane_id: "target", side: "up" } }]);
  expect(movingHerdrFocusOn("office")).toBe(false);
});

it("filters agent menus for installed Copilot/Letta, missing/unsupported kinds, and older bridges without metadata", async () => {
  const requests: string[] = [];
  let payload: { kind: string; label: string; installed?: boolean }[] = [
    { kind: "copilot", label: "GitHub Copilot", installed: true },
    { kind: "hermes", label: "Hermes", installed: false },
    { kind: "unknown", label: "Unknown", installed: true },
    { kind: "claude", label: "Claude Code" },
  ];
  globalThis.fetch = (async (url: string) => { requests.push(url); return Response.json({ agents: payload }); }) as typeof fetch;

  expect(await fetchAgentKinds()).toEqual([payload[0]!, payload[3]!]);
  payload[0]!.installed = false;
  expect(await fetchAgentKinds()).toEqual([payload[3]!]);

  const copilot = { kind: "copilot", label: "GitHub Copilot" };
  payload = [copilot, { kind: "hermes", label: "Hermes", installed: false }];
  expect(await fetchAgentKinds("remote-pc")).toEqual([copilot]);

  const letta = { kind: "letta", label: "Letta Code", installed: true }, unsaid = { kind: "letta", label: "letta" };
  payload = [letta, { kind: "someagent", label: "someagent", installed: true }];
  expect(await fetchAgentKinds()).toEqual([letta]);
  payload = [{ ...letta, installed: false }];
  expect(await fetchAgentKinds()).toEqual([]);
  payload = [unsaid];
  expect(await fetchAgentKinds("remote-pc")).toEqual([unsaid]);
  expect(requests).toEqual(["/api/agents", "/api/agents", "/api/machines/remote-pc/agents", "/api/agents", "/api/agents", "/api/machines/remote-pc/agents"]);
});

it("enforces the 32 MB attachment limit before upload and sends files at the limit", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => { requests.push(url); return Response.json({ ok: true, path: "/work/.ovis/site.zip" }); }) as typeof fetch;

  for (const [size, name] of [[MAX_ATTACHMENT_BYTES + 1, "site.zip"], [40 * 1024 * 1024, "big.zip"]] as const) {
    const refused = await uploadPaneImage("p1", new File([new Uint8Array(size)], name, { type: "application/zip" })).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AttachmentTooLargeError);
    expect(refused).toMatchObject({ fileName: name, size });
    expect((refused as Error).message).toContain("32 MB");
  }
  expect([requests, MAX_ATTACHMENT_BYTES]).toEqual([[], 32 * 1024 * 1024]);
  expect(await uploadPaneImage("p1", new File([new Uint8Array(MAX_ATTACHMENT_BYTES)], "site.zip", { type: "application/zip" }))).toBe("/work/.ovis/site.zip");
  expect(requests).toEqual(["/api/pane/image"]);
});

it("re-encodes HEIC/JPEG photos up to 2048px and falls back to raw HEIC when 2D canvas is unavailable", async () => {
  const bodies: { content_type: string; name: string; data_base64: string }[] = [];
  const drawn: number[][] = [], encoded: unknown[][] = [], revoked: string[] = [];
  const sizes: [number, number][] = [[8064, 6048], [4032, 3024], [1024, 768]];
  globalThis.fetch = (async (_u: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, path: "/work/.ovis/paste.jpg" }); }) as typeof fetch;
  await withGlobals({
    Image: class { src = ""; naturalWidth = 0; naturalHeight = 0; async decode() { [this.naturalWidth, this.naturalHeight] = sizes.shift() ?? [1000, 800]; } },
    document: { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage: (_i: unknown, ...box: number[]) => drawn.push(box) }), toBlob: (res: (b: Blob) => void, ...fmt: unknown[]) => { encoded.push(fmt); res(new Blob(["jpeg"], { type: "image/jpeg" })); } }) },
  }, () => withProperties(URL, { createObjectURL: () => "blob:photo", revokeObjectURL: (u: string) => { revoked.push(u); } }, async () => {
    const paths = [
      await uploadPaneImage("p1", new File([STILL_HEIC], "IMG_0001.HEIC", { type: "image/heic" })),
      await uploadPaneImage("p1", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "IMG_3718.jpeg", { type: "image/jpeg" })),
      await uploadPaneImage("p1", new File([STILL_HEIC], "IMG_0002.HEIC", { type: "image/heic" })),
    ];
    expect(paths).toEqual(Array(3).fill("/work/.ovis/paste.jpg"));
  }));
  expect([drawn, encoded, revoked]).toEqual([[[0, 0, 2048, 1536], [0, 0, 2048, 1536], [0, 0, 1024, 768]], Array(3).fill(["image/jpeg", 0.85]), Array(3).fill("blob:photo")]);
  expect(bodies.map(({ content_type, name, data_base64 }) => [content_type, name, atob(data_base64)])).toEqual([["image/jpeg", "IMG_0001.jpg", "jpeg"], ["image/jpeg", "IMG_3718.jpg", "jpeg"], ["image/jpeg", "IMG_0002.jpg", "jpeg"]]);

  bodies.length = 0;
  let toBlobCalls = 0;
  globalThis.fetch = (async (_u: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, path: "/work/.ovis/IMG_0001.heic" }); }) as typeof fetch;
  await withGlobals({
    Image: class { src = ""; naturalWidth = 0; naturalHeight = 0; async decode() { this.naturalWidth = 1000; this.naturalHeight = 800; } },
    document: { createElement: () => ({ width: 0, height: 0, getContext: () => null, toBlob: (res: (b: Blob) => void) => { toBlobCalls++; res(new Blob(["blank-jpeg"], { type: "image/jpeg" })); } }) },
  }, () => withProperties(URL, { createObjectURL: () => "blob:photo", revokeObjectURL: () => {} }, async () => {
    expect(await uploadPaneImage("p1", new File([STILL_HEIC], "IMG_0001.HEIC", { type: "image/heic" }))).toBe("/work/.ovis/IMG_0001.heic");
  }));
  expect(toBlobCalls).toBe(0);
  expect(bodies.map(({ content_type, name, data_base64 }) => [content_type, name, Array.from(Uint8Array.from(atob(data_base64), (c) => c.charCodeAt(0)))])).toEqual([["image/heic", "IMG_0001.HEIC", Array.from(STILL_HEIC)]]);
});

it("posts the full safe telemetry snapshot and preserves API errors and 404 semantics", async () => {
  const settings = telemetrySettingsSnapshot({ ...DEFAULT_SETTINGS, terminalFontFamily: "Private Font Name", chatFontFamily: "Private Chat Font", usageHidden: ["account-identifier"] });
  const change = { notice_seen: true as const, notice_version: NOTICE_VERSION, settings };
  let url = "", init: RequestInit | undefined;
  globalThis.fetch = (async (u: string, i?: RequestInit) => { url = u; init = i; return Response.json({ enabled: true, blocked_by_env: false, notice_seen: true, next: null }); }) as typeof fetch;
  await changeTelemetry(change);
  const headers = new Headers(init?.headers);
  expect([url, init?.method, headers.get("content-type"), headers.get("x-herdr-update")]).toEqual(["/api/telemetry", "POST", "application/json", "1"]);
  expect(headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  expect(body).toEqual(change); expect(body).not.toHaveProperty("changed_settings");
  const s = body.settings as Record<string, unknown>;
  expect(Object.keys(s)).toHaveLength(50);
  expect(s).toMatchObject({ darkTheme: "codex", lightTheme: "codex", statusIndicators: "classic", terminalFontCustom: true, usageHiddenCount: 1 });
  for (const hidden of ["terminalFontFamily", "chatFontFamily", "usageHidden"]) expect(s).not.toHaveProperty(hidden);

  globalThis.fetch = (async (_url: string) => Response.json({ error: { code: "telemetry_failed", message: "Could not save" } }, { status: 500 })) as typeof fetch;
  const err500 = await changeTelemetry({ enabled: false }).catch((e: unknown) => e);
  expect(err500).toBeInstanceOf(ApiError);
  expect(err500).toMatchObject({ status: 500, code: "telemetry_failed", detail: "Could not save" });

  globalThis.fetch = (async (_url: string) => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 })) as typeof fetch;
  expect(await fetchTelemetry()).toBeNull();
  const err404 = await changeTelemetry({ enabled: true }).catch((e: unknown) => e);
  expect(err404).toBeInstanceOf(ApiError);
  expect(err404).toMatchObject({ status: 404, code: "not_found" });
});

it("asks a PC for its panes' summaries, and answers null each time a bridge has no summary route", async () => {
  const requests: string[] = [], summaries = { server_time: "2026-11-12T10:00:00.000Z", summaries: { "w1:p1": null } };
  globalThis.fetch = (async (url: string) => {
    requests.push(url);
    if (url.startsWith("/api/machines/old-pc/")) return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    if (url.startsWith("/api/machines/broken-pc/")) return Response.json({ error: { code: "summary_failed", message: "Could not read" } }, { status: 500 });
    return Response.json(summaries);
  }) as typeof fetch;
  expect(await fetchPaneSummaries("summary-pc", ["w1:p1", "w2:p3"])).toEqual(summaries);
  expect([await fetchPaneSummaries("old-pc", ["w1:p1"]), await fetchPaneSummaries("old-pc", ["w1:p1"])]).toEqual([null, null]);
  expect(await fetchPaneSummaries("broken-pc", ["w1:p1"]).catch((e: unknown) => e)).toMatchObject({ status: 500, code: "summary_failed" });
  expect(requests).toEqual([
    "/api/machines/summary-pc/pane/summary?pane_id=w1%3Ap1&pane_id=w2%3Ap3",
    "/api/machines/old-pc/pane/summary?pane_id=w1%3Ap1",
    "/api/machines/old-pc/pane/summary?pane_id=w1%3Ap1",
    "/api/machines/broken-pc/pane/summary?pane_id=w1%3Ap1",
  ]);
});

it.each([
  ["summary", SUMMARY_REQUEST_MS, () => fetchPaneSummaries("stalled-pc", ["w1:p1"]), { name: "AbortError" }, false],
  ["prompt", chatReadDeadlineMs("stalled-pc"), () => fetchPanePromptState("w1:p1", "stalled-pc"), { name: "TimeoutError" }, false],
  ["source boot", 20_000, () => verifySourceBoot("pc-2", new AbortController().signal), { name: "AbortError" }, true],
  ["relay start", 20_000, () => requestRelay("start"), { name: "TimeoutError", message: "No answer" }, true],
  ["agent catalog", 30_000, () => fetchAgentCatalog("local", new AbortController().signal), { name: "AbortError" }, true],
] as const)("aborts stalled %s request after its deadline", async (_label, deadlineMs, run, expectedError, stripStatics) => {
  if (stripStatics) withoutAbortSignalStatics("any", "timeout");
  jest.useFakeTimers();
  const requests = heldFetch();
  const pending = run().catch((e: unknown) => e);
  jest.advanceTimersByTime(deadlineMs - 1);
  expect(requests[0]!.signal.aborted).toBe(false);
  jest.advanceTimersByTime(1);
  expect(requests[0]!.signal.aborted).toBe(true);
  expect(await pending).toMatchObject(expectedError);
});

it("handles caller aborts, pre-aborted signals, release after completion, and untimed relay stop without AbortSignal statics", async () => {
  withoutAbortSignalStatics("any");
  const reqs1 = heldFetch(), c1 = new AbortController();
  const proof = verifySourceBoot("pc 2", c1.signal);
  expect(reqs1.map((r) => r.url)).toEqual(["/api/machines?verify_source_boot=pc%202"]);
  reqs1[0]!.answer(Response.json({ machines: [], verified_source_boot: { machine_id: "pc 2", boot_id: "boot-b" } }));
  expect(await proof).toEqual({ machines: [], boot_id: "boot-b" });
  c1.abort(); expect(reqs1[0]!.signal.aborted).toBe(false);

  withoutAbortSignalStatics("any", "timeout");
  jest.useFakeTimers();
  const reqs2 = heldFetch();
  const c2 = new AbortController(), cancelledBoot = verifySourceBoot("pc-2", c2.signal).catch((e: unknown) => e);
  c2.abort(); expect(await cancelledBoot).toMatchObject({ name: "AbortError" });
  const preAborted = new AbortController(); preAborted.abort();
  expect(await verifySourceBoot("pc-2", preAborted.signal).catch((e: unknown) => e)).toMatchObject({ name: "AbortError" });
  expect(reqs2[1]!.signal.aborted).toBe(true);

  const c3 = new AbortController(), cancelledCatalog = fetchAgentCatalog("local", c3.signal).catch((e: unknown) => e);
  c3.abort(); expect(await cancelledCatalog).toMatchObject({ name: "AbortError" });

  void requestRelay("stop").catch(() => undefined);
  jest.advanceTimersByTime(60_000);
  expect(reqs2.at(-1)!.signal.aborted).toBe(false);
});
