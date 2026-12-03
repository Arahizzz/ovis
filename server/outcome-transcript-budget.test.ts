import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import * as conversation from "./conversation.ts";
import * as client from "./herdr/client.ts";
import { commandInvocations } from "./outcome.ts";
import { handlePromptRequest, noteSubmitted } from "./prompt.ts";
import type { PanePromptResponse } from "../shared/protocol.ts";
import { tempTracker } from "../shared/fs-test-helpers.ts";

const AT = Date.parse("2026-10-20T00:00:00Z");
const realStat = fs.statSync;
const claudeAt = (path: string) => async () => {
  const proven = realStat(path, { bigint: true });
  return { source: "claude-transcript" as const, path, claudeFile: `${proven.dev}:${proven.ino}` };
};
const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const bigEntry = (id: string, parentId: string | null, mebibytes = 1) =>
  line({ type: "message", id, parentId, message: { role: "assistant", content: "x".repeat(mebibytes * 1024 * 1024) } });
const bytesRead = (reads: ReturnType<typeof spyOn<typeof fs, "readSync">>) =>
  reads.mock.results.reduce((sum, result) => sum + (result.type === "return" && typeof result.value === "number" ? result.value : 0), 0);

const dirs = tempTracker("outcome-budget-");
const restores: (() => void)[] = [];
const track = <T extends { mockRestore(): void }>(spy: T): T => { restores.push(() => spy.mockRestore()); return spy; };

afterEach(() => {
  while (restores.length > 0) restores.pop()!();
  conversation.forgetTranscriptState();
  dirs.cleanup();
});

function piSession(prefix: string, initial: string) {
  const root = dirs.make(prefix);
  const path = join(root, "session.jsonl");
  fs.writeFileSync(path, initial);
  track(spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "pi-transcript", path }));
  return { root, path, append: (text: string) => fs.appendFileSync(path, text) };
}

function piPromptRig(prefix: string, initial: string, status: "idle" | "working" = "working") {
  const session = piSession(prefix, initial);
  const pane = { pane_id: session.root, terminal_id: "term", workspace_id: "w", tab_id: "t", focused: false, revision: 0, agent: "pi", agent_status: status, cwd: session.root };
  track(spyOn(Date, "now").mockReturnValue(AT + 30));
  track(spyOn(client, "sessionSnapshot").mockResolvedValue({ panes: [pane], layouts: [], agents: [], workspaces: [], tabs: [], protocol: 22, version: "fixture" }));
  track(spyOn(client, "paneRead").mockResolvedValue({ ...pane, text: "", source: "detection", format: "text", truncated: false }));
  const url = new URL(`http://localhost/api/pane/prompt?pane_id=${encodeURIComponent(pane.pane_id)}`);
  const send = (id: string, sentAt = AT) => noteSubmitted(pane.pane_id, "/model chosen-model", {
    id, text: "/model chosen-model", at: sentAt, agent: "pi", identity: JSON.stringify([pane.terminal_id, undefined]),
    screen: "", store: null, form: null, invocations: commandInvocations("pi", "/model chosen-model", []),
  });
  const fetchPrompt = async () => {
    const response = await handlePromptRequest(new Request(url), url);
    return { status: response?.status, body: await response?.json() as PanePromptResponse };
  };
  const latest = async () => (await fetchPrompt()).body.outcomes?.at(-1);
  return { ...session, pane, send, fetchPrompt, latest };
}

const seedLinearPi = (path: string, count: number, idPrefix = "entry-") => {
  fs.writeFileSync(path, line({ type: "session", id: "session", version: 3 }));
  for (let i = 0; i < count; i++) fs.appendFileSync(path, bigEntry(`${idPrefix}${i}`, i ? `${idPrefix}${i - 1}` : null));
};

it.each([20, 128])("resolves a Chat model send from a %i MiB pi session within the read budget", async (megabytes) => {
  const rig = piPromptRig("outcome-pi-budget-", "", "idle");
  seedLinearPi(rig.path, megabytes);
  rig.append(line({ type: "model_change", id: "selected", parentId: `entry-${megabytes - 1}`, timestamp: new Date(AT + 10).toISOString(), provider: "fixture", modelId: "chosen-model" }));
  const reads = track(spyOn(fs, "readSync"));
  rig.send("model");
  const { status, body } = await rig.fetchPrompt();
  expect(status).toBe(200);
  expect(bytesRead(reads)).toBeLessThanOrEqual(conversation.TRANSCRIPT_WINDOW_BYTES);
  expect(body.outcomes?.at(-1)).toMatchObject({ state: "result-observed", evidence: [{ kind: "transcript" }] });
});

it("keeps resolving a pi send while appends slide the window of a session over 16 MiB", async () => {
  const rig = piPromptRig("outcome-pi-sliding-", "");
  seedLinearPi(rig.path, 20);
  rig.send("sliding-model");
  expect(await rig.latest()).toMatchObject({ state: "accepted", evidence: [] });
  rig.append(bigEntry("entry-20", "entry-19"));
  expect(await rig.latest()).toMatchObject({ state: "accepted", evidence: [] });
  rig.append(line({ type: "model_change", id: "selected", parentId: "entry-20", timestamp: new Date(AT + 10).toISOString(), provider: "fixture", modelId: "chosen-model" }));
  expect(await rig.latest()).toMatchObject({ state: "result-observed", evidence: [{ kind: "transcript" }] });
});

it("does not complete a pi send from another branch whose first entry heads the slid window", async () => {
  const rig = piPromptRig("outcome-pi-branch-cut-", "");
  seedLinearPi(rig.path, 20, "a");
  rig.send("branch-cut-model");
  expect(await rig.latest()).toMatchObject({ state: "accepted" });
  for (let i = 0; i < 15; i++) rig.append(bigEntry(`b${i}`, i ? `b${i - 1}` : "a0"));
  rig.append(line({ type: "model_change", id: "chosen", parentId: "b14", timestamp: new Date(AT + 10).toISOString(), modelId: "chosen-model" }));
  expect(await rig.latest()).toMatchObject({ state: "accepted", evidence: [] });
});

it("keeps a pi branch's identity while its fork slides to the head of the window and out", async () => {
  const s = piSession("outcome-pi-fork-slide-", [
    bigEntry("e0", null), bigEntry("e1", "e0"), bigEntry("e2", "e1"), bigEntry("e3", "e2"),
    bigEntry("fork", "e1"), ...Array.from({ length: 13 }, (_, i) => bigEntry(`f${i}`, i ? `f${i - 1}` : "fork")),
  ].join(""));
  const first = await conversation.readCommandTranscript("fork-slide");
  expect(first).not.toBeNull();
  let parent = "f12";
  for (let step = 0; step < 12; step++) {
    s.append(bigEntry(`g${step}`, parent));
    parent = `g${step}`;
    expect((await conversation.readCommandTranscript("fork-slide"))?.identity).toBe(first?.identity);
  }
});

it("names a fork made after the pi branch's last entry afresh, though that entry is still on the path", async () => {
  const s = piSession("outcome-pi-later-fork-", line({ type: "message", id: "root", parentId: null }) + line({ type: "message", id: "a0", parentId: "root" }));
  const before = await conversation.readCommandTranscript("later-fork");
  s.append(line({ type: "message", id: "a1", parentId: "a0" }) + line({ type: "message", id: "b0", parentId: "a0" }) + line({ type: "model_change", id: "chosen", parentId: "b0", modelId: "chosen-model" }));
  const after = await conversation.readCommandTranscript("later-fork");
  expect(after?.records.map(({ entry }) => entry.id)).toEqual(["root", "a0", "b0", "chosen"]);
  expect(after?.identity).not.toBe(before?.identity);
});

it("completes a pi send bound to a branch after the session leaves it and /tree comes back (#1879)", async () => {
  const rig = piPromptRig("outcome-pi-branch-return-",
    line({ type: "message", id: "root", parentId: null }) + line({ type: "message", id: "a0", parentId: "root" }) + line({ type: "message", id: "a1", parentId: "a0" }));
  rig.send("branch-return-model");
  expect(await rig.latest()).toMatchObject({ state: "accepted", evidence: [] });
  rig.append(line({ type: "message", id: "b0", parentId: "root" }));
  expect(await rig.latest()).toMatchObject({ state: "accepted", evidence: [] });
  rig.append(line({ type: "model_change", id: "chosen", parentId: "a1", timestamp: new Date(AT + 10).toISOString(), modelId: "chosen-model" }));
  expect(await rig.latest()).toMatchObject({ state: "result-observed", evidence: [{ kind: "transcript" }] });
});

it("does not credit a pi send with a later identical send's result when its own went to the branch the session visited", async () => {
  const rig = piPromptRig("outcome-pi-branch-visit-",
    line({ type: "message", id: "root", parentId: null }) + line({ type: "message", id: "a0", parentId: "root" }) + line({ type: "message", id: "a1", parentId: "a0" }));
  const outcomes = async () => (await rig.fetchPrompt()).body.outcomes ?? [];
  rig.send("first", AT);
  await outcomes();
  rig.append(line({ type: "message", id: "b0", parentId: "root" }));
  await outcomes();
  rig.append(line({ type: "model_change", id: "first-result", parentId: "b0", timestamp: new Date(AT + 5).toISOString(), modelId: "chosen-model" }));
  await outcomes();
  rig.send("second", AT + 10);
  rig.append(line({ type: "model_change", id: "second-result", parentId: "a1", timestamp: new Date(AT + 15).toISOString(), modelId: "chosen-model" }));
  const shown = await outcomes();
  expect(shown.find(({ id }) => id === "first")?.state).not.toBe("result-observed");
  expect(shown.find(({ id }) => id === "second")).toMatchObject({ state: "result-observed", evidence: [{ kind: "transcript", at: new Date(AT + 15).toISOString() }] });
});

it("keeps a pi branch when the session goes to another branch and back to its last entry between two polls", async () => {
  const s = piSession("outcome-pi-branch-back-", line({ type: "message", id: "root", parentId: null }) + line({ type: "message", id: "a0", parentId: "root" }));
  const before = await conversation.readCommandTranscript("branch-back");
  s.append(line({ type: "message", id: "b0", parentId: "root" }) + line({ type: "message", id: "a1", parentId: "a0" }));
  const after = await conversation.readCommandTranscript("branch-back");
  expect(after?.records.map(({ entry }) => entry.id)).toEqual(["root", "a0", "a1"]);
  expect(after?.identity).toBe(before?.identity);
});

it("names a pi branch afresh on coming back to its last entry when something else was written under that entry", async () => {
  const s = piSession("outcome-pi-branch-back-hidden-", line({ type: "message", id: "root", parentId: null }) + line({ type: "message", id: "a0", parentId: "root" }));
  const before = await conversation.readCommandTranscript("branch-back-hidden");
  s.append(line({ type: "message", id: "b0", parentId: "root" }));
  expect((await conversation.readCommandTranscript("branch-back-hidden"))?.identity).not.toBe(before?.identity);
  s.append(line({ type: "message", id: "a1", parentId: "a0" }) + line({ type: "model_change", id: "chosen", parentId: "a0", modelId: "chosen-model" }));
  const after = await conversation.readCommandTranscript("branch-back-hidden");
  expect(after?.records.map(({ entry }) => entry.id)).toEqual(["root", "a0", "chosen"]);
  expect(after?.identity).not.toBe(before?.identity);
});

it("does not take a later entry that reuses a remembered pi branch's last id for that branch", async () => {
  const s = piSession("outcome-pi-reused-id-", line({ type: "message", id: "root", parentId: null }) + line({ type: "message", id: "a0", parentId: "root" }) + line({ type: "message", id: "a1", parentId: "a0" }));
  const before = await conversation.readCommandTranscript("reused-id");
  s.append(bigEntry("b0", "root", 15));
  await conversation.readCommandTranscript("reused-id");
  s.append(line({ type: "message", id: "a1", parentId: "b0" }));
  expect(await conversation.readCommandTranscript("reused-id")).toBeNull();
  s.append(bigEntry("b1", "a1", 2));
  const after = await conversation.readCommandTranscript("reused-id");
  expect(after?.records.map(({ entry }) => entry.id)).toEqual(["a1", "b1"]);
  expect(after?.identity).not.toBe(before?.identity);
});

it("names a pi branch afresh when an append cuts its last entry away and forks after the window's first entry", async () => {
  const s = piSession("outcome-pi-leaf-cut-fork-", "");
  seedLinearPi(s.path, 20, "a");
  const before = await conversation.readCommandTranscript("leaf-cut-fork");
  expect(before?.records.at(-1)?.entry.id).toBe("a19");
  for (let i = 0; i < 14; i++) s.append(bigEntry(`h${i}`, i ? `h${i - 1}` : "a19"));
  s.append(bigEntry("k", "h0") + line({ type: "model_change", id: "chosen", parentId: "k", modelId: "chosen-model" }));
  const after = await conversation.readCommandTranscript("leaf-cut-fork");
  expect(after?.records.map(({ entry }) => entry.id)).toEqual(["h0", "k", "chosen"]);
  expect(after?.identity).not.toBe(before?.identity);
});

it("keeps a pi branch when an append cuts its last entry out of the window", async () => {
  const s = piSession("outcome-pi-leaf-cut-", "");
  seedLinearPi(s.path, 20, "a");
  const before = await conversation.readCommandTranscript("leaf-cut");
  expect(before?.records.at(-1)?.entry.id).toBe("a19");
  for (let i = 20; i < 35; i++) s.append(bigEntry(`a${i}`, `a${i - 1}`));
  const after = await conversation.readCommandTranscript("leaf-cut");
  expect(after?.records[0]?.entry.id).toBe("a20");
  expect(after?.identity).toBe(before?.identity);
});

it("withholds pi evidence when a missing parent is not explained by a window cutoff", async () => {
  const s = piSession("outcome-pi-missing-parent-", line({ type: "model_change", id: "leaf", parentId: "missing", modelId: "chosen-model" }));
  expect(fs.statSync(s.path).size).toBeLessThan(conversation.TRANSCRIPT_WINDOW_BYTES);
  expect(await conversation.readCommandTranscript("missing-parent")).toBeNull();
});

it("parses only appended records after validating the entire retained tail", async () => {
  const root = dirs.make("outcome-append-budget-");
  const path = join(root, "session.jsonl");
  const record = (modelId: string) => line({ type: "model_change", modelId });
  fs.writeFileSync(path, record("old").repeat(1000));
  track(spyOn(conversation, "paneTranscript").mockImplementation(claudeAt(path)));
  const reads = track(spyOn(fs, "readSync"));
  const parses = track(spyOn(JSON, "parse"));
  await conversation.readCommandTranscript("append-budget");
  reads.mockClear();
  parses.mockClear();
  fs.appendFileSync(path, record("new"));
  const result = await conversation.readCommandTranscript("append-budget");
  expect(result?.records).toHaveLength(1001);
  expect(parses.mock.calls.length).toBeLessThanOrEqual(5);
  expect(bytesRead(reads)).toBeLessThanOrEqual(conversation.TRANSCRIPT_WINDOW_BYTES);
});

it("resolves pi evidence only on the fully contained active branch", async () => {
  const s = piSession("outcome-pi-branch-", [
    { id: "root", parentId: null, type: "model_change", modelId: "root-model" },
    { id: "abandoned", parentId: "root", type: "model_change", modelId: "old-model" },
    { id: "leaf", parentId: "abandoned", type: "message", message: { role: "assistant", content: [] } },
  ].map(line).join(""));
  const first = await conversation.readCommandTranscript("pi-branch");
  expect(first?.records.some(({ entry }) => entry.modelId === "old-model")).toBe(true);
  s.append(line({ id: "new", parentId: "root", type: "model_change", modelId: "new-model" }));
  const switched = await conversation.readCommandTranscript("pi-branch");
  expect(switched?.identity).not.toBe(first?.identity);
  expect(switched?.records.some(({ entry }) => entry.modelId === "old-model")).toBe(false);
  expect(switched?.records.some(({ entry }) => entry.modelId === "new-model")).toBe(true);
  s.append(line({ id: "more", parentId: "new", type: "message", message: { role: "assistant", content: [] } }));
  expect((await conversation.readCommandTranscript("pi-branch"))?.identity).toBe(switched?.identity);
});

it("validates the full overlapping tail within budget when the window slides", async () => {
  const root = dirs.make("outcome-sliding-window-");
  const path = join(root, "session.jsonl");
  const record = (modelId: string) => line({ type: "model_change", modelId, padding: "x".repeat(64 * 1024) });
  fs.writeFileSync(path, record("old").repeat(260));
  track(spyOn(conversation, "paneTranscript").mockImplementation(claudeAt(path)));
  const reads = track(spyOn(fs, "readSync"));
  const parses = track(spyOn(JSON, "parse"));
  const first = await conversation.readCommandTranscript("sliding");
  const changedOffset = first!.records[1]!.offset;
  reads.mockClear();
  parses.mockClear();
  fs.appendFileSync(path, '{"type":"model_change","modelId":"new"}\n');
  const appended = await conversation.readCommandTranscript("sliding");
  expect(appended?.records.at(-1)?.entry.modelId).toBe("new");
  expect(parses.mock.calls.length).toBeLessThanOrEqual(5);
  expect(bytesRead(reads)).toBeLessThanOrEqual(conversation.TRANSCRIPT_WINDOW_BYTES);
  const fd = fs.openSync(path, "r+");
  try { fs.writeSync(fd, Buffer.from(record("bad")), 0, Buffer.byteLength(record("bad")), changedOffset); }
  finally { fs.closeSync(fd); }
  fs.appendFileSync(path, '{"type":"model_change","modelId":"end"}\n');
  reads.mockClear();
  parses.mockClear();
  const rewritten = await conversation.readCommandTranscript("sliding");
  expect(rewritten?.records.find(row => row.offset === changedOffset)?.entry.modelId).toBe("bad");
  expect(rewritten?.identity).not.toBe(appended?.identity);
  expect(parses.mock.calls.length).toBeGreaterThan(5);
  expect(bytesRead(reads)).toBeLessThanOrEqual(conversation.TRANSCRIPT_WINDOW_BYTES);
});
