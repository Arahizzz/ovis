import { afterAll, describe, expect, it } from "bun:test";
import { agentRowTokens } from "./herdr-sidebar.ts";
import { handleMachineRequest } from "./machine-api.ts";
import type { MachineManager } from "./machines.ts";

const LARGE_DOWNLOAD = 64 * 1024 * 1024 + 1;
const PLAN_CARD = { id: "claude-plan:abc", agent: "claude", kind: "plan", title: "Plan", question: "Would you like to proceed?", options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null };
const FILE_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
const PAGE_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data:; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const FILE_FIXTURES: Record<string, [string, Record<string, string>]> = {
  ".mixed": ["<script>document.title = 'ran'</script>", { "content-type": "application/pdf, text/html" }],
  ".pdfparams": ["%PDF-1.7", { "content-type": "application/pdf;x=y, text/html" }],
  ".svg": ["<svg xmlns='http://www.w3.org/2000/svg'><script>parent.document.title = 'ran'</script></svg>", { "content-type": "image/svg+xml", "content-security-policy": "script-src *" }],
  ".loose": ["<script>fetch('https://example.invalid/')</script>", { "content-type": "text/html", "content-security-policy": "default-src *; script-src 'unsafe-inline' *" }],
  ".htmlparams": ["<svg xmlns='http://www.w3.org/2000/svg'><script>parent.document.title = 'ran'</script></svg>", { "content-type": "text/html;x=y, image/svg+xml" }],
  ".bare": ["<script>fetch('https://example.invalid/')</script>", { "content-type": "text/html; charset=utf-8" }],
  ".html": ["<script>parent.document.title = 'ran'</script>", { "content-type": "text/html", "content-security-policy": "script-src *", "x-content-type-options": "sniff" }],
};

const asked: (string | null)[] = [], promptAsked: (string | null)[] = [], historyAsked: (string | null)[] = [];
const commandsAsked: string[] = [], filesAsked: string[] = [], worktreesAsked: string[] = [], catalogAsked: string[] = [];
const faviconAsked: { search: string; authorization: string | null; cookie: string | null }[] = [];
const textAsked: { method: string; body: string; authorization: string | null; contentType: string | null }[] = [];
const diffAsked: { path: string; search: string; authorization: string | null; cookie: string | null; forwarded: string | null }[] = [];
const summaryAsked: { search: string; authorization: string | null }[] = [];

const remote = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url), path = url.pathname;
    if (path === "/api/pane/conversation/image") return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
    if (path === "/api/pane/conversation/tool-output") return new Response("complete remote output", { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (path === "/api/fs/file") {
      const hit = Object.entries(FILE_FIXTURES).find(([ext]) => (url.searchParams.get("path") ?? "").endsWith(ext));
      return hit ? new Response(hit[1][0], { headers: hit[1][1] }) : new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } });
    }
    if (path === "/api/browser/results/big") return new Response(new Uint8Array(LARGE_DOWNLOAD), { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename*=UTF-8''big.bin" } });
    if (path === "/api/session") return Response.json({ snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: "w1:p1", workspace_id: "w1", tab_id: "t1", agent: "claude", tokens: { quota: "off · private", eta: "soon" } }], agents: [] } });
    if (path === "/api/sessions/history") { historyAsked.push(request.headers.get("authorization")); return Response.json({ workspace_id: "w1", agent: "pi", cwd: "/work", sessions: [{ id: "s1", title: null, firstMessage: "a private prompt", startedAt: null, updatedAt: "2026-10-01T00:00:00.000Z", resume: null }] }); }
    if (path === "/api/pane/commands" || path === "/api/agent/commands") {
      commandsAsked.push(path);
      return url.searchParams.get("pane_id") === "busy" ? Response.json({ error: { code: "file_busy", message: "the skill folders did not answer in time" } }, { status: 503, headers: { "retry-after": "1" } }) : Response.json({ commands: [{ name: "deploy", description: "SECRET", source: "custom", id: "/work/.commandcode/commands/deploy.md" }] });
    }
    if (path === "/api/pane/files" || path === "/api/plugin/action" || path === "/api/pane/docs") {
      filesAsked.push(path);
      if (path === "/api/pane/docs") return Response.json({ root: "/work", documents: [{ path: "SECRET.md", size: 1, modified: "2026-11-01T00:00:00.000Z" }], truncated: false });
      return Response.json(path === "/api/pane/files" ? { files: [".env.SECRET"] } : { log_id: "plugin-log-1", status: "failed", exit_code: 1, output: "SECRET", opened_pane_id: null });
    }
    if (path === "/api/worktree/list") { worktreesAsked.push(path); return Response.json({ source: { repo_key: "repo" }, worktrees: [{ path: "/work-wt/SECRET", branch: "SECRET", open_workspace_id: null }] }); }
    if (path === "/api/fs/text") return request.text().then((body) => { textAsked.push({ method: request.method, body, authorization: request.headers.get("authorization"), contentType: request.headers.get("content-type") }); return Response.json({ error: { code: "stale_revision", message: "changed", revision: "b".repeat(64) } }, { status: 409 }); });
    if (path === "/api/fs/favicon") { faviconAsked.push({ search: url.search, authorization: request.headers.get("authorization"), cookie: request.headers.get("cookie") }); return Response.json({ icon: null }); }
    if (path === "/api/pane/summary") { summaryAsked.push({ search: url.search, authorization: request.headers.get("authorization") }); return Response.json({ server_time: "2026-11-12T10:00:00.000Z", summaries: { "w1:p1": { role: "assistant", text: "Done.", at: "2026-11-12T09:59:00Z", asked_at: null } } }, { headers: { "cache-control": "no-store" } }); }
    if (path === "/api/agent-catalog" || path === "/api/agents") { catalogAsked.push(url.search); return Response.json({ platform: "macos", agents: [] }); }
    if (path === "/api/pane/prompt") {
      promptAsked.push(url.searchParams.get("plan"));
      const screen = url.searchParams.get("plan") === "0" && url.searchParams.get("pane_id") !== "old";
      return Response.json({ prompt: screen ? { ...PLAN_CARD, body: "4. The last step that fits the pane." } : { ...PLAN_CARD, id: `${PLAN_CARD.id}.0123abcd`, body: "1. A secret step from the plan file.", plan_file: "/home/u/.claude/plans/p.md" }, suggestion: null, restored: null });
    }
    if (path.startsWith("/api/workspace/diff/") || path.startsWith("/api/workspace/git/")) { diffAsked.push({ path, search: url.search, authorization: request.headers.get("authorization"), cookie: request.headers.get("cookie"), forwarded: request.headers.get("x-forwarded-for") }); return Response.json({ files: [], total: 0, truncated: false }, { headers: { "set-cookie": "remote=1" } }); }
    const ifNoneMatch = request.headers.get("if-none-match"); asked.push(ifNoneMatch);
    return ifNoneMatch === '"v1"' ? new Response(null, { status: 304, headers: { etag: '"v1"', "x-server-time": "2026-11-05T10:00:00.000Z" } }) : Response.json({ source: "claude-transcript", turns: [] }, { headers: { etag: '"v1"' } });
  },
});
afterAll(() => remote.stop());

const manager = { endpoint: () => ({ url: `http://127.0.0.1:${remote.port}`, token: "remote-token" }), trackTerminal: () => () => undefined } as unknown as MachineManager;
const proxy = (path: string, opts: { init?: RequestInit; readOnly?: boolean; sidebar?: Parameters<typeof handleMachineRequest>[5] } = {}) =>
  handleMachineRequest(new Request(`http://127.0.0.1/api/machines/pc1/${path}`, opts.init), manager, undefined, undefined, opts.readOnly, opts.sidebar);
const statusAndCode = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code] as const;

describe("PC proxy", () => {
  it("carries a conversation's ETag both ways and passes an unchanged answer on as a bodyless 304", async () => {
    const first = await proxy("pane/conversation?pane_id=w1%3Ap1");
    expect([first.status, first.headers.get("etag")]).toEqual([200, '"v1"']);
    await first.json();
    const unchanged = await proxy("pane/conversation?pane_id=w1%3Ap1", { init: { headers: { "if-none-match": '"v1"' } } });
    expect([unchanged.status, unchanged.headers.get("etag"), unchanged.headers.get("x-server-time"), await unchanged.text(), asked]).toEqual([304, '"v1"', "2026-11-05T10:00:00.000Z", "", [null, '"v1"']]);
  });
});

it("passes a pane summary request to the PC with its query, for a watching device too, and its answer back", async () => {
  for (const readOnly of [false, true]) {
    const res = await proxy("pane/summary?pane_id=w1%3Ap1&pane_id=w1%3Ap2", { readOnly });
    expect([res.status, await res.json()]).toEqual([200, { server_time: "2026-11-12T10:00:00.000Z", summaries: { "w1:p1": { role: "assistant", text: "Done.", at: "2026-11-12T09:59:00Z", asked_at: null } } }]);
  }
  const expected = { search: "?pane_id=w1%3Ap1&pane_id=w1%3Ap2", authorization: "Bearer remote-token" };
  expect(summaryAsked).toEqual([expected, expected]);
});

it("suppresses profile refreshes for watching devices without suppressing them for drivers", async () => {
  for (const [path, readOnly] of [["agent-catalog?recheck=1", true], ["agent-catalog?recheck=1", false], ["agents", true], ["agents", false]] as const) expect((await proxy(path, { readOnly })).status).toBe(200);
  expect(catalogAsked).toEqual(["?profile-recheck=0", "?recheck=1", "?profile-recheck=0", ""]);
});

it("never forwards a PC's session history to a watching device, nor a route spelled with a trailing, doubled or encoded slash", async () => {
  const query = "?workspace_id=w1&agent=pi", watched = await proxy(`sessions/history${query}`, { readOnly: true });
  expect([watched.status, (await watched.text()).includes("a private prompt")]).toEqual([403, false]);
  for (const readOnly of [true, false]) for (const path of ["sessions/history/", "sessions//history", "sessions%2Fhistory", "sessions%2fhistory", "pane/commands/", "workspace/directories/"]) {
    expect([readOnly, path, (await proxy(`${path}${query}`, { readOnly })).status]).toEqual([readOnly, path, 404]);
  }
  expect(historyAsked).toEqual([]);
  const driven = await proxy(`sessions/history${query}`);
  expect([driven.status, JSON.stringify(await driven.json()).includes("a private prompt"), historyAsked]).toEqual([200, true, ["Bearer remote-token"]]);
});

it("never asks a PC for a pane's or a folder's command rows for a watching device (#2132)", async () => {
  for (const path of ["pane/commands?pane_id=w1:p1", "agent/commands?agent=claude"]) expect([path, ...await statusAndCode(await proxy(path, { readOnly: true }))]).toEqual([path, 403, "read_only"]);
  expect(commandsAsked).toEqual([]);
  const driven = await proxy("pane/commands?pane_id=w1:p1");
  expect([driven.status, JSON.stringify(await driven.json()).includes("SECRET"), commandsAsked]).toEqual([200, true, ["/api/pane/commands"]]);
});

it("carries a save to a PC's file with its body and the PC's credential, and its conflict back, but never for a watching device (#771)", async () => {
  const body = JSON.stringify({ pane_id: "w1:p1", path: "/work/notes.md", revision: "a".repeat(64), text: "new\n" });
  const put = (readOnly: boolean) => proxy("fs/text", { readOnly, init: { method: "PUT", body, headers: { origin: "http://127.0.0.1", "x-herdr-machine": "1", "content-type": "application/json" } } });
  expect([...await statusAndCode(await put(true)), textAsked]).toEqual([403, "read_only", []]);
  const driven = await put(false);
  expect(driven.status).toBe(409);
  expect(await driven.json()).toMatchObject({ error: { code: "stale_revision", revision: "b".repeat(64) } });
  expect(textAsked).toEqual([{ method: "PUT", body, authorization: "Bearer remote-token", contentType: "application/json" }]);
});

it("passes on a PC's 503 with its Retry-After, so the menu knows to ask again (#2254)", async () => {
  const busy = await proxy("pane/commands?pane_id=busy");
  expect([busy.headers.get("retry-after"), ...await statusAndCode(busy)]).toEqual(["1", 503, "file_busy"]);
});

it("never asks a PC for the paths under a pane's folder or a plugin run's output for a watching device (#2244)", async () => {
  const routes = ["pane/files?pane_id=w1:p1&q=env", "plugin/action?plugin_id=deploy&log_id=plugin-log-1", "pane/docs?pane_id=w1:p1"];
  for (const path of routes) expect([path, ...await statusAndCode(await proxy(path, { readOnly: true }))]).toEqual([path, 403, "read_only"]);
  expect(filesAsked).toEqual([]);
  for (const path of routes) { const d = await proxy(path); expect([path, d.status, JSON.stringify(await d.json()).includes("SECRET")]).toEqual([path, 200, true]); }
  expect(filesAsked).toEqual(["/api/pane/files", "/api/plugin/action", "/api/pane/docs"]);
});

it("never asks a PC for a repository's checkouts for a watching device (#2250)", async () => {
  expect([...await statusAndCode(await proxy("worktree/list?workspace_id=w1", { readOnly: true })), worktreesAsked]).toEqual([403, "read_only", []]);
  const driven = await proxy("worktree/list?workspace_id=w1");
  expect([driven.status, JSON.stringify(await driven.json()).includes("SECRET"), worktreesAsked]).toEqual([200, true, ["/api/worktree/list"]]);
});

it("passes on what an agent's tab of a PC's own browser downloaded as it comes, past the size of an answer held here", async () => {
  const res = await proxy("browser/results/big");
  expect([res.status, res.headers.get("content-disposition"), (await res.arrayBuffer()).byteLength]).toEqual([200, "attachment; filename*=UTF-8''big.bin", LARGE_DOWNLOAD]);
});

it("forwards conversation images and complete output, while rejecting arbitrary nested paths", async () => {
  const img = await proxy("pane/conversation/image?pane_id=w1:p1&ref=asset"), out = await proxy("pane/conversation/tool-output?pane_id=w1:p1&ref=call");
  expect([img.status, img.headers.get("content-type"), [...new Uint8Array(await img.arrayBuffer())], out.status, await out.text(), (await proxy("pane/conversation/unknown")).status])
    .toEqual([200, "image/png", [137, 80, 78, 71], 200, "complete remote output", 404]);
});

it("opens a PC's file from a navigation another site started, and keeps every other route to this app", async () => {
  const file = "fs/file?path=%2Ftmp%2Freport.pdf", crossSite = { "sec-fetch-site": "cross-site" };
  for (const site of ["cross-site", "same-site"]) {
    const r = await proxy(file, { init: { headers: { "sec-fetch-site": site, "sec-fetch-mode": "navigate" } } });
    expect([r.status, r.headers.get("content-type"), await r.text()]).toEqual([200, "application/pdf", "%PDF-1.7"]);
  }
  const head = await proxy(file, { init: { method: "HEAD", headers: { ...crossSite, "sec-fetch-mode": "navigate" } } });
  expect([head.status, head.headers.get("content-type")]).toEqual([200, "application/pdf"]);
  expect(await statusAndCode(await proxy(file, { init: { headers: { ...crossSite, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" } } }))).toEqual([403, "cross_site"]);
  for (const [path, init] of [
    ["fs/stat?path=%2Ftmp%2Freport.pdf", { headers: crossSite }], ["pane/conversation?pane_id=w1%3Ap1", { headers: crossSite }],
    [file, { method: "POST", headers: { ...crossSite, "x-herdr-machine": "1" } }], [file, { method: "PUT", headers: { origin: "https://evil.invalid", "sec-fetch-site": "same-origin" } }],
  ] as const) expect(await statusAndCode(await proxy(path, { init }))).toEqual([403, "invalid_origin"]);
});

it("regression: a PC's answer never runs as this app's origin, whatever type and policy it names", async () => {
  const nav = { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } };
  for (const [path, init, contentType, csp] of [
    ["fs/file?path=%2Ftmp%2Freport.html", nav, null, FILE_CSP], ["fs/file?path=%2Ftmp%2Freport.html&download=1", nav, null, FILE_CSP],
    ["fs/file?path=%2Ftmp%2Freport.html&render=1", undefined, "text/html; charset=utf-8", `script-src *, ${PAGE_CSP}`],
    ["fs/file?path=%2Ftmp%2Freport.loose&render=1", undefined, null, `default-src *; script-src 'unsafe-inline' *, ${PAGE_CSP}`],
    ["fs/file?path=%2Ftmp%2Freport.htmlparams&render=1", undefined, "text/html; charset=utf-8", PAGE_CSP],
    ["fs/file?path=%2Ftmp%2Freport.pdf", undefined, "application/pdf", null], ["fs/file?path=%2Ftmp%2Freport.pdfparams", { method: "GET" }, "application/pdf", null],
    ["fs/file?path=%2Ftmp%2Freport.pdfparams", { method: "HEAD" }, "application/pdf", null], ["fs/file?path=%2Ftmp%2Fchart.svg&render=1", undefined, "image/svg+xml", FILE_CSP],
    ["fs/file?path=%2Ftmp%2Freport.bare&render=1", undefined, null, PAGE_CSP], ["fs/file?path=%2Ftmp%2Freport.mixed", { method: "GET" }, null, FILE_CSP],
    ["fs/file?path=%2Ftmp%2Freport.mixed", { method: "HEAD" }, null, FILE_CSP], ["pane/conversation/tool-output?pane_id=w1:p1&ref=call", undefined, null, "sandbox; default-src 'none'"],
  ] as [string, RequestInit | undefined, string | null, string | null][]) {
    const res = await proxy(path, { init });
    expect([path, res.status, res.headers.get("content-security-policy"), res.headers.get("x-content-type-options")]).toEqual([path, 200, csp, "nosniff"]);
    if (contentType !== null) expect(res.headers.get("content-type")).toBe(contentType);
  }
});

it("asks a PC for a folder's project icon once, with the bridge's own credential, and only from this app", async () => {
  const search = `?root=${encodeURIComponent("/home/u/my app")}`, res = await proxy(`fs/favicon${search}`, { init: { headers: { cookie: "ovis_token=browser-secret" } } });
  expect([res.status, res.headers.get("cache-control"), await res.json(), faviconAsked]).toEqual([200, "no-store", { icon: null }, [{ search, authorization: "Bearer remote-token", cookie: null }]]);
  expect(await statusAndCode(await proxy(`fs/favicon${search}`, { init: { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } } }))).toEqual([403, "invalid_origin"]);
  expect(faviconAsked).toHaveLength(1);
});

it("refuses a path with an empty segment instead of forwarding it as another route", async () => {
  const before = asked.length;
  for (const path of ["pc1//fs/file?path=%2Fetc%2Fhostname", "pc1/fs//file?path=%2Fetc%2Fhostname", "pc1//session"]) expect((await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/${path}`), manager)).status).toBe(404);
  expect(asked.length).toBe(before);
});

it("forwards a repository diff or history read with its query and the bridge's own credential, and nothing of the browser's", async () => {
  const before = diffAsked.length, search = "?pane_id=w1%3Ap1&scope=commit&base=HEAD~1&path=dir%20with%20space%2Fa.txt", routes = ["diff/files", "diff/file", "diff/refs", "git/log", "git/branches", "git/show"];
  for (const route of routes) {
    const res = await proxy(`workspace/${route}${search}`, { init: { headers: { cookie: "ovis_token=browser-secret; ovis_device=device-secret", authorization: "Bearer browser-secret", "x-forwarded-for": "203.0.113.9" } } });
    expect([res.status, res.headers.get("set-cookie"), res.headers.get("cache-control"), await res.json()]).toEqual([200, null, "no-store", { files: [], total: 0, truncated: false }]);
  }
  expect(diffAsked.slice(before)).toEqual(routes.map((r) => ({ path: `/api/workspace/${r}`, search, authorization: "Bearer remote-token", cookie: null, forwarded: null })));
  for (const path of ["workspace/diff", "workspace/diff/file/extra", "workspace/diff/apply", "workspace/diffs/file", "workspace/git", "workspace/git/log/extra", "workspace/git/checkout"]) expect(await statusAndCode(await proxy(`${path}${search}`))).toEqual([404, "not_found"]);
  expect(await statusAndCode(await proxy(`workspace/diff/file${search}`, { init: { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } } }))).toEqual([403, "invalid_origin"]);
  expect(diffAsked.length).toBe(before + routes.length);
});

it("gives a watching device a PC's plan card without Claude's plan file, even from a PC that ignores the ask", async () => {
  const before = promptAsked.length;
  const poll = async (pane: string, readOnly: boolean) => { const r = await proxy(`pane/prompt?pane_id=${pane}`, { readOnly }); expect(r.status).toBe(200); return (await r.json()) as { prompt: Record<string, unknown> }; };
  for (const pane of ["w1%3Ap1", "old"]) {
    const watched = await poll(pane, true);
    expect(watched.prompt).toMatchObject({ kind: "plan", question: "Would you like to proceed?", options: [{ label: "Yes", description: null }] });
    expect(watched.prompt).not.toHaveProperty("plan_file");
    expect(JSON.stringify(watched)).not.toContain("secret step");
  }
  expect((await poll("w1%3Ap1", false)).prompt).toMatchObject({ plan_file: "/home/u/.claude/plans/p.md", body: "1. A secret step from the plan file." });
  expect(promptAsked.slice(before)).toEqual(["0", "0", null]);
});

it("passes a PC's session on without the token values this server's sidebar rows hide (#2160)", async () => {
  const rows = agentRowTokens(Bun.TOML.parse(`[ui.sidebar.agents]\nrows = [[{ token = "$quota", rules = [{ starts_with = "off", hide = true }] }, "$eta"]]`));
  const sidebar = { get: () => rows, subscribe: () => () => undefined };
  for (const readOnly of [true, false]) {
    const res = await proxy("session", { readOnly, sidebar }), text = await res.text();
    expect([res.status, text.includes("off · private"), (JSON.parse(text) as { snapshot: { panes: { tokens: unknown }[] } }).snapshot.panes[0]!.tokens]).toEqual([200, false, { eta: "soon" }]);
  }
  expect((await (await proxy("session", { init: { method: "OPTIONS", headers: { "x-herdr-machine": "1" } }, readOnly: true, sidebar })).text()).includes("off · private")).toBe(false);
  expect((await proxy("session", { init: { method: "HEAD" }, readOnly: true, sidebar })).status).toBe(200);
  expect((await (await proxy("session", { readOnly: true, sidebar: { get: () => null, subscribe: () => () => undefined } })).text()).includes("off · private")).toBe(true);
});
