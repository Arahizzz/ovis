import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, constants, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { forgetTranscriptState, paneTranscript, transcriptPage, transcriptToolOutput } from "./conversation.ts";
import { ConversationUnavailable } from "./conversation-shared.ts";
import * as herdr from "./herdr/client.ts";
import * as processStart from "./process-start.ts";
import { museModel, musePrompt, museResult, museToolOutput, MuseUnavailable, parseMuseTranscript } from "./muse.ts";
import { isMuseExecutable, museSessionFor, museSessionLive, parseMuseLock, resolveMuseBinding, resolveMuseSession } from "./muse-store.ts";
import type { ConversationPart, HerdrPane, SessionSnapshot } from "../shared/protocol.ts";
import { tempTracker, writeFiles } from "./server-test-helpers.ts";

type Tool = Extract<ConversationPart, { kind: "tool" }>;
const fixture = readFileSync(join(import.meta.dir, "fixtures", "muse", "session.jsonl"), "utf8");
const recorded = readFileSync(join(import.meta.dir, "fixtures", "muse", "recorded-1.4.13.jsonl"), "utf8");
const FICTION = "00000000-0000-7000-8000-000000000001";
const RECORDED = "01a17441-bc95-7e23-b488-988dceb829cd";
const fiction = (log: string) => parseMuseTranscript(log, FICTION);
const real = (log: string) => parseMuseTranscript(log, RECORDED);
const dirs = tempTracker();
let root: string;
const logAt = (session: string, log: string): string => {
  writeFiles(join(root, session), { "session.jsonl": log });
  return join(root, session, "session.jsonl");
};
const recordedLine = (mark: string) => recorded.split("\n").find((l) => l.includes(mark))!;
const nameChangedLine = () => `${recordedLine('"payload_type":"session.name.changed"')}\n`;

beforeEach(() => { root = dirs.make("ovis-muse-unit-"); forgetTranscriptState(); });
afterEach(() => { forgetTranscriptState(); dirs.cleanup(); });

describe("Muse session log", () => {
  test("reads native records, orphan tool results, completion phases, result envelopes, and picture-only prompts", () => {
    const turns = fiction(fixture);
    expect(turns.map((t) => [t.role, t.parts.map((p) => p.kind)])).toEqual([
      ["user", ["text"]], ["assistant", ["thinking", "text", "tool", "tool", "tool", "tool", "tool", "text"]],
      ["user", ["text"]], ["user", ["compact"]], ["assistant", ["text"]],
    ]);
    const [prompt, work] = turns;
    expect(prompt!.parts).toEqual([{ kind: "text", text: "Count the lines in notes.txt" }]);
    expect(work!.parts[1]).toEqual({ kind: "text", text: "Counting the lines now.", phase: "commentary" });
    expect(work!.parts.at(-1)).toEqual({ kind: "text", text: "notes.txt has 3 lines.", phase: "final_answer" });
    const tools = work!.parts.filter((p): p is Tool => p.kind === "tool");
    const nums = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}\n`).join("");
    expect(tools.map((t) => [t.name, t.summary, t.output.slice(0, 50), t.error ?? false])).toEqual([
      ["bash", "Count the lines", "3 notes.txt\n", false],
      ["read_file", "notes.txt", "one\ntwo\nthree\n", false],
      ["bash", "Read the missing file", "cat: missing.txt: No such file or directory\n", true],
      ["bash", "Remove the notes", "tool denied: the user declined this command", true],
      ["bash", "Print numbers", nums(20).slice(0, 50), false],
    ]);
    expect(tools[4]!.output.endsWith("\n… trimmed")).toBe(true);
    expect(JSON.parse(tools[0]!.input)).toEqual({ command: "wc -l notes.txt", description: "Count the lines" });
    expect([tools[4]!.output_ref, tools[4]!.output_size]).toEqual(["call_05", nums(1200).length]);
    expect(turns[3]!.parts[0]).toEqual({ kind: "compact", text: "The user counted the lines of notes.txt: 3." });
    const reasoning = JSON.parse(fixture.split("\n").find((l) => l.includes("reasoning_summary_committed"))!);
    expect(work!.ts).toBe(new Date(Math.floor(reasoning.recorded_at / 1000)).toISOString());

    // Orphan result whose call is on an earlier page
    const lines = fixture.trimEnd().split("\n");
    const batch = lines.find((l) => l.includes('"call_01"') && l.includes("tool_result_batch_committed"))!;
    const orphanTools = fiction(batch).flatMap((t) => t.parts).filter((p): p is Tool => p.kind === "tool");
    expect(orphanTools.map((t) => [t.name, t.output])).toEqual([["Tool output", "3 notes.txt\n"], ["Tool output", "one\ntwo\nthree\n"]]);
    const unnamed = fiction(batch.replace('"tool_call_id":"call_01"', '"tool_call_id":""').replace("3 notes.txt", "x".repeat(5000)))
      .flatMap((t) => t.parts).find((p): p is Tool => p.kind === "tool")!;
    expect([unnamed.output.length < 5000, unnamed.output_ref, unnamed.output_size]).toEqual([true, undefined, undefined]);

    // Only a run that completes on an answer marks it final
    const last = (log: string[]) => fiction(log.join("\n")).at(-1)!.parts.at(-1);
    const end = lines.findIndex((l) => l.includes('"terminal":"completed"'));
    expect(last(lines.slice(0, end))).toEqual({ kind: "text", text: "notes.txt has 3 lines." });
    expect(last([...lines.slice(0, end), lines[end]!.replace('"terminal":"completed"', '"terminal":"failed"')])).toEqual({ kind: "text", text: "notes.txt has 3 lines." });
    expect(last([lines[2]!, lines.find((l) => l.includes('"phase":"commentary"'))!, lines[end]!])).toEqual({ kind: "text", text: "Counting the lines now.", phase: "commentary" });
    expect(last([lines[2]!, lines.find((l) => l.includes("assistant_tool_calls_committed"))!, lines[end]!])?.kind).toBe("tool");

    // Result envelopes and harness verdicts
    for (const [raw, expected] of [
      ['{"output":"ok","exit_code":0}', { text: "ok", error: false }],
      ['{"output":"","exit_code":2}', { text: "", error: true }],
      ['{"status":"done","summary":"found it"}', { text: '{"status":"done","summary":"found it"}', error: false }],
      ["tool failed: timed out", { text: "tool failed: timed out", error: true }],
      ["plain text", { text: "plain text", error: false }],
    ] as const) expect(museResult(raw)).toEqual(expected);

    // Picture-only prompt shows Muse's own name for each
    const picPrompt = JSON.parse(recordedLine('"runtime.user_intent.accepted"'));
    const picture = { kind: "asset", asset: { schema_version: 1, algorithm: "sha256", digest: "0".repeat(64), media_type: "image/png", byte_length: 1, width: 1, height: 1 } };
    picPrompt.payload.model_messages[0].content = [{ kind: "text", text: "" }, picture, picture];
    expect(musePrompt(picPrompt)).toBe("[Image #1] [Image #2]");
    expect(real(`${JSON.stringify(picPrompt)}\n`)[0]!.parts).toEqual([{ kind: "text", text: "[Image #1] [Image #2]" }]);
  });

  test("pages at prompts, follows appends as cold read does, trims huge tool output, and blocks folder swap TOCTOU", () => {
    const lines = fixture.trimEnd().split("\n").map((l) => `${l}\n`);
    const second = lines.findIndex((l, at) => at > 2 && l.includes('"runtime.user_intent.accepted"'));
    const path = logAt(FICTION, lines.slice(0, second).join(""));
    const first = transcriptPage("muse-transcript", path);
    expect([first.source, first.metadata.model]).toEqual(["muse-transcript", "muse-fiction-2"]);
    for (const line of lines.slice(second)) appendFileSync(path, line);
    const live = transcriptPage("muse-transcript", path);
    expect(live.history_id).toBe(first.history_id);
    forgetTranscriptState();
    expect(transcriptPage("muse-transcript", path).turns).toEqual(live.turns);
    expect(live.turns).toEqual(fiction(fixture));
    expect(museToolOutput(path, "call_05")).toBe(Array.from({ length: 1200 }, (_, n) => `${n + 1}\n`).join(""));
    expect(museToolOutput(path, "call_03")).toBe("cat: missing.txt: No such file or directory\n");
    expect(museToolOutput(path, "call_99")).toBeNull();
    const batch = lines.find((l) => l.includes('"call_02"') && l.includes("tool_result_batch_committed"))!;
    appendFileSync(path, batch.replace('"call_02"', '"call_big"').replace("one\\ntwo\\nthree\\n", "x".repeat(2_000_001)));
    expect(transcriptToolOutput("muse-transcript", path, "call_big")).toBe(`${"x".repeat(2_000_000)}\n… trimmed`);
    expect(transcriptToolOutput("muse-transcript", path, "call_05")).toBe(museToolOutput(path, "call_05"));

    // Folder swap around tool lookup open serves no foreign log
    const folder = join(root, FICTION), elsewhere = join(root, "elsewhere"), away = join(root, "away");
    writeFiles(elsewhere, { "session.jsonl": fixture.replace("cat: missing.txt: No such", "cat: FOREIGN.txt: No such") });
    expect(transcriptToolOutput("muse-transcript", path, "call_03")).toBe("cat: missing.txt: No such file or directory\n");
    let swaps = 0;
    const realOpen = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] !== path) return realOpen(...args);
      swaps++;
      renameSync(folder, away); renameSync(elsewhere, folder);
      try { return realOpen(...args); } finally { renameSync(folder, elsewhere); renameSync(away, folder); }
    }) as typeof fs.openSync);
    let answered: string | null;
    try { answered = transcriptToolOutput("muse-transcript", path, "call_03"); } finally { spy.mockRestore(); }
    expect(swaps).toBeGreaterThan(0);
    expect(answered).toBeNull();
  });

  test("reads recorded Muse 1.4.13 sessions including picture, file mention, subagent, /fork, /side and /rewind", () => {
    const turns = real(recorded);
    expect(turns.map((t) => [t.role, t.parts.map((p) => p.kind === "text" && p.phase ? `text:${p.phase}` : p.kind)])).toEqual([
      ["user", ["text"]], ["assistant", ["thinking", "text:commentary", "tool", "tool", "tool", "thinking", "text:final_answer"]],
      ["user", ["text"]], ["assistant", ["text:commentary", "tool", "text:final_answer"]],
      ["user", ["text"]], ["assistant", ["tool", "text:final_answer"]],
    ]);
    expect(turns.filter((t) => t.role === "user").map((t) => t.parts)).toEqual([
      [{ kind: "text", text: "Read notes.txt, run sh greet.sh, and run ls missing-folder. Then tell me in one sentence what the notes say." }],
      [{ kind: "text", text: "Run rm greet.sh to delete the script." }],
      [{ kind: "text", text: "Count the lines in notes.txt with wc -l and tell me the number." }],
    ]);
    const tools = turns.flatMap((t) => t.parts).filter((p): p is Tool => p.kind === "tool");
    expect(tools.map((t) => [t.name, t.summary, t.output, t.error ?? false])).toEqual([
      ["read_file", "notes.txt", "Read text file `notes.txt`.\n1|Garden plan\n2|- plant tomatoes in May\n3|- water every other day", false],
      ["bash", "Run greet script", "hello from greet\n", false],
      ["bash", "List missing folder", "ls: missing-folder: No such file or directory\n", true],
      ["bash", "Delete greet script", "tool denied: approval aborted\nThe user rejected this action. Don't retry it unless they ask.", true],
      ["bash", "Count lines in notes", "       3 notes.txt\n", false],
    ]);
    const lines = recorded.split("\n");
    const switched = lines.findIndex((l) => l.includes('"command":"/model"'));
    expect([museModel(lines.slice(0, switched).join("\n"), null), museModel(recorded, null)]).toEqual(["muse-spark-1.3", "muse-spark-1.2"]);
    const path = logAt(RECORDED, recorded);
    const page = transcriptPage("muse-transcript", path);
    expect([page.turns, page.metadata.model]).toEqual([turns, "muse-spark-1.2"]);
    expect(museToolOutput(path, "call_01a1744243497078923c0e3306f4900d")).toBe("ls: missing-folder: No such file or directory\n");
    expect(museSessionLive(path)).toBe(false);
    writeFileSync(path, `${lines.slice(0, -2).join("\n")}\n`);
    expect(museSessionLive(path)).toBe(true);

    const log = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "muse", `recorded-1.4.13-${name}.jsonl`), "utf8");
    const brief = (ts: ReturnType<typeof real>) => ts.map((t) => [t.role, t.parts.map((p) => p.kind === "tool" ? `tool:${p.name}` : p.kind === "text" && p.phase !== "commentary" ? p.text : p.kind)]);
    expect(brief(parseMuseTranscript(log("main"), "01a17b25-1a12-79d2-85c7-c69a93734997"))).toEqual([
      ["user", ["[Image #1]  What color is this picture? Answer in one word."]],
      ["assistant", ["text", "tool:read_file", "text", "tool:bash", "tool:bash", "tool:bash", "thinking", "Green"]],
      ["user", ["How many items does shed.txt list? Answer with the number only."]],
      ["assistant", ["text", "tool:read_file", "3"]],
      ["user", ["Start one subagent that counts the lines in notes.txt, wait for it, then tell me its number."]],
      ["assistant", ["text", "tool:subagent_spawn", "text", "tool:subagent_wait", "3"]],
    ]);
    const forkId = "01a17b27-16af-7d23-b6e3-359822f02bba";
    const forked = parseMuseTranscript(log("fork"), forkId);
    expect(brief(forked)).toEqual([["user", ["In this fork, which line of notes.txt mentions water? Quote it."]], ["assistant", ["text", "tool:read_file", "- water every other day"]]]);
    expect(transcriptPage("muse-transcript", logAt(forkId, log("fork"))).turns).toEqual(forked);
    expect(brief(parseMuseTranscript(log("side"), "01a17b28-dbc2-7c40-ac12-4284736f2d0f"))).toEqual([["assistant", ["A rake gathers leaves and debris into piles and levels or loosens the soil."]]]);
    expect(brief(parseMuseTranscript(log("rewind"), "01a17b29-b9c6-7f72-ade5-8ccfc373f2f3"))).toEqual([
      ["user", ["[Image #1]  What color is this picture? Answer in one word."]],
      ["user", ["How many items does shed.txt list? Answer with the number only. Then name them."]],
      ["assistant", ["text", "tool:read_file", "thinking", "3\nrake, hose, seeds"]],
    ]);
  });

  test("refuses unknown log shapes so the pane uses Terminal", () => {
    const prompt = recordedLine('"runtime.user_intent.accepted"');
    const cut = prompt.slice(0, prompt.indexOf('"model_messages"'));
    const compaction = fixture.split("\n").find((c) => c.includes('"context_compaction_installed"'))!.replace(FICTION, RECORDED);
    const refused = [
      prompt.replace('{"schema_version":1,', '{"schema_version":2,'), "not a record", cut,
      recordedLine('"payload_type":"command.invoked"').replace('"command.invoked"', '"command.invoked_v2"'),
      recordedLine('"assistant_message_committed"').replace('"assistant_message_committed"', '"assistant_message_final"'),
      recordedLine('"assistant_message_committed"').replace('"kind":"run"', '"kind":"later"'),
      prompt.replace('"model_messages":[', '"model_messages":"moved","messages":['),
      prompt.replace('"model_messages":[{"content":[{"kind":"text"', '"model_messages":[{"content":[{"kind":"video"'),
      recordedLine('"assistant_tool_calls_committed"').replaceAll('"name":', '"tool_name":'),
      recordedLine('"tool_result_batch_committed"').replaceAll('"text":', '"output":'),
      compaction.replace('"summary_text"', '"handoff_text"'), compaction.replace('"text":', '"summary":'),
      prompt.replace(RECORDED, FICTION),
    ];
    for (const added of refused) expect(() => real(`${recorded}${added}\n`), added.slice(0, 80)).toThrow(MuseUnavailable);
    expect(real(`${recorded}${compaction}\n`).at(-1)!.parts[0]!.kind).toBe("compact");
    expect(() => real(recorded.replaceAll('"assistant_message_committed"', '"assistant_message_final"'))).toThrow(MuseUnavailable);
    expect(real(`${recorded}${cut}`)).toEqual(real(recorded));
    expect(() => transcriptPage("muse-transcript", logAt(RECORDED, `${recorded}${refused[3]}\n`))).toThrow(ConversationUnavailable);
    const other = logAt(FICTION, recorded);
    expect(() => transcriptPage("muse-transcript", other)).toThrow(ConversationUnavailable);
    expect(museToolOutput(other, "call_01a1744243497078923c0e3306f4900d")).toBeNull();
  });

  test("handles in-place rewrite, single-pass append digest, swapped window open, and empty-start append", () => {
    // Rewritten in place + grew -> new history id
    const path = logAt(RECORDED, recorded);
    const before = transcriptPage("muse-transcript", path);
    const rewritten = recorded.replaceAll("tell me in one sentence", "tell me in two sentence");
    expect(rewritten.length).toBe(recorded.length);
    writeFileSync(path, `${rewritten}${nameChangedLine()}`);
    const after = transcriptPage("muse-transcript", path);
    expect(after.turns[0]!.parts[0]).toEqual({ kind: "text", text: "Read notes.txt, run sh greet.sh, and run ls missing-folder. Then tell me in two sentence what the notes say." });
    expect(after.history_id).not.toBe(before.history_id);
    forgetTranscriptState();
    expect(transcriptPage("muse-transcript", path).turns).toEqual(after.turns);

    // Append digests each byte of the window once
    forgetTranscriptState();
    const p2 = logAt(RECORDED, recorded);
    const b2 = transcriptPage("muse-transcript", p2);
    appendFileSync(p2, nameChangedLine());
    const hash = spyOn(Bun.hash, "xxHash3");
    let digested = 0;
    try {
      expect(transcriptPage("muse-transcript", p2).history_id).toBe(b2.history_id);
      for (const [bytes] of hash.mock.calls) digested += (bytes as Uint8Array).length;
    } finally { hash.mockRestore(); }
    expect(digested).toBeGreaterThanOrEqual(readFileSync(p2).length);
    expect(digested).toBeLessThanOrEqual(readFileSync(p2).length + 64 * 1024);

    // Window read opening another file than stat saw keeps no digest of it
    forgetTranscriptState();
    const p3 = logAt(RECORDED, recorded), other = join(root, "other.jsonl");
    writeFileSync(other, rewritten);
    const open = fs.openSync;
    let replaced = false;
    const opens = spyOn(fs, "openSync").mockImplementation(((...[file, ...rest]: Parameters<typeof fs.openSync>) => {
      if (!replaced && file === p3 && typeof rest[0] === "number") { replaced = true; return open(other, ...rest); }
      return open(file, ...rest);
    }) as typeof fs.openSync);
    let b3: ReturnType<typeof transcriptPage>;
    try { b3 = transcriptPage("muse-transcript", p3); } finally { opens.mockRestore(); }
    expect(replaced).toBe(true);
    appendFileSync(p3, nameChangedLine());
    expect(transcriptPage("muse-transcript", p3).history_id).toBe(b3.history_id);

    // Empty start keeps its history when Muse writes it
    forgetTranscriptState();
    const p4 = logAt(RECORDED, "");
    const b4 = transcriptPage("muse-transcript", p4);
    appendFileSync(p4, recorded);
    expect(transcriptPage("muse-transcript", p4).history_id).toBe(b4.history_id);
  });

  // A link can be made here (Windows wants a privilege for one) and an open can refuse it (O_NOFOLLOW, which Windows lacks)
  const linksRefused = constants.O_NOFOLLOW !== undefined && (() => {
    const probe = mkdtempSync(join(tmpdir(), "ovis-muse-link-probe-"));
    try { symlinkSync(probe, join(probe, "link")); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return false; throw error; }
    finally { rmSync(probe, { recursive: true, force: true }); }
  })();
  test.skipIf(!linksRefused)("a log reached through a link is never read for its window, so its touch counts as a rewrite", () => {
    const path = logAt(RECORDED, recorded), target = join(root, "target.jsonl");
    renameSync(path, target);
    symlinkSync(target, path);
    const before = transcriptPage("muse-transcript", path);
    utimesSync(target, new Date(), new Date(Date.now() + 1000));
    expect(transcriptPage("muse-transcript", path).history_id).not.toBe(before.history_id);
  });

  test("tracks sliding 16 MiB window rewrites, including before the first chunk boundary", () => {
    const name = nameChangedLine(), window = 16 * 1024 * 1024, chunk = 64 * 1024;
    const path = logAt(RECORDED, recorded);
    const before = transcriptPage("muse-transcript", path);
    appendFileSync(path, name.repeat(Math.ceil((window + chunk + 1) / name.length)));
    const grown = transcriptPage("muse-transcript", path);
    expect(grown.history_id).not.toBe(before.history_id);
    appendFileSync(path, name.repeat(Math.ceil(chunk / name.length) + 1));
    expect(transcriptPage("muse-transcript", path).history_id).toBe(grown.history_id);
    appendFileSync(path, name);
    expect(transcriptPage("muse-transcript", path).history_id).toBe(grown.history_id);
    const log = readFileSync(path);
    const start = Math.floor((log.length - window) / chunk) * chunk;
    log.write("neat-tucanb", log.indexOf("neat-tucana", start));
    writeFileSync(path, Buffer.concat([log, Buffer.from(name.repeat(Math.ceil(chunk / name.length) + 1))]));
    expect(transcriptPage("muse-transcript", path).history_id).not.toBe(grown.history_id);

    // Rewrite before the first chunk boundary of the newest page is seen
    forgetTranscriptState();
    const filler = (bytes: number): string => {
      if (bytes === 0) return "";
      const count = Math.floor(bytes / name.length) - 1;
      return name.repeat(count) + name.replace("neat-tucana", `neat-tucana${"x".repeat(bytes - (count + 1) * name.length)}`);
    };
    const bytes = Buffer.from(recorded);
    const prompt = bytes.indexOf(recorded.split("\n").find((l) => l.includes('"runtime.user_intent.accepted"') && l.includes("tell me in one sentence"))!);
    let head = (((1 - (prompt - 2000)) % chunk) + chunk) % chunk;
    if (head > 0 && head < name.length) head += chunk;
    const p2 = logAt(RECORDED, filler(head) + recorded + filler(prompt - 2000 + window - bytes.length));
    expect((readFileSync(p2).length - window) % chunk).toBe(1);
    const b2 = transcriptPage("muse-transcript", p2);
    expect(JSON.stringify(b2.turns)).toContain("tell me in one sentence");
    const log2 = readFileSync(p2);
    for (let at = log2.indexOf("one sentence", head + prompt); at >= 0 && at < log2.indexOf("\n", head + prompt); at = log2.indexOf("one sentence", at)) log2.write("two", at);
    writeFileSync(p2, Buffer.concat([log2, Buffer.from(name)]));
    const after = transcriptPage("muse-transcript", p2);
    expect(after.history_id).not.toBe(b2.history_id);
    expect(JSON.stringify(after.turns)).toContain("tell me in two sentence");
    forgetTranscriptState();
    expect(transcriptPage("muse-transcript", p2).turns).toEqual(after.turns);
  });
});

describe("Muse session binding", () => {
  const start = Date.parse("2026-10-22T12:00:00Z");
  const session = (base: string, day: string, id: string, lock: string | null, log = fixture, at = start + 60_000): string => {
    const dir = join(base, "sessions", "2026", "10", day, id);
    writeFiles(dir, { "session.jsonl": log, ...(lock !== null ? { ".session.lock": lock } : {}) });
    if (lock !== null) utimesSync(join(dir, ".session.lock"), at / 1000, at / 1000);
    return join(dir, "session.jsonl");
  };
  const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const END = '{"payload_type":"session.end","payload":{"kind":"session_end"}}\n';
  const ended = `${fixture}${END}`;
  const owner = [{ pid: 4242, startedAt: start }];
  const later = () => Date.now() + 2000;
  const fresh = () => dirs.make("ovis-muse-bind-");

  test("binds matching live sessions, enforces host/age/end/ambiguous/lock-size/nesting rules, and parses locks/executables", () => {
    // 1. Binds the one live session whose lock names the process, launcher beside child, and ignores nested subagent
    const r1 = fresh();
    const live = session(r1, "22", id(1), "pid=4242\nhost=fiction\n");
    session(r1, "22", id(2), "pid=7\nhost=fiction\n");
    session(r1, "21", id(3), null);
    writeFiles(join(r1, "sessions", "2026", "10", "22", id(1), "subagent", id(2)), { ".session.lock": "pid=4242\nhost=fiction\n", "session.jsonl": fixture });
    expect(museSessionFor(r1, owner, "fiction")).toBe(live);
    expect(museSessionFor(r1, [{ pid: 4241, startedAt: start }, ...owner], "fiction")).toBe(live);

    // 2. Rejects pre-start, other-host, ended, and logless locks; picks up newly switched live session
    const r2 = fresh();
    session(r2, "20", id(1), "pid=4242\nhost=fiction\n", fixture, start - 3_600_000);
    session(r2, "22", id(2), "pid=4242\nhost=elsewhere\n");
    session(r2, "22", id(3), "pid=4242\nhost=fiction\n", ended);
    rmSync(session(r2, "22", id(5), "pid=4242\nhost=fiction\n"));
    expect(museSessionFor(r2, owner, "fiction")).toBeNull();
    const switched = session(r2, "22", id(4), "pid=4242\nhost=fiction\n");
    expect(museSessionFor(r2, owner, "fiction", later())).toBe(switched);

    // 3. Host matches by first label (case-insensitive)
    const r3 = fresh(), live3 = session(r3, "22", id(1), "pid=4242\nhost=Fiction\n");
    expect(museSessionFor(r3, owner, "fiction.local")).toBe(live3);

    // 4. Two live sessions bind neither; older hostless lock binds once other ends
    const r4 = fresh();
    const old = session(r4, "22", id(1), "pid=4242\n");
    const other = session(r4, "22", id(2), "pid=4242\nhost=fiction\n");
    expect(museSessionFor(r4, owner, "fiction")).toBeNull();
    appendFileSync(other, END);
    expect(museSessionFor(r4, owner, "fiction", later())).toBe(old);

    // 5. Every resolve scans again: second live session clears previous binding; future start time binds nothing
    const r5 = fresh();
    const first = session(r5, "22", id(1), "pid=4242\nhost=fiction\n");
    expect(museSessionFor(r5, owner, "fiction")).toBe(first);
    const second = session(r5, "22", id(2), "pid=4242\nhost=fiction\n");
    expect(museSessionFor(r5, owner, "fiction")).toBeNull();
    appendFileSync(first, END);
    expect(museSessionFor(r5, owner, "fiction", later())).toBe(second);
    expect(museSessionFor(r5, [{ pid: 4242, startedAt: start + 3_600_000 }], "fiction", later())).toBeNull();

    // 6. Only the start of a lock is read
    const r6 = fresh();
    const bigLock = session(r6, "22", id(1), `pid=4242\nhost=fiction\n${"#".repeat(1 << 20)}\n`);
    expect(museSessionFor(r6, owner, "fiction")).toBe(bigLock);
    session(r6, "22", id(1), `${"#".repeat(1024)}\npid=4242\nhost=fiction\n`);
    expect(museSessionFor(r6, owner, "fiction", later())).toBeNull();

    // 7. Negative scan cooldown of 2s, scoped per process set
    const r7 = fresh(), now = Date.now();
    expect(museSessionFor(r7, owner, "fiction", now)).toBeNull();
    const late = session(r7, "22", id(1), "pid=4242\nhost=fiction\n");
    expect(museSessionFor(r7, owner, "fiction", now + 1999)).toBeNull();
    expect(museSessionFor(r7, owner, "fiction", now + 2000)).toBe(late);
    const child = [{ pid: 4343, startedAt: start }];
    expect(museSessionFor(r7, child, "fiction", now)).toBeNull();
    const otherChild = session(r7, "22", id(2), "pid=4343\nhost=fiction\n");
    expect(museSessionFor(r7, [{ pid: 4342, startedAt: start }, ...child], "fiction", now)).toBe(otherChild);

    // 8. Lock parsing, resume liveness, and executable detection
    expect(parseMuseLock("pid=10362\nhost=mini\n")).toEqual({ pid: 10362, host: "mini" });
    expect(parseMuseLock("pid=56643\n")).toEqual({ pid: 56643, host: null });
    expect(parseMuseLock("")).toBeNull();
    const endedPath = session(r1, "22", id(9), null, ended);
    expect(museSessionLive(endedPath)).toBe(false);
    appendFileSync(endedPath, '{"payload_type":"session.resumed"');
    expect(museSessionLive(endedPath)).toBe(true);
    expect(museSessionLive(join(r1, "missing.jsonl"))).toBe(false);
    for (const name of ["muse", "/Users/a/.local/bin/muse-bin-1.4.12-R6909.1", "C:\\bin\\muse.exe"]) expect(isMuseExecutable(name), name).toBe(true);
    for (const name of ["museum", "muse-helper", "bash"]) expect(isMuseExecutable(name), name).toBe(false);
  });

  test("task lookup before lock appears does not hide chat, and pane lookup asks herdr processes once", async () => {
    const pane: HerdrPane = { pane_id: "p", agent: "muse", agent_status: "idle", focused: false, revision: 0, tab_id: "t", workspace_id: "w", terminal_id: "term" };
    const info = { pane_id: pane.pane_id, foreground_processes: [{ pid: process.pid, name: "muse", argv: ["muse"] }] };
    using _birth = spyOn(processStart, "processStartUpperBoundAsync").mockResolvedValue(start);
    expect(await resolveMuseBinding(pane, root, info)).toBeNull();
    const live = session(root, "22", id(1), `pid=${process.pid}\n`, fixture, Date.now());
    expect(await resolveMuseSession(pane, root, info)).toBe(live);

    const r2 = fresh();
    const live2 = session(r2, "22", id(1), `pid=${process.pid}\nhost=${hostname()}\n`, fixture, Date.now());
    const p2 = { pane_id: "w1:p1", agent: "muse", cwd: r2 } as HerdrPane;
    const asked: string[] = [];
    const infoSpy = spyOn(herdr, "paneProcessInfo").mockImplementation(async (paneId) => {
      asked.push(paneId);
      return { pane_id: paneId, foreground_processes: [{ pid: process.pid, name: "muse", argv: ["muse"] }] } as herdr.ProcessInfo;
    });
    const rpcSpy = spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => { asked.push(method); return {} as never; });
    try {
      expect((await paneTranscript(p2.pane_id, undefined, { panes: [p2] } as SessionSnapshot, undefined, undefined, undefined, undefined, r2)).path).toBe(live2);
      expect(asked).toEqual(["w1:p1"]);
    } finally { infoSpy.mockRestore(); rpcSpy.mockRestore(); }
  });

  test("a store of more than 4096 sessions is not scanned", () => {
    const live = session(root, "22", id(1), "pid=4242\nhost=fiction\n");
    for (let n = 2; n <= 4097; n++) mkdirSync(join(root, "sessions", "2026", "10", "23", id(n)), { recursive: true });
    expect(museSessionFor(root, owner, "fiction")).toBeNull();
    rmSync(join(root, "sessions", "2026", "10", "23", id(4097)), { recursive: true });
    expect(museSessionFor(root, owner, "fiction", later())).toBe(live);
    for (const name of ["a", "b"]) writeFileSync(join(root, "sessions", "2026", "10", "23", name), "");
    expect(museSessionFor(root, owner, "fiction", later())).toBeNull();
  });
});
