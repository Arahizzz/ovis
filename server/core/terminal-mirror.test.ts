import { afterEach, beforeEach, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mirrorFrame } from "../mirror.ts";
import { startFakeUnixRpc, type FakeUnixRpcServer } from "../server-test-helpers.ts";
import { connectionData, type Client } from "./connections.ts";
import { createTerminalRegistry } from "./terminals.ts";

type Frame = Record<string, unknown> & { type: string };
const FRAME_A = JSON.stringify({ type: "terminal.frame", full: true, width: 80, height: 24, encoding: "ansi", bytes: "QQ==" });
const attach = { type: "attach", pane_id: "p", cols: 80, rows: 24, flow_control: "ack" } as const;
const claim = { ...attach, windows_fit: true } as const;
const detachP = { type: "detach", pane_id: "p" } as const;

let rpc: FakeUnixRpcServer, previousSocket: string | undefined, reads: AsyncIterator<(text: string) => void>;
const nextRead = async () => (await reads.next()).value as (text: string) => void;

beforeEach(() => {
  const queued: ((text: string) => void)[] = [];
  let waiting: ((answer: (text: string) => void) => void) | null = null;
  reads = { next: () => new Promise((resolve) => { const done = (v: (t: string) => void) => resolve({ value: v, done: false }), r = queued.shift(); if (r) done(r); else waiting = done; }) };
  rpc = startFakeUnixRpc((request, socket) => {
    if (request.method === "session.snapshot") return { result: { snapshot: { panes: [{ pane_id: "p", terminal_id: "t" }], layouts: [{ panes: [{ pane_id: "p", rect: { width: 80, height: 24 } }] }] } } };
    if (request.method === "pane.read") {
      const reply = (text: string) => { socket.write(`${JSON.stringify({ id: request.id, result: { read: { text } } })}\n`); socket.end(); };
      if (waiting) { const take = waiting; waiting = null; take(reply); } else queued.push(reply);
      return;
    }
    throw new Error(`unexpected RPC ${request.method}`);
  }, { prefix: "herdr-terminal-mirror-" });
  previousSocket = process.env.HERDR_SOCKET; process.env.HERDR_SOCKET = rpc.socketPath;
});
afterEach(() => { rpc.close(); if (previousSocket === undefined) delete process.env.HERDR_SOCKET; else process.env.HERDR_SOCKET = previousSocket; });

const writeControl = (name: string, body: string) => { const c = join(rpc.dir, name); writeFileSync(c, `#!${process.execPath}\n${body}`, { mode: 0o700 }); return c; };

function recorder(onMessage?: (frame: Frame) => void, readOnly = false) {
  const frames: Frame[] = [], grids: Frame[] = [], waiters: { count: number; done: () => void }[] = [];
  const client = {
    data: connectionData({ deviceId: undefined, readOnly }), readyState: WebSocket.OPEN, getBufferedAmount: () => 0, close() {},
    send(raw: string) {
      const frame = JSON.parse(raw) as Frame;
      onMessage?.(frame);
      if (frame.type === "pane-geometry") grids.push(frame);
      if (frame.type === "pty-data") frames.push(frame);
      for (const w of waiters.filter((e) => frames.length >= e.count)) w.done();
      return raw.length;
    },
  };
  const until = (count: number): Promise<Frame[]> => {
    if (frames.length >= count) return Promise.resolve(frames);
    const arrived = Promise.withResolvers<Frame[]>();
    const timer = setTimeout(() => arrived.reject(new Error(`pty-data frame ${count} did not arrive`)), 5000);
    waiters.push({ count, done: () => { clearTimeout(timer); arrived.resolve(frames); } });
    return arrived.promise;
  };
  return { client, frames, grids, until };
}

type RegistryOpts = { control?: string; holdPending?: (client: Client, pane?: string) => void; retryFor?: number; stopConversations?: boolean };
async function withRegistry(clients: Client[], opts: RegistryOpts, fn: (r: ReturnType<typeof createTerminalRegistry>) => Promise<void>) {
  const r = createTerminalRegistry({
    options: {}, clients: new Set(clients), stopped: () => false, terminalAttach: async () => false,
    nativeControl: opts.control ? async () => opts.control! : undefined,
    holdFor: 0, heldRetry: 0, retryFor: opts.retryFor ?? 0, relookupFor: 0,
    holdPending: opts.holdPending ?? (() => {}), holdPendingPane() {}, attached() {}, inputReady() {}, end() {},
  });
  try { await fn(r); } finally { r.closeAttachments(); if (opts.stopConversations) r.conversations.stop(); }
}

it.skipIf(process.platform === "win32")("recovers Windows fit after more than two history read refusals", async () => {
  const command = writeControl("busy-control", `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const log = import.meta.path + ".attempts", count = existsSync(log) ? readFileSync(log, "utf8").length : 0; appendFileSync(log, ".");
if (count < 3) { console.log(JSON.stringify({type:"terminal.closed",reason:"terminal attach failed: terminal t has a read in progress; retry"})); process.exit(0); }
console.log(${JSON.stringify(FRAME_A)}); for await (const _ of console) {}`);
  const result = Promise.withResolvers<Frame>();
  const owner = recorder((f) => { if (f.code === "input_not_ready" || (f.type === "input-ready" && f.ready !== false)) result.resolve(f); });
  await withRegistry([owner.client], { control: command, retryFor: 2_000 }, async (r) => {
    await r.terminalFrames.attach(owner.client, claim);
    expect([(await result.promise).type, r.sight(owner.client, "p").facts().ready, readFileSync(`${command}.attempts`, "utf8")]).toEqual(["input-ready", true, "...."]);
  });
});

it.skipIf(process.platform === "win32")("delivers accepted fit input before an explicit detach gives up the slot", async () => {
  const command = writeControl("draining-control", `import { appendFileSync } from "node:fs"; console.log(${JSON.stringify(FRAME_A)});
if (process.argv.includes("80")) { const input = []; for await (const l of console) { const f = JSON.parse(l); if (f.type === "terminal.input") input.push(f.text); if (f.type === "terminal.release") { appendFileSync(import.meta.path + ".typed", input.join("")); process.exit(0); } } } else for await (const _ of console) {}`);
  const owner = recorder(), waiting = recorder();
  await withRegistry([owner.client, waiting.client], { control: command }, async (r) => {
    await r.terminalFrames.attach(owner.client, claim); await owner.until(1);
    await r.terminalFrames.attach(waiting.client, { ...claim, cols: 65 });
    expect(r.sight(owner.client, "p").write("accepted")).toBe(true);
    r.terminalFrames.detach(owner.client, detachP);
    await waiting.until(2);
    expect(readFileSync(`${command}.typed`, "utf8")).toBe("accepted");
  });
});

it.skipIf(process.platform === "win32")("explains why a fixed-size viewer cannot type after an uncertain controller exit", async () => {
  const command = writeControl("lost-control", `console.log(${JSON.stringify(FRAME_A)}); for await (const _ of console) process.exit(1);`);
  const notices: Frame[] = [], owner = recorder(), fixed = recorder((f) => { if (f.type === "error") notices.push(f); });
  let leaving = false, detachOwner: () => void = () => {};
  await withRegistry([owner.client, fixed.client], { control: command, holdPending: (c) => { if (c === owner.client && leaving) { leaving = false; queueMicrotask(detachOwner); } } }, async (r) => {
    detachOwner = () => r.terminalFrames.detach(owner.client, detachP);
    await r.terminalFrames.attach(owner.client, claim); await owner.until(1);
    (await nextRead())("retired screen");
    await r.terminalFrames.attach(fixed.client, { ...attach, keep_size: true }); await fixed.until(1);
    leaving = true;
    expect(r.sight(owner.client, "p").write("end control")).toBe(true);
    (await nextRead())("fixed mirror still live");
    expect((await fixed.until(2))[1]?.data).toContain("fixed mirror still live");
    expect(r.sight(fixed.client, "p").write("not safe to send")).toBe(false);
    expect(notices).toEqual([expect.objectContaining({ code: "input_not_ready", pane_id: "p" })]);
  });
});

it.skipIf(process.platform === "win32")("keeps a legacy observer's screen ready when a Windows controller joins", async () => {
  const command = writeControl("observe-control", `console.log(JSON.stringify({type:"terminal.frame",full:true,width:80,height:24,encoding:"ansi",bytes:"Y29udHJvbGxlZCBzY3JlZW4="})); for await (const _ of console) {}`);
  const readiness: Frame[] = [], ownerOrder: string[] = [];
  const viewer = recorder((f) => { if (f.type === "input-ready") readiness.push(f); }, true);
  const owner = recorder((f) => {
    if (f.type === "input-ready") ownerOrder.push(f.ready === false ? "pending" : "ready");
    if (f.type === "pane-geometry" && f.fixed === false) ownerOrder.push("grid");
    if (f.type === "pty-data") ownerOrder.push("screen");
  });
  await withRegistry([viewer.client, owner.client], { control: command }, async (r) => {
    await r.terminalFrames.attach(viewer.client, attach); (await nextRead())("fixed screen"); await viewer.until(1);
    await r.terminalFrames.attach(owner.client, claim);
    expect([(await viewer.until(2))[1]?.data, readiness, ownerOrder, r.sight(viewer.client, "p").write("observer input")]).toEqual(["controlled screen", [{ type: "input-ready", pane_id: "p" }], ["pending", "grid", "ready", "screen"], false]);
  });
});

it.skipIf(process.platform === "win32")("claims Windows fit after an external holder leaves without another action or takeover", async () => {
  const command = writeControl("external-control", `import { existsSync, writeFileSync } from "node:fs"; const attempted = import.meta.path + ".attempted";
if (process.argv.includes("--takeover")) process.exit(2);
if (!existsSync(attempted)) { writeFileSync(attempted, ""); console.log(JSON.stringify({type:"terminal.closed",reason:"already has an attached client"})); process.exit(0); }
console.log(${JSON.stringify(FRAME_A)}); for await (const _ of console) {}`);
  const status: string[] = [];
  const viewer = recorder((f) => { if (f.code === "attach_held") status.push("held"); if (f.type === "attach-resumed") status.push("resumed"); });
  await withRegistry([viewer.client], { control: command }, async (r) => {
    await r.terminalFrames.attach(viewer.client, claim); await viewer.until(1);
    expect(viewer.grids.at(-1)).toMatchObject({ fixed: false, windows_fit: true });
    expect(status).toEqual(["held", "resumed"]);
  });
});

it.skipIf(process.platform === "win32")("gives a late passive viewer a full fixed mirror when the controller's replay lost the screen", async () => {
  const command = writeControl("large-control", `console.log(JSON.stringify({type:"terminal.frame",full:true,width:80,height:24,encoding:"ansi",bytes:Buffer.from("A".repeat(160000)).toString("base64")})); for await (const _ of console) {}`);
  const owner = recorder(), watcher = recorder();
  await withRegistry([owner.client, watcher.client], { control: command }, async (r) => {
    await r.terminalFrames.attach(owner.client, claim); await owner.until(1);
    (await nextRead())("retired screen");
    await r.terminalFrames.attach(watcher.client, { ...attach, keep_size: true });
    expect(watcher.frames).toEqual([]);
    (await nextRead())("complete passive screen");
    expect((await watcher.until(1))[0]?.data).toContain("complete passive screen");
    expect(owner.frames).toHaveLength(1);
  });
});

it.skipIf(process.platform === "win32")("invalidates deferred input across a Windows fit grant, release and new owner; resize alone cannot obtain a grant", async () => {
  const command = writeControl("control", `if (process.argv.includes("--takeover")) process.exit(1); const size = (f) => Number(process.argv[process.argv.indexOf(f) + 1]);
console.log(JSON.stringify({type:"terminal.frame",full:true,width:size("--cols"),height:size("--rows"),encoding:"ansi",bytes:"QQ=="})); for await (const _ of console) {}`);
  const resumedMirror = Promise.withResolvers<void>();
  let checkMirror = () => false;
  const a = recorder(), b = recorder((f) => { if (f.type === "input-ready" && f.ready !== false && checkMirror()) resumedMirror.resolve(); });
  await withRegistry([a.client, b.client], { control: command }, async (r) => {
    checkMirror = () => r.sight(b.client, "p").facts().mirror;
    const f = r.terminalFrames;
    await f.attach(a.client, { ...claim, keep_size: true });
    const idle = r.sight(a.client, "p");
    await f.resize(a.client, { type: "resize", pane_id: "p", cols: 42, rows: 14 });
    expect(r.sight(a.client, "p").facts().mirror).toBe(true);
    await f.attach(a.client, claim); await a.until(1);
    const owned = r.sight(a.client, "p"); expect(owned.facts().ready).toBe(true);
    a.grids.length = 0; await f.attach(a.client, claim);
    expect(a.grids).toContainEqual({ type: "pane-geometry", pane_id: "p", cols: 80, rows: 24, fixed: false, windows_fit: true });
    expect([idle.facts().samePty, idle.write("stale mirror")]).toEqual([false, false]);
    await f.attach(b.client, claim); expect(r.sight(b.client, "p").facts().currentHeld).toBe(true);
    await f.resize(b.client, { type: "resize", pane_id: "p", cols: 44, rows: 15 });
    expect(a.grids.at(-1)).toMatchObject({ cols: 80, rows: 24, fixed: false });
    f["take-over"](b.client, { type: "take-over", pane_id: "p" }); await b.until(2);
    expect(b.grids.at(-1)).toMatchObject({ cols: 44, rows: 15, fixed: false });
    expect([owned.facts().samePty, owned.write("retired")]).toEqual([false, false]);
    const second = r.sight(b.client, "p"); expect(second.facts().ready).toBe(true);
    f.detach(a.client, detachP); r.releaseFit(b.client);
    expect(second.write("demoted")).toBe(false);
    await resumedMirror.promise;
    await f.resize(b.client, { type: "resize", pane_id: "p", cols: 42, rows: 14 });
    expect(r.sight(b.client, "p").facts()).toMatchObject({ mirror: true, ready: true });
  });
});

it.skipIf(process.platform === "win32")("retries an unconfirmed failure and hands a released lease to a waiting viewer without takeover", async () => {
  const command = writeControl("flaky-control", `import { appendFileSync, existsSync } from "node:fs"; const log = import.meta.path + ".attempts", first = !existsSync(log);
appendFileSync(log, process.argv.includes("--takeover") ? "takeover\\n" : "ordinary\\n"); if (first) process.exit(1);
if (process.argv.includes("51")) { console.log(JSON.stringify({type:"terminal.closed",reason:"already has an attached client"})); process.exit(0); }
console.log(${JSON.stringify(FRAME_A)}); for await (const _ of console) process.exit(1);`);
  const resumed = Promise.withResolvers<void>(), externalHeld = Promise.withResolvers<void>();
  let refusals = 0, leaveDuringRetirement = false, detachA = () => {};
  const a = recorder(), b = recorder((f) => { if (f.type === "attach-resumed") resumed.resolve(); });
  const c = recorder((f) => { if (f.code === "attach_held" && ++refusals === 2) externalHeld.resolve(); });
  await withRegistry([a.client, b.client, c.client], { control: command, holdPending: (cl) => { if (cl === a.client && leaveDuringRetirement) { leaveDuringRetirement = false; queueMicrotask(detachA); } } }, async (r) => {
    detachA = () => r.terminalFrames.detach(a.client, detachP);
    await r.terminalFrames.attach(a.client, claim); await a.until(1);
    expect([r.sight(a.client, "p").facts().ready, r.sight(a.client, "p").write("end recovered session")]).toEqual([true, true]);
    await a.until(2);
    await r.terminalFrames.attach(b.client, claim); expect(r.sight(b.client, "p").write("held")).toBe(false);
    leaveDuringRetirement = true; expect(r.sight(a.client, "p").write("end before owner leaves")).toBe(true);
    await resumed.promise;
    expect(r.sight(b.client, "p").facts()).toMatchObject({ ready: true, currentHeld: false, mirror: false });
    await r.terminalFrames.attach(c.client, { ...claim, cols: 51 });
    r.terminalFrames.detach(b.client, detachP);
    await externalHeld.promise;
    expect([r.sight(c.client, "p").write("external holder"), readFileSync(`${command}.attempts`, "utf8").trim().split("\n")]).toEqual([false, Array(5).fill("ordinary")]);
  });
});

it("marks a mirror's first screen as replay for a client that attached before it was read", async () => {
  const first = recorder(), joiner = recorder();
  await withRegistry([first.client, joiner.client], { stopConversations: true }, async (r) => {
    await r.terminalFrames.attach(first.client, attach);
    const answerFirst = await nextRead();
    expect(first.frames).toEqual([]);
    answerFirst("retained screen");
    const [initial] = await first.until(1);
    expect([initial!.data, initial!.replay, (initial!.flow as { offset: number }).offset]).toEqual([mirrorFrame("retained screen", 24), true, Buffer.byteLength(String(initial!.data))]);
    await r.terminalFrames.attach(joiner.client, attach);
    const [joined] = await joiner.until(1);
    expect([joined!.data, joined!.replay]).toEqual([initial!.data, true]);
    (await nextRead())("live screen");
    const [, live] = await first.until(2), [, liveJoined] = await joiner.until(2);
    for (const [frame, before] of [[live!, initial!], [liveJoined!, joined!]] as const) {
      expect([frame.replay, (frame.flow as { offset: number }).offset]).toEqual([undefined, Buffer.byteLength(String(before.data)) + Buffer.byteLength(String(frame.data))]);
    }
  });
});

it("does not carry a pending first-screen mark into a later attach of a client that left", async () => {
  const leaver = recorder(), stayer = recorder();
  await withRegistry([leaver.client, stayer.client], { stopConversations: true }, async (r) => {
    await r.terminalFrames.attach(leaver.client, attach); await r.terminalFrames.attach(stayer.client, attach);
    const answerFirst = await nextRead();
    r.terminalFrames.detach(leaver.client, detachP);
    answerFirst("retained screen");
    expect([(await stayer.until(1))[0]!.replay, leaver.frames]).toEqual([true, []]);
    await r.terminalFrames.attach(leaver.client, attach);
    (await nextRead())("live screen");
    const [replayed, live] = await leaver.until(2);
    expect([replayed!.replay, live!.replay]).toEqual([true, undefined]);
  });
});
