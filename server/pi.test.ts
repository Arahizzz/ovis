import { afterAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { defaultPiSessionDir, piExtensionCommands, piForegroundBridge, piPaneAgentDirs, piTranscriptInStore, piTranscriptPath, piUnwrittenHeaderId, unwrittenSession } from "./pi.ts";
import { piAgentDir } from "./pi-models.ts";
import { transcriptPage, piTranscriptImage } from "./conversation.ts";
import { tempTracker, withEnv, withTempDir } from "./server-test-helpers.ts";
import { turnStarts } from "./transcript-turns.ts";
import type { ConversationTurn } from "../shared/protocol.ts";

const tracker = tempTracker("herdr-pi-store-");
const root = tracker.make();
const store = join(root, "sessions");
const slug = join(store, `--${root.replace(/[\\/:]/g, "-")}--`);
mkdirSync(slug, { recursive: true });
afterAll(() => tracker.cleanup());

const canSymlink = (() => {
  const probe = join(root, "symlink-capability");
  try { symlinkSync(store, probe, "dir"); rmSync(probe); return true; }
  catch (error) { if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false; throw error; }
})();

const TS = "2026-09-30T00:00:02.000Z";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const pic = (bytes: Buffer | string, mimeType = "image/png") => ({ type: "image", mimeType, data: typeof bytes === "string" ? bytes : bytes.toString("base64") });
const msg = (id: string, parentId: string | null, message: Record<string, unknown>, timestamp = TS) => ({ type: "message", id, parentId, timestamp, message });
const userMsg = (id: string, parentId: string | null, content: unknown, timestamp = TS) => msg(id, parentId, { role: "user", content }, timestamp);
const asstMsg = (id: string, parentId: string, content: unknown[], extra: Record<string, unknown> = {}, timestamp = "2026-09-30T00:00:03.000Z") =>
  msg(id, parentId, { role: "assistant", model: "qwen-test", provider: "test", stopReason: "stop", ...extra, content }, timestamp);
const toolRes = (toolCallId: string, content: unknown[], id = `r-${toolCallId}`, parentId = "a1", timestamp = "2026-09-30T00:00:04.000Z") =>
  msg(id, parentId, { role: "toolResult", toolCallId, toolName: "read", content }, timestamp);
const piAgent = (value: string, agent = "pi", source = "herdr:pi") => ({ agent: "pi", agent_session: { agent, source, kind: "path", value } }) as never;

const session = (name: string, body: unknown[] = []) => {
  const path = join(slug, `${name}.jsonl`);
  writeFileSync(path, [{ type: "session", version: 3, id: name, timestamp: new Date().toISOString(), cwd: root }, ...body].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return path;
};

function makeProfile(name: string, filename?: string, subdir = "") {
  const profile = join(root, name), sessions = subdir ? join(profile, "sessions", subdir) : join(profile, "sessions");
  mkdirSync(sessions, { recursive: true });
  const target = filename ? join(sessions, filename) : "";
  if (target) writeFileSync(target, '{"type":"session"}\n');
  return { profile, sessions, target };
}

async function withExtSocket<T>(profile: string, pid: number, fetch: (req: Request) => Response, fn: (socket: string) => Promise<T>): Promise<T> {
  const sockets = join(profile, "herdr-web-ui-ask");
  mkdirSync(sockets, { recursive: true, mode: 0o700 });
  const socket = join(sockets, `${pid}.sock`);
  const server = Bun.serve({ unix: socket, fetch });
  try { return await fn(socket); } finally { await server.stop(true); }
}

describe("pi's session store holds the transcript a pane reads", () => {
  it("accepts in-store jsonl and refuses outside paths, directories, non-jsonl, and symlink escapes", () => {
    const path = session("inside");
    expect(piTranscriptInStore(path, store)).toBe(path);
    const outside = join(root, "elsewhere.jsonl");
    writeFileSync(outside, "{}\n");
    mkdirSync(join(slug, "dir.jsonl"), { recursive: true });
    const other = join(slug, "notes.txt");
    writeFileSync(other, "{}\n");
    for (const bad of [outside, join(store, "..", "elsewhere.jsonl"), store, join(root, "missing.jsonl"), join(slug, "dir.jsonl"), other]) {
      expect(piTranscriptInStore(bad, store)).toBeNull();
    }
    if (canSymlink) {
      const target = join(root, "target.jsonl"), link = join(slug, "link.jsonl");
      writeFileSync(target, "{}\n");
      symlinkSync(target, link);
      expect(piTranscriptInStore(link, store)).toBeNull();
    }
  });

  it("validates unwritten sessions, header IDs, symlinked directories, and env overrides", () => {
    expect(unwrittenSession(join(slug, "2026-10-06_fresh.jsonl"), store)).toEqual({ id: "2026-10-06_fresh", path: join(realpathSync(slug), "2026-10-06_fresh.jsonl") });
    expect(unwrittenSession(join(store, "new-cwd", "fresh.jsonl"), store)).toEqual({ id: "fresh", path: join(realpathSync(store), "new-cwd", "fresh.jsonl") });
    writeFileSync(join(slug, "plain"), "");
    for (const [candidate, s] of [
      [session("written"), store], [join(root, "missing.jsonl"), store], [join(store, "..", "missing.jsonl"), store],
      [join(slug, "fresh.txt"), store], ["fresh.jsonl", store], [join(root, "no-store", "fresh.jsonl"), join(root, "no-store")],
      [join(slug, "plain", "fresh.jsonl"), store],
    ] as const) expect(unwrittenSession(candidate, s)).toBeNull();

    const id = "12345678-1234-4123-8123-123456789abc";
    const unwritten = unwrittenSession(join(slug, `2026-10-12T22-06-12-992Z_${id}.jsonl`), store);
    expect(unwritten).not.toBeNull();
    expect(piUnwrittenHeaderId(unwritten!.path)).toBe(id);
    expect(piUnwrittenHeaderId(join(slug, `${id}.jsonl`))).toBeNull();

    if (canSymlink) {
      const dangling = join(slug, "dangling.jsonl");
      symlinkSync(join(root, "nowhere.jsonl"), dangling);
      expect(unwrittenSession(dangling, store)).toBeNull();
      mkdirSync(join(root, "outside-dir"), { recursive: true });
      symlinkSync(join(root, "outside-dir"), join(store, "escape"));
      expect(unwrittenSession(join(store, "escape", "fresh.jsonl"), store)).toBeNull();
      symlinkSync(join(root, "nowhere-dir"), join(store, "broken"));
      expect(unwrittenSession(join(store, "broken", "fresh.jsonl"), store)).toBeNull();
      const alias = join(root, "store-alias");
      symlinkSync(store, alias);
      expect(unwrittenSession(join(slug, "fresh.jsonl"), alias)).toEqual({ id: "fresh", path: join(realpathSync(slug), "fresh.jsonl") });
      expect(unwrittenSession(join(alias, "fresh.jsonl"), store)).toEqual({ id: "fresh", path: join(realpathSync(store), "fresh.jsonl") });
    }

    withEnv({ PI_CODING_AGENT_SESSION_DIR: store }, () => expect(defaultPiSessionDir()).toBe(store));
    withEnv({ PI_CODING_AGENT_DIR: root, PI_CODING_AGENT_SESSION_DIR: undefined }, () => expect(defaultPiSessionDir()).toBe(store));
  });
});

const conversation = [
  { type: "model_change", id: "m1", parentId: null, timestamp: "2026-09-30T00:00:00.000Z", provider: "test", modelId: "qwen-test" },
  { type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-09-30T00:00:00.000Z", thinkingLevel: "medium" },
  msg("s1", "t1", { role: "system", content: "instructions the chat must not show" }, "2026-09-30T00:00:01.000Z"),
  userMsg("u1", "s1", [{ type: "text", text: "fix the crash" }]),
  asstMsg("a1", "u1", [
    { type: "thinking", thinking: "the null check is missing" },
    { type: "text", text: "I'll add the guard." },
    { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/app.ts" } },
  ], { stopReason: "toolUse", usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, totalTokens: 420 } }),
  toolRes("c1", [{ type: "text", text: "export const app = null;" }], "r1"),
  asstMsg("a2", "r1", [{ type: "text", text: "Guarded. The crash came from a null export." }], { usage: { input: 150, output: 30, cacheRead: 300, cacheWrite: 0, totalTokens: 480 } }, "2026-09-30T00:00:05.000Z"),
];

describe("pi transcripts render as chat", () => {
  it("reads prompts, thinking, tool results, settings, agent-dir windows, errors, and /new switches", () => {
    const page = transcriptPage("pi-transcript", session("readable", conversation));
    expect(page.source).toBe("pi-transcript");
    expect(page.metadata).toEqual({ model: "qwen-test", reasoning_effort: "medium", context: { used: 480, window: null }, provider: "test" });
    expect(page.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    const [prompt, answer] = page.turns as [ConversationTurn, ConversationTurn];
    expect(prompt.parts).toEqual([{ kind: "text", text: "fix the crash" }]);
    expect(answer.parts.map((p) => p.kind)).toEqual(["thinking", "text", "tool", "text"]);
    const tool = answer.parts.find((p) => p.kind === "tool");
    if (tool?.kind !== "tool") throw new Error("expected a tool part");
    expect([tool.name, tool.summary, tool.output]).toEqual(["read", "src/app.ts", "export const app = null;"]);
    expect(JSON.stringify(page.turns)).not.toContain("instructions the chat must not show");

    const dirs = ["agent-a", "agent-b"].map((name, i) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { lwsa: { models: [{ id: "qwen-test", contextWindow: (i + 1) * 100_000 }] } } }));
      return dir;
    });
    const twoPath = session("two-dirs", [
      userMsg("u1", null, "first", "2026-09-30T00:00:01.000Z"),
      asstMsg("a1", "u1", [{ type: "text", text: "answer" }], { provider: "lwsa", usage: { totalTokens: 50_000 } }, "2026-09-30T00:00:02.000Z"),
      userMsg("u2", "a1", "second", "2026-09-30T00:00:03.000Z"),
    ]);
    const first = transcriptPage("pi-transcript", twoPath, {}, undefined, dirs[0]);
    const second = transcriptPage("pi-transcript", twoPath, {}, undefined, dirs[1]);
    expect(first.metadata.context).toEqual({ used: 50_000, window: 100_000 });
    expect(second.metadata.context).toEqual({ used: 50_000, window: 200_000 });
    expect(second.version).not.toBe(first.version);
    expect(transcriptPage("pi-transcript", twoPath, {}, undefined, dirs[0]).metadata.context).toEqual({ used: 50_000, window: 100_000 });

    const failed = transcriptPage("pi-transcript", session("failed", [userMsg("u1", null, "hello"), msg("a1", "u1", { role: "assistant", content: [], stopReason: "error", errorMessage: "401 unauthorized" }, "2026-09-30T00:00:03.000Z")]));
    expect(failed.turns[1]!.parts).toEqual([{ kind: "text", text: "Error: 401 unauthorized", failed: true }]);

    const before = transcriptPage("pi-transcript", session("first", conversation));
    const after = transcriptPage("pi-transcript", session("second", [userMsg("u1", null, "new topic", "2026-09-30T00:10:00.000Z")]));
    expect(after.history_id).not.toBe(before.history_id);
    expect(after.turns).toHaveLength(1);
    expect(() => transcriptPage("pi-transcript", join(slug, "second.jsonl"), { before: before.cursor! })).toThrow();
  });

  it("renders /compact summaries, hides off-branch compactions, and omits empty summaries", () => {
    const compacted = transcriptPage("pi-transcript", session("compacted", [
      userMsg("u1", null, "the first question", "2026-09-30T00:00:01.000Z"),
      { type: "compaction", id: "c1", parentId: "u1", timestamp: TS, summary: "## Session Goal\n- fold the older turns", firstKeptEntryId: "u1", tokensBefore: 178366 },
      userMsg("u2", "c1", "and now the next one", "2026-09-30T00:00:03.000Z"),
    ]));
    expect(compacted.turns.map((t) => t.parts.map((p) => p.kind))).toEqual([["text"], ["compact"], ["text"]]);
    expect(compacted.turns[1]!.parts[0]).toEqual({ kind: "compact", text: "## Session Goal\n- fold the older turns", tokens_before: 178366 });
    expect(compacted.turns[1]!.role).toBe("user");

    const navPath = session("compacted-then-navigated", [
      userMsg("u1", null, "the first question", "2026-09-30T00:00:01.000Z"),
      { type: "compaction", id: "c1", parentId: "u1", timestamp: TS, summary: "the fold on the branch left behind" },
      userMsg("u2", "c1", "a turn on that branch", "2026-09-30T00:00:03.000Z"),
    ]);
    expect(transcriptPage("pi-transcript", navPath).turns.filter((t) => t.parts.some((p) => p.kind === "compact"))).toHaveLength(1);
    appendFileSync(navPath, JSON.stringify(asstMsg("a2", "u1", [{ type: "text", text: "the answer in play" }], {}, "2026-09-30T00:10:00.000Z")) + "\n");
    expect(transcriptPage("pi-transcript", navPath).turns.map((t) => t.parts.map((p) => p.kind))).toEqual([["text"], ["text"]]);

    const emptyPath = session("compaction-empty", [
      userMsg("u1", null, "hello", "2026-09-30T00:00:01.000Z"),
      { type: "compaction", id: "c1", parentId: "u1", timestamp: TS, summary: "", firstKeptEntryId: "u1" },
    ]);
    expect(transcriptPage("pi-transcript", emptyPath).turns).toHaveLength(1);
  });
});

const asked = userMsg("u1", null, "what is in this screenshot?");
const callingRead = (id: string, extra: unknown[] = []) => asstMsg("a1", "u1", [{ type: "toolCall", id, name: "read", arguments: { path: "shot.png" } }, ...extra], { stopReason: "toolUse", usage: { input: 10, output: 1 } });
const withImage = (toolCallId: string, extra: unknown[] = []) => toolRes(toolCallId, [{ type: "text", text: "read 1 image" }, pic(PNG), ...extra]);

describe("a pi tool result's images reach the chat", () => {
  const imageOf = (part: unknown) => (part as Extract<ConversationTurn["parts"][number], { kind: "tool" }>).images;

  it("addresses, numbers, decodes, and filters tool-result images (including nested and off-branch/cleared)", () => {
    const path = session("image-result", [asked, callingRead("c1"), withImage("c1")]);
    const tool = transcriptPage("pi-transcript", path).turns[1]!.parts[0]!;
    expect(imageOf(tool)).toEqual([{ media_type: "image/png", ref: "pi:c1:0" }]);
    expect((tool as Extract<typeof tool, { kind: "tool" }>).output).toBe("read 1 image");
    const image = piTranscriptImage(path, "pi:c1:0");
    expect(image?.mediaType).toBe("image/png");
    expect(Buffer.from(image!.bytes).equals(PNG)).toBe(true);

    const many = session("image-many", [asked, callingRead("c1"), withImage("c1", [pic("PHN2Zz4=", "image/svg+xml"), pic("/9j/4AAQSkZJRg==", "image/jpeg")])]);
    expect(imageOf(transcriptPage("pi-transcript", many).turns[1]!.parts[0]!)).toEqual([{ media_type: "image/png", ref: "pi:c1:0" }, { media_type: "image/jpeg", ref: "pi:c1:1" }]);
    for (const ref of ["pi:c1:2", "pi:c1:9", "c1:0", "pi:c9:0"]) expect(piTranscriptImage(many, ref)).toBeNull();
    expect(piTranscriptImage(join(root, "nowhere.jsonl"), "pi:c1:0")).toBeNull();
    expect(piTranscriptImage(session("claude-shaped", [asked]), "pi:c1:0")).toBeNull();

    const nested = session("image-nested", [asked, callingRead("c1", [{ type: "toolResult", toolCallId: "c1", toolName: "read", content: [pic(PNG)] }])]);
    expect(imageOf(transcriptPage("pi-transcript", nested).turns[1]!.parts[0]!)).toEqual([{ media_type: "image/png", ref: "pi:c1:0" }]);
    expect(Buffer.from(piTranscriptImage(nested, "pi:c1:0")!.bytes).equals(PNG)).toBe(true);

    const offBranch = session("image-off-branch", [asked, callingRead("c1"), withImage("c1")]);
    expect(imageOf(transcriptPage("pi-transcript", offBranch).turns[1]!.parts[0]!)).toHaveLength(1);
    appendFileSync(offBranch, JSON.stringify(asstMsg("a9", "u1", [{ type: "text", text: "another answer entirely" }], { usage: { input: 5, output: 1 } }, "2026-09-30T00:20:00.000Z")) + "\n");
    expect(transcriptPage("pi-transcript", offBranch).turns.flatMap((t) => t.parts).some((p) => p.kind === "tool" && imageOf(p) !== undefined)).toBe(false);
    expect(piTranscriptImage(offBranch, "pi:c1:0")).toBeNull();

    const notRaster = session("image-not-raster", [asked, callingRead("c1"), toolRes("c1", [pic("PHN2Zz4=")])]);
    expect(imageOf(transcriptPage("pi-transcript", notRaster).turns[1]!.parts[0]!)).toBeUndefined();
    expect(piTranscriptImage(notRaster, "pi:c1:0")).toBeNull();

    const cleared = session("image-cleared", [asked, callingRead("c1"), withImage("c1"), { type: "custom", customType: "context_clear", id: "x1", parentId: "r-c1", timestamp: "2026-09-30T00:00:05.000Z" }]);
    expect(transcriptPage("pi-transcript", cleared).turns).toEqual([]);
    expect(piTranscriptImage(cleared, "pi:c1:0")).toBeNull();
  });

  it("serves a tool's picture only from the first result answering its call, never an orphan", () => {
    const again = toolRes("c1", [{ type: "text", text: "context_clear" }, pic(GIF, "image/gif")], "r2", "r-c1", "2026-09-30T00:00:05.000Z");
    const twice = session("image-answered-twice", [asked, callingRead("c1"), withImage("c1"), again]);
    expect(imageOf(transcriptPage("pi-transcript", twice).turns[1]!.parts[0]!)).toEqual([{ media_type: "image/png", ref: "pi:c1:0" }]);
    expect(piTranscriptImage(twice, "pi:c1:0")?.mediaType).toBe("image/png");

    const twiceNone = session("image-answered-twice-none", [asked, callingRead("c1"), toolRes("c1", [pic("PHN2Zz4=")]), again]);
    expect(imageOf(transcriptPage("pi-transcript", twiceNone).turns[1]!.parts[0]!)).toBeUndefined();
    expect(piTranscriptImage(twiceNone, "pi:c1:0")).toBeNull();

    const nestedTwice = session("image-nested-twice", [asked, callingRead("c1", [
      { type: "toolResult", toolCallId: "c1", toolName: "read", content: [pic(PNG)] },
      { type: "toolResult", toolCallId: "c1", toolName: "read", content: [pic(GIF, "image/gif")] },
    ])]);
    expect(imageOf(transcriptPage("pi-transcript", nestedTwice).turns[1]!.parts[0]!)).toEqual([{ media_type: "image/png", ref: "pi:c1:0" }]);
    expect(piTranscriptImage(nestedTwice, "pi:c1:0")?.mediaType).toBe("image/png");
    expect(piTranscriptImage(nestedTwice, "pi:c1:1")).toBeNull();

    const calledAgain = session("image-called-again", [asked, callingRead("c1"), toolRes("c1", [{ type: "text", text: "nothing to read" }], "r1"), { ...callingRead("c1"), id: "a2", parentId: "r1" }, { ...withImage("c1"), id: "r2", parentId: "a2" }]);
    expect(transcriptPage("pi-transcript", calledAgain).turns.flatMap((t) => t.parts).flatMap((p) => p.kind === "tool" ? imageOf(p) ?? [] : [])).toEqual([{ media_type: "image/png", ref: "pi:c1:0" }]);
    expect(piTranscriptImage(calledAgain, "pi:c1:0")?.mediaType).toBe("image/png");

    const orphan = session("image-orphan", [asked, callingRead("c1"), { ...withImage("c2"), id: "r-c2", parentId: "a1" }]);
    expect(transcriptPage("pi-transcript", orphan).turns.flatMap((t) => t.parts).some((p) => p.kind === "tool" && imageOf(p) !== undefined)).toBe(false);
    expect(piTranscriptImage(orphan, "pi:c2:0")).toBeNull();
  });
});

describe("the pictures sent to pi reach the chat", () => {
  const answer = (id: string, parentId: string, text: string) => asstMsg(id, parentId, [{ type: "text", text }]);
  const parts = (path: string) => transcriptPage("pi-transcript", path).turns.map((t) => t.parts.map((p) => p.kind === "text" ? p.text : p.kind === "image" ? `${p.media_type} ${p.ref}` : p.kind));

  it("shows prompt pictures, opens turns at picture-only prompts, hides off-branch/cleared, and handles JSON escapes", () => {
    const path = session("prompt-pictures", [
      userMsg("u1", null, [pic(PNG)]), answer("a1", "u1", "a pixel"),
      userMsg("u2", "a1", [{ type: "text", text: "and these?" }, pic(Buffer.from("<svg/>"), "image/svg+xml"), pic(Buffer.from("not a picture")), pic(GIF, "image/gif")]),
      answer("a2", "u2", "a gif"),
    ]);
    expect(parts(path)).toEqual([["image/png pi-prompt:u1:0"], ["a pixel"], ["image/gif pi-prompt:u2:0", "and these?"], ["a gif"]]);
    expect(JSON.stringify(transcriptPage("pi-transcript", path).turns)).not.toContain(PNG.toString("base64"));
    expect(Buffer.from(piTranscriptImage(path, "pi-prompt:u1:0")!.bytes).equals(PNG)).toBe(true);
    expect(piTranscriptImage(path, "pi-prompt:u2:0")?.mediaType).toBe("image/gif");
    for (const ref of ["pi-prompt:u2:1", "pi-prompt:a1:0", "pi-prompt:u1", "pi-prompt:../u1:0"]) expect(piTranscriptImage(path, ref)).toBeNull();

    const rows = [userMsg("u1", null, [{ type: "text", text: "first" }]), answer("a1", "u1", "one"), userMsg("u2", "a1", [pic(PNG)]), answer("a2", "u2", "two")].map((r) => JSON.stringify(r));
    const bytes = Buffer.from(rows.join("\n"));
    const second = rows[0]!.length + rows[1]!.length + 2;
    expect(turnStarts(bytes, "pi-transcript")).toEqual([0, second]);
    expect(turnStarts(bytes, "omp-transcript")).toEqual([0, second]);

    const left = session("prompt-picture-left", [userMsg("u1", null, [pic(PNG)]), answer("a1", "u1", "a pixel")]);
    expect(parts(left)).toEqual([["image/png pi-prompt:u1:0"], ["a pixel"]]);
    appendFileSync(left, JSON.stringify(userMsg("u9", null, [{ type: "text", text: "start over" }])) + "\n");
    expect(parts(left)).toEqual([["start over"]]);
    expect(piTranscriptImage(left, "pi-prompt:u1:0")).toBeNull();

    const clearRec = { type: "custom", customType: "context_clear", id: "x1", parentId: "a1", timestamp: "2026-09-30T00:00:04.000Z" };
    const cleared = session("prompt-picture-cleared", [userMsg("u1", null, [pic(PNG)]), answer("a1", "u1", "a pixel"), clearRec]);
    expect(parts(cleared)).toEqual([]);
    expect(piTranscriptImage(cleared, "pi-prompt:u1:0")).toBeNull();

    const respell = (p: string, from: string, to: string) => { const t = readFileSync(p, "utf8"); expect(t).toContain(from); writeFileSync(p, t.replace(from, to)); return p; };
    const escapedClear = respell(session("prompt-picture-escaped-clear", [userMsg("u1", null, [pic(PNG)]), answer("a1", "u1", "a pixel"), clearRec]), '"customType":"context_clear"', '"customType":"context\\u005fclear"');
    expect(parts(escapedClear)).toEqual([]);
    expect(piTranscriptImage(escapedClear, "pi-prompt:u1:0")).toBeNull();
    const escapedId = respell(session("prompt-picture-escaped-id", [userMsg("u1", null, [pic(PNG)]), answer("a1", "u1", "a pixel")]), '"id":"u1"', '"id":"\\u00751"');
    expect(parts(escapedId)).toEqual([["image/png pi-prompt:u1:0"], ["a pixel"]]);
    expect(Buffer.from(piTranscriptImage(escapedId, "pi-prompt:u1:0")!.bytes).equals(PNG)).toBe(true);
  });
});

it("resolves pane profile, session-dir overrides, npm bundle/renamed argv, and fresh unwritten profiles", async () => {
  const { profile, target } = makeProfile("compound-profile", "resumed-profile.jsonl");
  await withEnv({ PI_CODING_AGENT_DIR: join(root, "bridge-default") }, async () => {
    expect(await piTranscriptPath("pi-profile-pane", undefined, {
      agent: piAgent(target), processes: [{ pid: 777, argv: ["/usr/bin/pi"] }], environOf: () => [`PI_CODING_AGENT_DIR=${profile}`], home: root,
    })).toEqual({ path: target, agentDir: profile, identity: expect.any(String) });
  });

  for (const [name, pid, argv] of [["profile-a", 790, ["pi.exe"]], ["profile-b", 791, ["bun", "/opt/pi.cjs"]]] as [string, number, string[]][]) {
    const p = makeProfile(name, `${name}.jsonl`);
    expect(await piTranscriptPath("pane", join(root, "bridge-default"), {
      agent: piAgent(p.target), processes: [{ pid, argv }], environOf: () => [`PI_CODING_AGENT_DIR=${p.profile}`], home: root,
    })).toEqual({ path: p.target, agentDir: p.profile, identity: expect.any(String) });
  }
  const sessionDir = join(root, "direct-session-dir");
  mkdirSync(sessionDir, { recursive: true });
  const explicit = join(sessionDir, "explicit.jsonl");
  writeFileSync(explicit, '{"type":"session"}\n');
  expect(await piTranscriptPath("pane", join(root, "bridge-default"), {
    agent: piAgent(explicit), processes: [{ pid: 792, argv: ["/usr/bin/pi"] }], environOf: () => [`PI_CODING_AGENT_SESSION_DIR=${sessionDir}`], home: root,
  })).toEqual({ path: explicit, agentDir: join(root, ".pi", "agent"), identity: expect.any(String) });

  const npm = makeProfile("npm-profile", "npm.jsonl");
  const officialEntry = "/home/test/.local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
  for (const [pid, argv, env, home] of [
    [810, ["/usr/bin/node", officialEntry], [`PI_CODING_AGENT_DIR=${npm.profile}`], root],
    [811, ["pi", "--offline"], [`PI_CODING_AGENT_DIR=${npm.profile}`], root],
    [812, ["/usr/bin/pi"], [`USERPROFILE=${root}`, "PI_CODING_AGENT_DIR=~/npm-profile"], join(root, "bridge-home")],
  ] as [number, string[], string[], string][]) {
    expect(await piTranscriptPath("pane", undefined, {
      agent: piAgent(npm.target), processes: [{ pid, argv }], environOf: () => env, home,
    })).toEqual({ path: npm.target, agentDir: npm.profile, identity: expect.any(String) });
  }

  const fresh = makeProfile("fresh-profile");
  const reported = join(fresh.sessions, "--fresh-project--", "fresh.jsonl");
  expect(await piTranscriptPath("fresh-pi-pane", join(root, "bridge-default", "sessions"), {
    agent: piAgent(reported), processes: [{ pid: 799, argv: ["/usr/bin/pi"] }], environOf: () => [`PI_CODING_AGENT_DIR=${fresh.profile}`], home: root,
  })).toEqual({ unwritten: { id: "fresh", path: join(realpathSync(fresh.sessions), "--fresh-project--", "fresh.jsonl") } });

  const stale = makeProfile("stale-default", "stale.jsonl");
  expect(await piTranscriptPath("pane", stale.sessions, {
    agent: piAgent(stale.target), processes: [{ pid: 800, argv: ["/usr/bin/pi"] }], environOf: () => [`PI_CODING_AGENT_DIR=${join(root, "different-profile")}`], home: root,
  })).toBeNull();
});

it.skipIf(process.platform !== "linux")("recovers Pi argv and process HOME from a live PID when Herdr omits argv", async () => {
  const processHome = join(root, "pane-home"), profile = join(processHome, "custom-agent"), sessions = join(profile, "sessions");
  mkdirSync(sessions, { recursive: true });
  const target = join(sessions, "pid-profile.jsonl");
  writeFileSync(target, '{"type":"session"}\n');
  const bridgeHome = join(root, "bridge-home");
  const child = Bun.spawn(["/bin/bash", "-c", "exec -a pi /bin/sleep 30"], {
    cwd: root, env: { HOME: processHome, PATH: "/usr/bin:/bin", PI_CODING_AGENT_DIR: "~/custom-agent" }, stdout: "ignore", stderr: "ignore",
  });
  try {
    for (const deadline = Date.now() + 2_000;;) {
      try { if (readFileSync(`/proc/${child.pid}/cmdline`, "utf8").startsWith("pi\0")) break; } catch { }
      if (Date.now() > deadline) throw new Error("isolated Pi-shaped process did not exec");
      await Bun.sleep(10);
    }
    expect(await piTranscriptPath("pane", join(bridgeHome, ".pi", "agent", "sessions"), {
      agent: piAgent(target), processes: [{ pid: child.pid, name: "pi", cwd: root }], home: bridgeHome,
    })).toEqual({ path: target, agentDir: profile, identity: expect.any(String) });
  } finally { child.kill(); await child.exited; }
});

it("scopes custom profiles to canonical stores, rejects unverified/ambiguous configs, and falls back when argv is unavailable", async () => {
  const { profile, sessions: profileStore, target } = makeProfile("profile-identity", "active.jsonl");
  const agent = piAgent(target), processes = [{ pid: 781, argv: ["pi"] }], environOf = () => [`PI_CODING_AGENT_DIR=${profile}`];
  const defaultSession = session("default-profile");
  expect(await piTranscriptPath("pane", store, { agent: piAgent(defaultSession), processes, environOf: () => null, home: root })).toEqual({ path: defaultSession, agentDir: null, identity: expect.any(String) });
  expect(await piTranscriptPath("pane", undefined, { agent, processes, environOf, home: root })).toEqual({ path: target, agentDir: profile, identity: expect.any(String) });
  expect(await piTranscriptPath("pane", undefined, { agent: piAgent(target, "omp", "herdr:omp"), processes, environOf, home: root })).toBeNull();
  expect(await piTranscriptPath("pane", undefined, { agent, processes: [{ pid: 782, argv: ["shell"] }], environOf, home: root })).toBeNull();
  expect(await piTranscriptPath("pane", join(root, "default-sessions"), { agent, processes, environOf: () => null, home: root })).toBeNull();

  const other = makeProfile("other-profile");
  const twoProcs = [{ pid: 781, argv: ["pi"] }, { pid: 783, argv: ["pi"] }];
  expect(await piTranscriptPath("pane", undefined, { agent, processes: twoProcs, environOf: (pid) => [`PI_CODING_AGENT_DIR=${pid === 781 ? profile : other.profile}`], home: root })).toBeNull();
  expect(await piTranscriptPath("pane", undefined, { agent, processes: twoProcs, environOf: (pid) => [`PI_CODING_AGENT_SESSION_DIR=${profileStore}`, `PI_CODING_AGENT_DIR=${pid === 781 ? profile : other.profile}`], home: root })).toEqual({ path: target, agentDir: null, identity: expect.any(String) });
  expect(await piTranscriptPath("pane", undefined, { agent, processes, environOf: () => [`PI_CODING_AGENT_DIR=${pathToFileURL(profile).href}`], home: root })).toEqual({ path: target, agentDir: profile, identity: expect.any(String) });

  if (canSymlink) {
    const alias = join(root, "profile-alias");
    symlinkSync(profile, alias, "dir");
    try {
      expect(await piTranscriptPath("pane", undefined, { agent, processes: twoProcs, environOf: (pid) => [`PI_CODING_AGENT_DIR=${pid === 781 ? profile : alias}`], home: root })).toEqual({ path: target, agentDir: profile, identity: expect.any(String) });
    } finally { rmSync(alias, { force: true }); }
    const escaped = join(root, "escaped.jsonl"), link = join(profileStore, "escape.jsonl");
    writeFileSync(escaped, '{"type":"session"}\n');
    symlinkSync(escaped, link);
    expect(await piTranscriptPath("pane", undefined, { agent: piAgent(link), processes, environOf, home: root })).toBeNull();
  }

  const unverified = session("unverified-process");
  const custom = makeProfile("unverified-profile", "custom.jsonl");
  const opts = { processes: [{ pid: 802, name: "pi" }], argvOf: () => null, environOf: () => null, home: root };
  expect(await piTranscriptPath("pane", store, { ...opts, agent: piAgent(unverified) })).toEqual({ path: unverified, agentDir: null, identity: expect.any(String) });
  expect(await piTranscriptPath("pane", store, { ...opts, agent: piAgent(custom.target) })).toBeNull();
  await withEnv({ PI_CODING_AGENT_DIR: root }, async () => {
    expect(await piTranscriptPath("pane", store, { ...opts, agent: piAgent(unverified) })).toEqual({ path: unverified, agentDir: piAgentDir(), identity: expect.any(String) });
    expect(await piTranscriptPath("pane", store, { ...opts, processes: [], agent: piAgent(unverified) })).toEqual({ path: unverified, agentDir: root, identity: expect.any(String) });
  });

  const cliTarget = session("cli-session-dir");
  expect(await piTranscriptPath("pane", store, { agent: piAgent(cliTarget), processes: [{ pid: 801, argv: ["/usr/bin/pi", "--session-dir", join(root, "other")] }], environOf: () => [], home: root })).toBeNull();

  const customDir = join(root, "custom-pi-profile");
  for (const argv of [["/usr/bin/pi", "--session-dir", "/elsewhere"], ["/usr/bin/pi", "--session-dir=/elsewhere"], ["/usr/bin/pi"]]) {
    const found = await piPaneAgentDirs("pane", { processes: [{ pid: 901, argv }], environOf: () => [`PI_CODING_AGENT_DIR=${customDir}`], home: root });
    expect(found.pids).toEqual([901]);
    expect(found.agentDirs).toContain(customDir);
    expect(found.agentDirs).toContain(piAgentDir());
  }
});

it.skipIf(process.platform === "win32")("offers extension commands and foreground bridge sockets for the pane's sole pi", async () => {
  await withTempDir("pic-", async (profile) => {
    let status = 200;
    let answer: unknown = { version: 1, pid: 840, commands: [
      { name: "team", description: "Start specialist agents", scope: "user", origin: "top-level" },
      { name: "ponytail", scope: "user", origin: "package" },
      { name: "deploy", description: "Deploy", scope: "project", origin: "top-level" },
      { name: "model", scope: "user", origin: "top-level" },
      { name: "model:2", scope: "user", origin: "top-level" },
      { name: "", scope: "user", origin: "top-level" },
      { name: "two words", scope: "user", origin: "top-level" },
    ] };
    await withExtSocket(profile, 840, (req) => new URL(req.url).pathname === "/v1/commands" ? Response.json(answer, { status }) : new Response(null, { status: 404 }), async () => {
      const processes = [{ pid: 840, argv: ["/usr/bin/pi"] }];
      const options = { processes, processesAfter: async () => processes, environOf: () => [`PI_CODING_AGENT_DIR=${profile}`], home: root };
      expect(await piExtensionCommands("pane", undefined, options)).toEqual([
        { name: "team", description: "Start specialist agents", source: "user" },
        { name: "ponytail", description: "", source: "plugin" },
        { name: "deploy", description: "Deploy", source: "project" },
        { name: "model:2", description: "", source: "user" },
      ]);
      expect(await piExtensionCommands("pane", undefined, { ...options, processesAfter: async () => [{ pid: 843, argv: ["bash"] }] })).toBeNull();
      expect(await piExtensionCommands("pane", undefined, { ...options, processesAfter: async () => [...processes, { pid: 844, argv: ["/usr/bin/pi"] }] })).toBeNull();
      answer = { version: 1, pid: 840, commands: null };
      expect(await piExtensionCommands("pane", undefined, options)).toBeNull();
      answer = { version: 1, pid: 841, commands: [] };
      expect(await piExtensionCommands("pane", undefined, options)).toBeNull();
      status = 404;
      expect(await piExtensionCommands("pane", undefined, options)).toBeNull();
      status = 200;
      answer = { version: 1, pid: 840, commands: [] };
      expect(await piExtensionCommands("pane", undefined, options)).toEqual([]);
      expect(await piExtensionCommands("pane", undefined, { ...options, processes: [{ pid: 840, argv: ["bash"] }] })).toBeNull();
      expect(await piExtensionCommands("pane", undefined, { ...options, processes: [...processes, { pid: 842, argv: ["/usr/bin/pi"] }] })).toBeNull();
    });
  });

  await withTempDir("pif-", async (profile) => {
    await withExtSocket(profile, 850, () => new Response(null, { status: 404 }), async (socket) => {
      const pi = { pid: 850, argv: ["/usr/bin/pi"] };
      let after = [pi];
      const options = { processes: [pi], processesAfter: async () => after, environOf: () => [`PI_CODING_AGENT_DIR=${profile}`], home: root };
      const found = (await piForegroundBridge("pane", undefined, options))!;
      expect({ pid: found.pid, socket: found.socket }).toEqual({ pid: 850, socket });
      expect(await found.still()).toBe(true);
      after = [{ pid: 851, argv: ["/usr/bin/pi"] }];
      expect(await found.still()).toBe(false);
      after = [pi, { pid: 851, argv: ["/usr/bin/pi"] }];
      expect(await found.still()).toBe(false);
      expect(await piForegroundBridge("pane", undefined, { ...options, processes: [pi, { pid: 851, argv: ["/usr/bin/pi"] }] })).toBeNull();
      expect(await piForegroundBridge("pane", undefined, { ...options, processes: [{ pid: 850, argv: ["bash"] }] })).toBeNull();
      expect(await piForegroundBridge("pane", undefined, { ...options, environOf: () => [`PI_CODING_AGENT_DIR=${join(profile, "elsewhere")}`] })).toBeNull();
    });
  });
});

it.skipIf(process.platform === "win32")("reads extension-reported sessions when herdr reports none, including gentle-shell panes (#2935, #4198)", async () => {
  const { profile, sessions, target: written } = makeProfile("core-profile", "2026-11-05T09-00-00-000Z_0b0e7f1c-3c62-4a51-9b5e-5d1f2a3b4c5d.jsonl", "--core-project--");
  let state: { pid: number; sessionFile: string | null } = { pid: 830, sessionFile: written };
  await withExtSocket(profile, 830, () => Response.json({ version: 1, flows: [], openCalls: [], ...state }), async () => {
    const processes = [{ pid: 830, argv: ["/usr/bin/pi"] }];
    const options = { agent: { agent: "pi", agent_status: "idle" } as never, processes, processesAfter: async () => processes, environOf: () => [`PI_CODING_AGENT_DIR=${profile}`], home: root };
    expect(await piTranscriptPath("core-pane", undefined, options)).toEqual({ path: written, agentDir: profile, identity: expect.any(String) });
    const fresh = join(sessions, "2026-11-05T09-01-00-000Z_1b0e7f1c-3c62-4a51-9b5e-5d1f2a3b4c5d.jsonl");
    state = { pid: 830, sessionFile: fresh };
    expect(await piTranscriptPath("core-pane", undefined, options)).toEqual({ unwritten: { id: basename(fresh, ".jsonl"), path: join(realpathSync(sessions), basename(fresh)) } });
    const outside = join(root, "outside-store.jsonl");
    writeFileSync(outside, "{}\n");
    for (const bad of [{ pid: 830, sessionFile: outside }, { pid: 831, sessionFile: written }, { pid: 830, sessionFile: null }]) {
      state = bad;
      expect(await piTranscriptPath("core-pane", undefined, options)).toBeNull();
    }
    state = { pid: 830, sessionFile: written };
    expect(await piTranscriptPath("core-pane", undefined, { ...options, processesAfter: async () => [{ pid: 833, argv: ["bash"] }] })).toBeNull();
    expect(await piTranscriptPath("core-pane", undefined, { ...options, processesAfter: async () => null })).toBeNull();
    const switched = join(dirname(written), "2026-11-17T14-06-52-131Z_01a1e9d4-fce1-73a2-82b6-11a1ac60faa9.jsonl");
    writeFileSync(switched, '{"type":"session"}\n');
    expect(await piTranscriptPath("core-pane", undefined, { ...options, confirmExtensionSession: true, processesAfter: async () => { state = { pid: 830, sessionFile: switched }; return options.processes; } })).toBeNull();
    expect(await piTranscriptPath("core-pane", undefined, { ...options, processes: [{ pid: 830, argv: ["bash"] }] })).toBeNull();
    expect(await piTranscriptPath("core-pane", undefined, { ...options, processes: [...processes, { pid: 832, argv: ["/usr/bin/pi"] }] })).toBeNull();
  });

  const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "herdr-0.9.5-gentle-shell-pane.json"), "utf8"));
  const agent = recorded["agent.get"].agent, processes = recorded["pane.process_info"].process_info.foreground_processes;
  const pid: number = processes[0].pid;
  const gs = makeProfile("gentle-shell-home", "2026-11-17T14-06-52-131Z_01a1e9d4-fce1-73a2-82b6-11a1ac60faa8.jsonl", "--home-user-project--");
  await withExtSocket(gs.profile, pid, () => Response.json({ version: 1, flows: [], openCalls: [], pid, sessionFile: gs.target }), async () => {
    const options = { agent, processes, processesAfter: async () => processes, environOf: () => [`PI_CODING_AGENT_DIR=${gs.profile}`], home: root };
    expect(await piTranscriptPath(agent.pane_id, undefined, options)).toEqual({ path: gs.target, agentDir: gs.profile, identity: expect.any(String) });
    expect(await piTranscriptPath(agent.pane_id, undefined, { ...options, processes: [{ pid, argv: ["node", "/home/user/server.js"] }] })).toBeNull();
  });
});
