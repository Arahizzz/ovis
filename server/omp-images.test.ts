import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ConversationPart } from "../shared/protocol.ts";
import { aroundBlobOpenForTests, blobPlatformForTests, ompBlobAnchor, ompBlobPicture } from "./codex-images.ts";
import { betweenAuthorizationForTests, forgetTranscriptState, ompAuthorizedTranscript, ompTranscriptImage, transcriptPage } from "./conversation.ts";
import { heldOpenPlatform, openHeldDirectory } from "./held-open.ts";
import { authorizedTranscript } from "./transcript-store.ts";
import { ompBlobStore } from "./omp.ts";
import { parseOmpTranscript } from "./transcript-records.ts";
import { turnStarts } from "./transcript-turns.ts";
import { tempTracker } from "./server-test-helpers.ts";

const FIXTURE = readFileSync(new URL("./fixtures/omp-pictures-18.8.7-session.jsonl", import.meta.url), "utf8");
const BLOB = readFileSync(new URL("./fixtures/omp-pictures-18.8.7-blob.webp", import.meta.url));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const DIGEST = sha256(BLOB);
const CALL = (JSON.parse(FIXTURE.split("\n").find((l) => l.includes('"toolCall"'))!) as { message: { content: { id: string }[] } }).message.content[0]!.id;
const PNG_HDR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngBuf = (size: number, fill = 0) => { const b = Buffer.alloc(size, fill); PNG_HDR.copy(b); return b; };

const tracker = tempTracker("herdr-omp-images-");
const root = realpathSync(tracker.make());
const linkDirectory = (target: string, path: string) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
const caseSensitive = ((): string | null => {
  if (process.platform !== "win32") return null;
  const dir = join(root, "case-sensitive");
  mkdirSync(dir);
  return spawnSync("fsutil", ["file", "setCaseSensitiveInfo", dir, "enable"]).status === 0 ? dir : null;
})();
afterAll(() => { tracker.cleanup(); forgetTranscriptState(); });

function store(name: string, text: string, blobs: Record<string, Buffer> = { [DIGEST]: BLOB }): { path: string; blobs: string } {
  const agent = join(root, name, "agent"), sessions = join(agent, "sessions", "-tmp-omp-pictures-");
  mkdirSync(sessions, { recursive: true }); mkdirSync(join(agent, "blobs"), { recursive: true });
  for (const [d, bytes] of Object.entries(blobs)) writeFileSync(join(agent, "blobs", d), bytes);
  const path = join(sessions, "2026-10-26T08-51-22-788Z_01a17768-3e24-721a-81f2-7b29ec922a6d.jsonl");
  writeFileSync(path, text);
  return { path, blobs: join(agent, "blobs") };
}
const jsonl = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
type Pictured = Extract<ConversationPart, { kind: "image" }> | Extract<ConversationPart, { kind: "tool" }>;
const refs = (path: string): string[][] => transcriptPage("omp-transcript", path).turns.map((t) => t.parts.flatMap((part) => {
  const p = part as Pictured;
  return p.kind === "image" ? [`${p.media_type} ${p.ref}`] : p.kind === "tool" ? (p.images ?? []).map((i) => `${i.media_type} ${i.ref}`) : [];
}));
const served = async (path: string, ref: string) => {
  const image = await ompTranscriptImage(path, ref);
  return image === null ? null : { mediaType: image.mediaType, same: Buffer.from(image.bytes).equals(BLOB) };
};
const OK_WEBP = { mediaType: "image/webp", same: true };

const at = "2026-10-26T08:51:46.656Z";
const picture = (digest = DIGEST, mimeType = "image/webp") => ({ type: "image", data: `blob:sha256:${digest}`, mimeType });
const prompt = (id: string, content: unknown[]) => ({ type: "message", id, parentId: null, timestamp: at, message: { role: "user", content, attribution: "user", timestamp: 1 } });
const call = (entry: string, id: string) => ({ type: "message", id: entry, parentId: "u1", timestamp: at, message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: "shot.png" } }], stopReason: "toolUse", timestamp: 2 } });
const result = (entry: string, id: string, content: unknown[]) => ({ type: "message", id: entry, parentId: "a1", timestamp: at, message: { role: "toolResult", toolCallId: id, toolName: "read", content, isError: false, timestamp: 3 } });
const answer = (entry: string, text: string) => ({ type: "message", id: entry, parentId: "r1", timestamp: at, message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 4 } });
const clear = { type: "custom", customType: "context_clear", id: "x1", parentId: "a2", timestamp: at };
const SIMPLE = jsonl(prompt("u1", [{ type: "text", text: "look" }, picture()]), answer("a1", "a webp"));

describe.skipIf(!heldOpenPlatform(process.platform))("omp's pictures reach the chat", () => {
  it("names and serves recorded/growing/escaped/picture-only/tool/cleared pictures and resolves blob stores", async () => {
    const { path } = store("recorded", FIXTURE);
    expect(refs(path)).toEqual([["image/webp pi-prompt:d4a9dbba:0"], [], [], [`image/webp pi:${CALL}:0`], ["image/webp pi-prompt:faaa5772:0"], []]);
    const page = JSON.stringify(transcriptPage("omp-transcript", path));
    expect(page).not.toContain(BLOB.toString("base64").slice(0, 32));
    expect(page).not.toContain("blob:sha256");
    for (const ref of ["pi-prompt:d4a9dbba:0", `pi:${CALL}:0`, "pi-prompt:faaa5772:0"]) expect(await served(path, ref)).toEqual(OK_WEBP);
    for (const ref of ["pi-prompt:d4a9dbba:1", `pi:${CALL}:1`, "pi-prompt:5cd289cf:0", "pi-prompt:d4a9dbba", `pi:${CALL.split("|")[0]}:0`, "pi-prompt:../d4a9dbba:0"]) {
      expect(await ompTranscriptImage(path, ref)).toBeNull();
    }

    const touchAt = (...parts: string[]) => { const f = join(root, "layouts", ...parts); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, ""); return f; };
    const agent = join(root, "layouts", "home", ".omp", "agent");
    mkdirSync(join(agent, "blobs"), { recursive: true });
    mkdirSync(join(root, "layouts", "data", "omp", "blobs"), { recursive: true });
    expect([
      ompBlobStore(touchAt("home", ".omp", "agent", "sessions", "-home-u-p-", "s.jsonl")),
      ompBlobStore(touchAt("home", ".omp", "agent", "sessions", "-home-u-p-", "s", "sub.jsonl")),
      ompBlobStore(touchAt("data", "omp", "sessions", "-home-u-p-", "s.jsonl")),
      ompBlobStore(touchAt("bare", "sessions", "-home-u-p-", "s.jsonl")),
      ompBlobStore(touchAt("own-dir", "s.jsonl")),
      ompBlobStore(join(root, "layouts", "nowhere", "sessions", "-p-", "s.jsonl")),
    ]).toEqual([join(agent, "blobs"), join(agent, "blobs"), join(root, "layouts", "data", "omp", "blobs"), join(root, "layouts", "bare", "blobs"), null, null]);

    const later = store("store-later", jsonl(prompt("u1", [{ type: "text", text: "read it" }]), call("a1", "c1")), {});
    rmSync(later.blobs, { recursive: true });
    expect(refs(later.path).flat()).toEqual([]);
    mkdirSync(later.blobs); writeFileSync(join(later.blobs, DIGEST), BLOB);
    appendFileSync(later.path, jsonl(result("r1", "c1", [picture()]), answer("a2", "done")));
    const live = refs(later.path); forgetTranscriptState();
    expect([live, live.flat(), await served(later.path, "pi:c1:0")]).toEqual([refs(later.path), ["image/webp pi:c1:0"], OK_WEBP]);

    const picOnlyRecs = [prompt("u1", [{ type: "text", text: "first" }]), answer("a1", "one"), prompt("u2", [picture()]), answer("a2", "two")];
    const picOnly = store("picture-only", jsonl(...picOnlyRecs));
    expect([refs(picOnly.path), transcriptPage("omp-transcript", picOnly.path).turns[2]!.parts.map((p) => p.kind), await served(picOnly.path, "pi-prompt:u2:0")]).toEqual([[[], [], ["image/webp pi-prompt:u2:0"], []], ["image"], OK_WEBP]);
    const rows = picOnlyRecs.map((r) => JSON.stringify(r)), bytes = Buffer.from(rows.join("\n")), second = rows[0]!.length + rows[1]!.length + 2;
    expect([turnStarts(bytes, "omp-transcript", undefined, picOnly.blobs), turnStarts(bytes, "omp-transcript", undefined, join(root, "no-blobs"))]).toEqual([[0, second], [0]]);

    const shown = [prompt("u1", [{ type: "text", text: "read it" }]), call("a1", "c1")];
    const twice = store("tool-twice", jsonl(...shown, result("r1", "c1", [{ type: "text", text: "nothing" }]), result("r2", "c1", [picture()]), answer("a2", "done")));
    const orphan = store("tool-orphan", jsonl(...shown, result("r1", "c2", [picture()]), answer("a2", "done")));
    const again = store("tool-again", jsonl(...shown, result("r1", "c1", [{ type: "text", text: "nothing" }]), call("a2", "c1"), result("r2", "c1", [picture()]), answer("a3", "done")));
    expect([refs(twice.path).flat(), await ompTranscriptImage(twice.path, "pi:c1:0"), refs(orphan.path).flat(), await ompTranscriptImage(orphan.path, "pi:c2:0"), refs(again.path).flat(), await served(again.path, "pi:c1:0")])
      .toEqual([[], null, [], null, ["image/webp pi:c1:0"], OK_WEBP]);

    const clrRecs = jsonl(prompt("u1", [{ type: "text", text: "read it" }, picture()]), call("a1", "c1"), result("r1", "c1", [picture()]), answer("a2", "done"), clear);
    for (const [name, text] of [["cleared", clrRecs], ["cleared-escaped", clrRecs.replace('"customType":"context_clear"', '"customType":"context\\u005fclear"')]] as const) {
      const c = store(name, text);
      expect([transcriptPage("omp-transcript", c.path).turns, await ompTranscriptImage(c.path, "pi-prompt:u1:0"), await ompTranscriptImage(c.path, "pi:c1:0")]).toEqual([[], null, null]);
    }

    const escText = FIXTURE.replaceAll(JSON.stringify(CALL), JSON.stringify(CALL).replace("|", "\\u007c").replace("call_", "\\u0063all_")).replace('"id":"d4a9dbba"', '"id":"\\u00644a9dbba"');
    expect(escText).toContain("\\u007c");
    const esc = store("escaped-ids", escText);
    expect([refs(esc.path)[0], refs(esc.path)[3], await served(esc.path, "pi-prompt:d4a9dbba:0"), await served(esc.path, `pi:${CALL}:0`)]).toEqual([["image/webp pi-prompt:d4a9dbba:0"], [`image/webp pi:${CALL}:0`], OK_WEBP, OK_WEBP]);

    const fixLines = FIXTURE.split("\n"), cut = fixLines.findIndex((l) => l.includes('"toolResult"'));
    const growing = store("growing", fixLines.slice(0, cut).join("\n") + "\n");
    expect(refs(growing.path).flat()).toEqual(["image/webp pi-prompt:d4a9dbba:0"]);
    appendFileSync(growing.path, fixLines.slice(cut).join("\n"));
    const warm = refs(growing.path); forgetTranscriptState();
    expect([warm, warm.flat()]).toEqual([refs(growing.path), ["image/webp pi-prompt:d4a9dbba:0", `image/webp pi:${CALL}:0`, "image/webp pi-prompt:faaa5772:0"]]);
  });

  it("validates blob integrity, symlinks, type/8 MiB caps, gone blobs, platform gate, and inline/escaped counting", async () => {
    const ok = store("blob-ok", SIMPLE);
    expect(refs(ok.path)).toEqual([["image/webp pi-prompt:u1:0"], []]);
    for (const [name, blobs] of [["blob-missing", {}], ["blob-tampered", { [DIGEST]: Buffer.concat([BLOB, Buffer.from("x")]) }]] as const) {
      const s = store(name, SIMPLE, blobs);
      expect([refs(s.path), await ompTranscriptImage(s.path, "pi-prompt:u1:0")]).toEqual([[[], []], null]);
    }
    const linked = store("blob-linked", SIMPLE, {});
    writeFileSync(join(root, "elsewhere.webp"), BLOB); symlinkSync(join(root, "elsewhere.webp"), join(linked.blobs, DIGEST));
    expect([ompBlobPicture(linked.blobs, "image/webp", `blob:sha256:${DIGEST}`), await ompTranscriptImage(linked.path, "pi-prompt:u1:0")]).toEqual([null, null]);

    const other = store("blob-dir-real", SIMPLE), linkedDir = store("blob-dir-linked", SIMPLE, {});
    rmSync(linkedDir.blobs, { recursive: true }); linkDirectory(other.blobs, linkedDir.blobs);
    expect([ompBlobStore(linkedDir.path), refs(linkedDir.path), await ompTranscriptImage(linkedDir.path, "pi-prompt:u1:0"), ompBlobPicture(linkedDir.blobs, "image/webp", `blob:sha256:${DIGEST}`), ompBlobPicture(other.blobs, "image/webp", `blob:sha256:${DIGEST}`)?.mediaType, await served(other.path, "pi-prompt:u1:0")])
      .toEqual([linkedDir.blobs, [[], []], null, null, "image/webp", OK_WEBP]);

    const svgBytes = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), exact = pngBuf(8 * 1024 * 1024), over = pngBuf(8 * 1024 * 1024 + 1);
    const typed = store("blob-types", jsonl(prompt("u1", [
      { type: "text", text: "these" }, picture(sha256(svgBytes), "image/png"), picture(DIGEST, "image/svg+xml"),
      picture(sha256(over), "image/png"), picture(sha256(exact), "image/png"),
      { type: "image", data: "blob:sha256:../../etc/passwd", mimeType: "image/png" },
      { type: "image", data: `blob:sha256:${DIGEST.toUpperCase()}`, mimeType: "image/webp" }, picture(),
    ]), answer("a1", "two")), { [DIGEST]: BLOB, [sha256(svgBytes)]: svgBytes, [sha256(exact)]: exact, [sha256(over)]: over });
    expect(refs(typed.path)).toEqual([["image/png pi-prompt:u1:2", "image/webp pi-prompt:u1:3"], []]);
    expect([await ompTranscriptImage(typed.path, "pi-prompt:u1:0"), await ompTranscriptImage(typed.path, "pi-prompt:u1:1"), (await ompTranscriptImage(typed.path, "pi-prompt:u1:2"))?.bytes.length, await served(typed.path, "pi-prompt:u1:3"), await ompTranscriptImage(typed.path, "pi-prompt:u1:4")])
      .toEqual([null, null, 8 * 1024 * 1024, OK_WEBP, null]);

    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"), gifD = sha256(gif);
    const twoText = jsonl(prompt("u1", [{ type: "text", text: "two" }, picture(), picture(gifD, "image/gif")]), answer("a1", "both"));
    const gone = store("blob-gone", twoText, { [DIGEST]: BLOB, [gifD]: gif });
    const parsed = () => parseOmpTranscript(twoText, Infinity, { images: true, blobs: gone.blobs }).map((t) => t.parts.flatMap((p) => p.kind === "image" ? [`${p.media_type} ${p.ref}`] : []));
    expect([refs(gone.path), parsed()]).toEqual([[["image/webp pi-prompt:u1:0", "image/gif pi-prompt:u1:1"], []], [["image/webp pi-prompt:u1:0", "image/gif pi-prompt:u1:1"], []]]);
    rmSync(join(gone.blobs, DIGEST));
    expect([parsed(), await ompTranscriptImage(gone.path, "pi-prompt:u1:0"), (await ompTranscriptImage(gone.path, "pi-prompt:u1:1"))?.mediaType]).toEqual([[["image/gif pi-prompt:u1:1"], []], null, "image/gif"]);
    writeFileSync(join(root, "gif-elsewhere"), gif); rmSync(join(gone.blobs, gifD)); symlinkSync(join(root, "gif-elsewhere"), join(gone.blobs, gifD));
    expect([parsed(), await ompTranscriptImage(gone.path, "pi-prompt:u1:1")]).toEqual([[[], []], null]);

    const noDesc = store("no-descriptor-open", jsonl(prompt("u1", [{ type: "text", text: "two" }, { type: "image", mimeType: "image/png", data: pngBuf(12).toString("base64") }, picture()]), answer("a1", "both")));
    blobPlatformForTests("freebsd");
    try {
      forgetTranscriptState();
      expect([refs(noDesc.path), (await ompTranscriptImage(noDesc.path, "pi-prompt:u1:0"))?.mediaType, await ompTranscriptImage(noDesc.path, "pi-prompt:u1:1")]).toEqual([[["image/png pi-prompt:u1:0"], []], "image/png", null]);
    } finally { blobPlatformForTests(null); forgetTranscriptState(); }
    expect(refs(noDesc.path)).toEqual([["image/png pi-prompt:u1:0", "image/webp pi-prompt:u1:1"], []]);

    const f1 = pngBuf(2 * 1024 * 1024, 1), f2 = pngBuf(1000, 2);
    const inl = (b: Buffer) => ({ type: "image", mimeType: "image/png", data: b.toString("base64") });
    const escInline = store("inline-escaped", jsonl(prompt("u1", [{ type: "text", text: "two inline" }, inl(f1), { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz4=" }, inl(f2)]), answer("a1", "both")).replaceAll("/", "\\/"));
    expect(refs(escInline.path)).toEqual([["image/png pi-prompt:u1:0", "image/png pi-prompt:u1:1"], []]);
    expect([Buffer.from((await ompTranscriptImage(escInline.path, "pi-prompt:u1:0"))!.bytes).equals(f1), Buffer.from((await ompTranscriptImage(escInline.path, "pi-prompt:u1:1"))!.bytes).equals(f2), await ompTranscriptImage(escInline.path, "pi-prompt:u1:2")]).toEqual([true, true, null]);
  });

  it("defends against TOCTOU store/agent/session/scan swaps and verifies authorization anchors", async () => {
    const other = store("swap-other", SIMPLE), own = store("swap-own", SIMPLE, {}), agent = join(own.blobs, "..");
    for (const swap of [{ at: "blob", place: own.blobs, link: other.blobs }, { at: "store", place: own.blobs, link: other.blobs }, { at: "store", place: agent, link: join(other.blobs, "..") }] as const) {
      let swapped = 0;
      aroundBlobOpenForTests((opening, open) => {
        if (opening !== swap.at) return open();
        renameSync(swap.place, `${swap.place}-aside`); linkDirectory(swap.link, swap.place); swapped++;
        try { return open(); } finally { unlinkSync(swap.place); renameSync(`${swap.place}-aside`, swap.place); }
      });
      try { expect([ompBlobPicture(own.blobs, "image/webp", `blob:sha256:${DIGEST}`), swapped]).toEqual([null, 1]); } finally { aroundBlobOpenForTests(null); }
    }
    let moves = 0;
    aroundBlobOpenForTests((opening, open) => {
      if (opening === "store") { renameSync(own.blobs, `${own.blobs}-aside`); renameSync(other.blobs, own.blobs); }
      else { renameSync(own.blobs, other.blobs); renameSync(`${own.blobs}-aside`, own.blobs); }
      moves++; return open();
    });
    try { expect(ompBlobPicture(own.blobs, "image/webp", `blob:sha256:${DIGEST}`)).toBeNull(); }
    finally { aroundBlobOpenForTests(null); if (moves === 1) { renameSync(own.blobs, other.blobs); renameSync(`${own.blobs}-aside`, own.blobs); } }
    expect(moves).toBeGreaterThanOrEqual(1);
    renameSync(agent, `${agent}-aside`); linkDirectory(join(other.blobs, ".."), agent);
    try { expect(ompBlobPicture(own.blobs, "image/webp", `blob:sha256:${DIGEST}`)).toBeNull(); } finally { unlinkSync(agent); renameSync(`${agent}-aside`, agent); }
    expect([await ompTranscriptImage(own.path, "pi-prompt:u1:0"), await served(other.path, "pi-prompt:u1:0")]).toEqual([null, OK_WEBP]);

    const aOther = store("anchor-other", SIMPLE), aOwn = store("anchor-own", SIMPLE, {});
    const sessions = (blobs: string) => join(blobs, "..", "sessions");
    const authorized = ompAuthorizedTranscript(authorizedTranscript(aOwn.path, sessions(aOwn.blobs))!);
    expect(authorized).toEqual({ path: aOwn.path, blobs: ompBlobAnchor(aOwn.blobs)!.identity });
    expect(authorized.blobs).not.toBe(ompBlobAnchor(aOther.blobs)!.identity);
    const aAgent = join(aOwn.blobs, ".."), oAgent = join(aOther.blobs, "..");
    renameSync(aAgent, `${aAgent}-aside`); linkDirectory(oAgent, aAgent);
    try { expect([await ompTranscriptImage(authorized.path, "pi-prompt:u1:0", authorized.blobs), await ompTranscriptImage(authorized.path, "pi-prompt:u1:0", null)]).toEqual([null, null]); }
    finally { unlinkSync(aAgent); renameSync(`${aAgent}-aside`, aAgent); }
    expect(await served(aOther.path, "pi-prompt:u1:0")).toEqual(OK_WEBP);
    const bare = store("anchor-bare", SIMPLE, {}); rmSync(bare.blobs, { recursive: true });
    expect(ompAuthorizedTranscript(authorizedTranscript(bare.path, sessions(bare.blobs))!)).toEqual({ path: bare.path, blobs: null });

    const checked = authorizedTranscript(aOwn.path, sessions(aOwn.blobs))!, ownId = ompBlobAnchor(aOwn.blobs)!.identity;
    betweenAuthorizationForTests((stage) => { if (stage === "after") { renameSync(aAgent, `${aAgent}-aside`); linkDirectory(oAgent, aAgent); } });
    try { expect(ompAuthorizedTranscript(checked)).toEqual({ path: aOwn.path, blobs: ownId }); } finally { betweenAuthorizationForTests(null); unlinkSync(aAgent); renameSync(`${aAgent}-aside`, aAgent); }

    const swapBoth = () => { renameSync(sessions(aOther.blobs), `${sessions(aOther.blobs)}-aside`); renameSync(sessions(aOwn.blobs), sessions(aOther.blobs)); renameSync(aAgent, `${aAgent}-aside`); renameSync(oAgent, aAgent); };
    const restoreBoth = () => { renameSync(aAgent, oAgent); renameSync(`${aAgent}-aside`, aAgent); renameSync(sessions(aOther.blobs), sessions(aOwn.blobs)); renameSync(`${sessions(aOther.blobs)}-aside`, sessions(aOther.blobs)); };
    let consistent: string | undefined;
    betweenAuthorizationForTests((s) => { if (s === "before") { swapBoth(); consistent = ompBlobAnchor(aOwn.blobs)!.identity; } });
    try { expect(ompAuthorizedTranscript(checked)).toEqual({ path: aOwn.path, blobs: consistent! }); expect(consistent).not.toBe(ownId); } finally { betweenAuthorizationForTests(null); restoreBoth(); }
    betweenAuthorizationForTests((s) => { if (s === "after") swapBoth(); });
    try { expect(ompAuthorizedTranscript(checked)).toEqual({ path: aOwn.path, blobs: null }); } finally { betweenAuthorizationForTests(null); restoreBoth(); }
    const sDir = sessions(aOwn.blobs);
    betweenAuthorizationForTests((s) => { if (s === "after") { renameSync(sDir, `${sDir}-aside`); renameSync(sessions(aOther.blobs), sDir); } });
    try { expect(ompAuthorizedTranscript(checked)).toEqual({ path: aOwn.path, blobs: null }); } finally { betweenAuthorizationForTests(null); renameSync(sDir, sessions(aOther.blobs)); renameSync(`${sDir}-aside`, sDir); }
    expect(ompAuthorizedTranscript(checked)).toEqual({ path: aOwn.path, blobs: ompBlobAnchor(aOwn.blobs)!.identity });

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=", "base64");
    const foreign = Buffer.from(png); foreign[foreign.length - 1]! ^= 1;
    const mkText = (b: Buffer) => jsonl(prompt("u1", [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: b.toString("base64") }]), answer("a1", "seen"));
    const sc = store("swapped-scan", mkText(png)), folder = join(sc.path, ".."), elsewhere = join(root, "swapped-scan-elsewhere"), away = join(root, "swapped-scan-away");
    mkdirSync(elsewhere); writeFileSync(join(elsewhere, basename(sc.path)), mkText(foreign));
    expect(Buffer.from((await ompTranscriptImage(sc.path, "pi-prompt:u1:0"))!.bytes).equals(png)).toBe(true);
    forgetTranscriptState();
    const counts = { opens: 0, swaps: 0 }, realOpen = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] !== sc.path || counts.opens++ === 0) return realOpen(...args);
      counts.swaps++; renameSync(folder, away); renameSync(elsewhere, folder);
      try { return realOpen(...args); } finally { renameSync(folder, elsewhere); renameSync(away, folder); }
    }) as typeof fs.openSync);
    let image: Awaited<ReturnType<typeof ompTranscriptImage>>;
    try { image = await ompTranscriptImage(sc.path, "pi-prompt:u1:0"); } finally { spy.mockRestore(); }
    expect(counts.swaps).toBeGreaterThan(0);
    expect(image !== null && Buffer.from(image.bytes).equals(foreign) ? "FOREIGN" : image).toBeNull();
  });

  it.skipIf(process.platform === "win32")("anchors the store of a session whose file name holds a colon", () => {
    const { path, blobs } = store("colon-name", jsonl(prompt("u1", [picture()]), answer("a1", "a webp")));
    const named = join(path, "..", "named:session.jsonl");
    renameSync(path, named);
    expect(ompAuthorizedTranscript(authorizedTranscript(named, join(blobs, "..", "sessions"))!)).toEqual({ path: named, blobs: ompBlobAnchor(blobs)!.identity });
  });

  it.skipIf(process.platform !== "win32")("serves a store named by another spelling of its path: a short 8.3 name, another letter case", async () => {
    const { blobs } = store("a-store-of-a-long-name", jsonl(prompt("u1", [picture()])));
    const { dlopen, FFIType } = await import("bun:ffi");
    const kernel = dlopen("kernel32.dll", { GetShortPathNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 } });
    const ans = Buffer.alloc(2 * 32_768), units = kernel.symbols.GetShortPathNameW(Buffer.from(`${blobs}\0`, "utf16le"), ans, 32_768);
    kernel.close();
    const short = ans.toString("utf16le", 0, units * 2);
    expect(short === blobs || short.includes("~")).toBe(true);
    for (const s of [short, blobs.replace("a-store-of-a-long-name", "A-STORE-OF-A-LONG-NAME"), blobs.replace("a-store-of-a-long-name", "A-Store-Of-A-Long-Name")]) {
      expect(ompBlobPicture(s, "image/webp", `blob:sha256:${DIGEST}`)?.mediaType).toBe("image/webp");
    }
  });

  it.skipIf(process.platform !== "win32")("holds a store to its path only when every name on it is walked: no `/`, no device path", () => {
    const real = join(root, "walk-real");
    mkdirSync(join(real, "agent", "blobs"), { recursive: true }); linkDirectory(real, join(root, "walk-link"));
    const held = openHeldDirectory(join(real, "agent", "blobs"));
    try {
      const hidden = [`${join(root, "walk-link")}/agent\\blobs`, `\\\\.\\${join(root, "walk-link", "agent", "blobs")}`, join(root, "walk-link", "agent", "blobs")];
      expect([held.isAt(join(real, "agent", "blobs")), ...hidden.map((p) => held.isAt(p))]).toEqual([true, false, false, false]);
    } finally { held.close(); }
  });

  it.skipIf(caseSensitive === null)("holds a store to its own name where letter case tells two directories apart", () => {
    const dir = caseSensitive!;
    mkdirSync(join(dir, "Box")); mkdirSync(join(dir, "box")); mkdirSync(join(dir, "AGENT", "blobs"), { recursive: true });
    linkDirectory(join(dir, "AGENT"), join(dir, "agent"));
    const isAt = (held: string, named: string) => { const s = openHeldDirectory(held); try { return s.isAt(named); } finally { s.close(); } };
    expect([isAt(join(dir, "box"), join(dir, "box")), isAt(join(dir, "box"), join(dir, "Box")), isAt(join(dir, "AGENT", "blobs"), join(dir, "agent", "blobs"))]).toEqual([true, false, false]);
  });

  it("never holds the event loop for more than a few windows, however many small records it judges", async () => {
    const words = "call c1 again ".repeat(90), many = Array.from({ length: 30_000 }, (_, i) => answer(`n${i}`, words));
    const { path } = store("many-records", jsonl(prompt("u1", [{ type: "text", text: "read it" }]), ...many, call("a1", "c1"), result("r1", "c1", [picture()]), answer("a2", "done")));
    forgetTranscriptState();
    let since = 0, sinceLarge = 0, most = 0, mostLarge = 0, total = 0, looking = true;
    const real = Buffer.alloc.bind(Buffer);
    const counting = spyOn(Buffer, "alloc").mockImplementation(((...args: Parameters<typeof Buffer.alloc>) => {
      since++; total++; if (Number(args[0]) >= 1024 * 1024) sinceLarge++; return real(...args);
    }) as typeof Buffer.alloc);
    const turn = () => { most = Math.max(most, since); mostLarge = Math.max(mostLarge, sinceLarge); since = 0; sinceLarge = 0; if (looking) setImmediate(turn); };
    try { setImmediate(turn); expect(await served(path, "pi:c1:0")).toEqual(OK_WEBP); }
    finally { looking = false; most = Math.max(most, since); mostLarge = Math.max(mostLarge, sinceLarge); counting.mockRestore(); }
    expect(total).toBeGreaterThan(30_000); expect(mostLarge).toBeLessThanOrEqual(2); expect(most).toBeLessThanOrEqual(400);
  }, 30_000);

  it("yields between windows on large transcripts and bounds per-window Buffer allocations", async () => {
    const pad = "x".repeat(20 * 1024 * 1024);
    const { path } = store("event-loop", jsonl(prompt("u1", [{ type: "text", text: "read it" }]), answer("n1", pad), call("a1", "c1"), result("r1", "c1", [picture()]), answer("a2", "done")));
    expect(await served(path, "pi:c1:0")).toEqual(OK_WEBP);
    let turns = 0, looking = true;
    const turn = () => { if (looking) { turns++; setImmediate(turn); } };
    setImmediate(turn);
    expect(await served(path, "pi:c1:0")).toEqual(OK_WEBP);
    looking = false; expect(turns).toBeGreaterThanOrEqual(20);

    const [first, second] = [pngBuf(3 * 1024 * 1024, 1), pngBuf(3 * 1024 * 1024, 2)];
    const largeBlobs = store("blob-large", jsonl(prompt("u1", [{ type: "text", text: "two large" }, picture(sha256(first), "image/png"), picture(sha256(second), "image/png")]), answer("a1", "both")), { [sha256(first)]: first, [sha256(second)]: second });
    const alloc = spyOn(Buffer, "alloc");
    try {
      forgetTranscriptState();
      expect(refs(largeBlobs.path)).toEqual([["image/png pi-prompt:u1:0", "image/png pi-prompt:u1:1"], []]);
      expect(Math.max(...alloc.mock.calls.map(([s]) => Number(s)))).toBeLessThanOrEqual(1024 * 1024);
      forgetTranscriptState(); alloc.mockClear();
      expect(Buffer.from((await ompTranscriptImage(largeBlobs.path, "pi-prompt:u1:1"))!.bytes).equals(second)).toBe(true);
      expect(alloc.mock.calls.map(([s]) => Number(s)).filter((s) => s > 1024 * 1024)).toEqual([second.length]);

      const largeRec = store("large", jsonl(prompt("u1", [{ type: "text", text: "read it" }]),
        { ...call("a1", "c1"), message: { ...call("a1", "c1").message, content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "shot.png", pad } }] } },
        result("r1", "c1", [{ type: "text", text: pad }, picture()]), answer("a2", "done")));
      expect(await served(largeRec.path, "pi:c1:0")).toEqual(OK_WEBP);
      alloc.mockClear();
      expect(await served(largeRec.path, "pi:c1:0")).toEqual(OK_WEBP);
      expect(Math.max(...alloc.mock.calls.map(([s]) => Number(s)))).toBeLessThanOrEqual(1024 * 1024);
    } finally { alloc.mockRestore(); }
  }, 30_000);
});
