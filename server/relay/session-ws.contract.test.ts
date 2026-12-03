import { afterEach, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { ClientMessage, ServerMessage } from "../../shared/protocol.ts";
import { RECEIPT_RESUME_ID } from "../../shared/receipt-resume.ts";
import { decodeFrame, FrameType, LARGE_WS_MESSAGES, LIMITS_V1 } from "../../shared/relay-mux.ts";
import type { createCore } from "../core/index.ts";
import { handleRequest } from "../dispatch.ts";
import * as herdr from "../herdr/client.ts";
import { herdrRpc, paneRead, paneSendKeys, paneSendText } from "../herdr/client.ts";
import { OUTPUT_HARD_BYTES, OUTPUT_HIGH_BYTES, OUTPUT_LOW_BYTES, OUTPUT_STALL_MS } from "../output-window.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture, TestClock } from "./test-helpers.ts";
import { VirtualSocket } from "./virtual-socket.ts";

type Link = Awaited<ReturnType<typeof relayConnection>>;
type CoreSocket = Parameters<ReturnType<typeof createCore>["socketHandlers"]["open"]>[0];
const fixtures: ReturnType<typeof relayFixture>[] = [];
const workspaces: string[] = [];
const restores: (() => void)[] = [];
function fixture(options: Parameters<typeof relayFixture>[1] = {}) {
  const value = relayFixture(false, { sidecar: true, ...options });
  fixtures.push(value);
  return value;
}
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const item of fixtures.splice(0)) item.close();
  for (const workspace of workspaces.splice(0)) await herdrRpc("workspace.close", { workspace_id: workspace });
});

async function pane(f: ReturnType<typeof fixture>, animate = false) {
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>(
    "workspace.create", { label: "ovis-test-relay-ws", cwd: f.stateDir, focus: false },
  );
  workspaces.push(created.workspace.workspace_id);
  const id = created.root_pane.pane_id;
  if (animate) {
    // A paced real terminal animation, not a test synchronization delay. Start before attaching:
    // herdr's attach-time terminal queries must never swallow the program's initial keystrokes.
    await paneSendText(id, `python3 -u -c 'import sys,time,itertools
for i in itertools.count(): sys.stdout.write("\\033[H"+(str(i%10)*79+"\\n")*23); sys.stdout.flush(); time.sleep(.01)'`);
    await paneSendKeys(id, ["Enter"]);
  }
  return id;
}

async function connection(f: ReturnType<typeof fixture>, role: "drive" | "watch" = "drive",
  options: Parameters<typeof relayConnection>[1] = {}) {
  const device = await relayDevice(f, role);
  const link = await relayConnection(f, { websocket: f.app.context.services.core.socketHandlers, ...options });
  await link.auth(device);
  return { link, device };
}

async function attach(link: Link, paneId: string, ack = true) {
  const socket = link.openSocket();
  let bytes = 0, frames = 0;
  let last: Extract<ServerMessage, { type: "pty-data" }> | undefined;
  socket.listeners.add((message) => {
    if (message.type !== "pty-data" || message.pane_id !== paneId) return;
    bytes += Buffer.byteLength(message.data);
    frames++;
    last = message;
    if (ack && message.flow) socket.send({ type: "pty-ack", pane_id: paneId, ...message.flow });
  });
  await socket.opened;
  socket.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
  await socket.until((message) => message.type === "pty-data" && message.pane_id === paneId);
  return { socket, get bytes() { return bytes; }, get frames() { return frames; }, get last() { return last; } };
}

function holdKeyWrite() {
  const entered = deferred<void>(), release = deferred<void>(), settled = deferred<void>();
  const send = herdr.paneSendKeys;
  const held = spyOn(herdr, "paneSendKeys").mockImplementation(async (paneId, keys, socketPath, guard) => {
    if (!guard) return send(paneId, keys, socketPath);
    entered.resolve();
    await release.promise;
    try { return await send(paneId, keys, socketPath, guard); }
    finally { settled.resolve(); }
  });
  restores.push(() => { release.resolve(); held.mockRestore(); });
  return { entered: bounded(entered.promise), release: () => { release.resolve(); return bounded(settled.promise); }, restore: () => held.mockRestore() };
}

function printed(socket: Awaited<ReturnType<typeof attach>>["socket"], paneId: string, text: string) {
  let output = "";
  const shown = deferred<void>();
  socket.listeners.add((message) => {
    if (message.type === "pty-data" && message.pane_id === paneId && (output += message.data).includes(text)) shown.resolve();
  });
  return bounded(shown.promise);
}

async function textAfterMarker(socket: Awaited<ReturnType<typeof attach>>["socket"], paneId: string) {
  const done = printed(socket, paneId, "DONE");
  await paneSendText(paneId, "\u0015printf 'D%sE\\n' ON");
  await paneSendKeys(paneId, ["Enter"]);
  await done;
  return (await paneRead({ paneId, source: "recent" })).text;
}

async function expectWatchRefused(socket: Awaited<ReturnType<typeof attach>>["socket"], paneId: string) {
  socket.send({ type: "role", mode: "interact" });
  expect(await socket.until((message) => message.type === "role-ack")).toMatchObject({ mode: "observe" });
  socket.send({ type: "input", pane_id: paneId, text: "forbidden\r" });
  expect(await socket.until((message) => message.type === "error")).toMatchObject({ code: "read_only" });
}

/** Opens a VirtualSocket backed by custom handlers and returns the client stream + server VirtualSocket. */
async function openVirtualWs(opts: {
  clock?: TestClock;
  large?: boolean;
  onMessage?: (socket: VirtualSocket, raw: string | Buffer) => void | Promise<void>;
  onClose?: (socket: VirtualSocket, code: number) => void;
  onDrain?: () => void;
} = {}) {
  const f = fixture();
  const made = deferred<VirtualSocket>();
  const device = await relayDevice(f, "drive");
  const link = await relayConnection(f, {
    clock: opts.clock,
    websocket: {
      open(socket) {
        if (!(socket instanceof VirtualSocket)) throw new Error("Missing virtual socket");
        made.resolve(socket);
      },
      message(socket, raw) { return opts.onMessage?.(socket as VirtualSocket, raw as string | Buffer); },
      close(socket, code) { opts.onClose?.(socket as VirtualSocket, code); },
      drain() { opts.onDrain?.(); },
    },
  });
  if (opts.large) link.mux.receiveLargeMessages();
  await link.auth(device, opts.large ? [LARGE_WS_MESSAGES] : undefined);
  const stream = link.mux.openWs({ target: "/ws", headers: [], protocols: [] });
  return { f, link, device, stream, socket: () => bounded(made.promise) };
}

it("terminal queue isolation over relay", async () => {
  const f = fixture();
  const paneId = await pane(f, true);
  const core = f.app.context.services.core;
  let serverSocket: CoreSocket | undefined;
  const open = core.socketHandlers.open;
  const opened = spyOn(core.socketHandlers, "open").mockImplementation((socket) => { serverSocket = socket; return open(socket); });
  restores.push(() => opened.mockRestore());
  const chunk = Buffer.alloc(2 * 1024 * 1024, 0x5a);
  const total = 40 * 1024 * 1024;
  const { link } = await connection(f, "drive", {
    dispatch: (request, context) => {
      if (new URL(request.url).pathname !== "/api/download") return handleRequest(request, context);
      let remaining = total;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!remaining) { controller.close(); return; }
          controller.enqueue(chunk);
          remaining -= chunk.length;
        },
      }, { highWaterMark: 0 }), { headers: { "content-length": String(total) } }));
    },
  });
  const terminal = await attach(link, paneId);
  const download = await link.open("/api/download").response;
  await terminal.socket.until(() => terminal.bytes >= OUTPUT_HIGH_BYTES * 2);
  if (!serverSocket) throw new Error("Missing virtual socket");
  await link.flush();
  expect(link.session.bufferedBytes).toBeGreaterThan(OUTPUT_HARD_BYTES);
  expect(serverSocket.getBufferedAmount()).toBe(0);
  expect(link.session.mux.stats.queuedBytes).toBeGreaterThan(0);
  const before = terminal.bytes;
  const digest = createHash("sha256");
  const reader = download.body?.getReader();
  if (!reader) throw new Error("Missing download");
  let received = 0;
  try {
    for (;;) {
      const result = await bounded(reader.read());
      if (result.done) break;
      received += result.value.length;
      digest.update(result.value);
    }
  } finally { reader.releaseLock(); }
  await terminal.socket.until(() => terminal.bytes > before + 4096);
  await link.flush();
  const expected = createHash("sha256");
  for (let offset = 0; offset < total; offset += chunk.length) expected.update(chunk);
  expect([received, digest.digest("hex")]).toEqual([total, expected.digest("hex")]);
  expect(link.frames.filter((frame) => frame.type === FrameType.WS_CLOSE)).toHaveLength(0);
  expect(link.channel.isOpen()).toBe(true);
  console.log(`ISOLATION download=${received} terminal_bytes=${terminal.bytes} frames=${terminal.frames} buffered=${serverSocket.getBufferedAmount()} WS_CLOSE=0 channel_open=${link.channel.isOpen()}`);
}, 30_000);

it("closes exactly one stalled terminal with 4008 while HTTP and the channel survive", async () => {
  const f = fixture();
  const paneId = await pane(f, true);
  const { link } = await connection(f);
  const terminal = await attach(link, paneId, false);
  const closes: { code: number | null; abort: boolean }[] = [];
  link.onFrame = (frame) => { if (frame.type === FrameType.WS_CLOSE && frame.stream_id === terminal.socket.stream.id) closes.push(frame.payload); };
  await terminal.socket.until(() => terminal.bytes >= OUTPUT_HIGH_BYTES);
  const blockedAt = performance.now();
  expect((await link.open("/api/health").response).status).toBe(200);
  const close = await bounded(terminal.socket.closed, OUTPUT_STALL_MS + 3000);
  const elapsed = performance.now() - blockedAt;
  expect(close.code).toBe(4008);
  expect(elapsed).toBeLessThan(OUTPUT_STALL_MS + 2000);
  expect(terminal.bytes).toBeLessThanOrEqual(OUTPUT_HARD_BYTES);
  expect(closes).toEqual([expect.objectContaining({ code: 4008, abort: true })]);
  expect((await link.open("/api/health").response).status).toBe(200);
  expect(link.channel.isOpen()).toBe(true);
  console.log(`STALL bytes=${terminal.bytes} close_count=${closes.length} code=${close.code} abort=${closes[0]?.abort} elapsed_ms=${Math.round(elapsed)} HTTP=200 channel_open=${link.channel.isOpen()}`);
}, 20_000);

it("revokes an attached websocket with 1008 before ending the encrypted session", async () => {
  const f = fixture();
  const { link, device } = await connection(f);
  const terminal = await attach(link, await pane(f));
  f.app.context.services.devices.revoke(device.id);
  expect([(await bounded(terminal.socket.closed)).code, await bounded(link.serverError)]).toEqual([1008, "auth_revoked"]);
  await bounded(link.closed);
  expect(link.frames.filter((frame) => frame.type === FrameType.WS_CLOSE)).toHaveLength(1);
});

it("downgrades an attached driver by closing stale authority and readmitting as watch", async () => {
  const f = fixture();
  const { link, device } = await connection(f);
  const paneId = await pane(f);
  const terminal = await attach(link, paneId);
  f.app.context.services.devices.update(device.id, { role: "watch" });
  expect([(await bounded(terminal.socket.closed)).code, await bounded(link.serverError)]).toEqual([1008, "auth_changed"]);
  await bounded(link.closed);
  const next = await relayConnection(f, { websocket: f.app.context.services.core.socketHandlers });
  expect((await next.auth(device)).role).toBe("watch");
  const watched = await attach(next, paneId);
  await expectWatchRefused(watched.socket, paneId);
  f.app.context.services.devices.revoke(device.id);
  expect([(await bounded(watched.socket.closed)).code, await bounded(next.serverError)]).toEqual([1008, "auth_revoked"]);
});

it("refuses a watch device's input and elevation as on direct sockets", async () => {
  const f = fixture();
  const { link } = await connection(f, "watch");
  const terminal = await attach(link, await pane(f));
  await expectWatchRefused(terminal.socket, terminal.last?.pane_id ?? "");
});

it.each(["close", "observe"] as const)("drops/refuses a key not yet typed on %s, as a native socket does", async (action) => {
  const f = fixture();
  const { link } = await connection(f);
  const paneId = await pane(f);
  const terminal = await attach(link, paneId);
  const key = holdKeyWrite();
  const echoed = printed(terminal.socket, paneId, "ELAY_MAR");
  terminal.socket.send({ type: "input", pane_id: paneId, text: "printf 'R%sK\\n' ELAY_MAR" });
  terminal.socket.send({ type: "keys", pane_id: paneId, keys: ["Enter"] });
  await key.entered;
  await echoed;
  if (action === "close") {
    terminal.socket.stream.close(1000);
    expect((await bounded(terminal.socket.closed)).code).toBe(1000);
  } else {
    terminal.socket.send({ type: "role", mode: "observe" });
  }
  await link.flush();
  await key.release();
  key.restore();
  if (action === "close") {
    const probe = await attach(link, paneId);
    expect(await textAfterMarker(probe.socket, paneId)).not.toContain("RELAY_MARK");
  } else {
    expect(await terminal.socket.until((message) => message.type === "role-ack")).toMatchObject({ mode: "observe" });
    expect(await textAfterMarker(terminal.socket, paneId)).not.toContain("RELAY_MARK");
    expect(await terminal.socket.until((message) => message.type === "error")).toMatchObject({ code: "input_failed", pane_id: paneId });
  }
});

it("routes machine_id through MachineRelay and resets upstream loss", async () => {
  const f = fixture();
  const manager = f.app.context.services.core.machines;
  if (!manager) throw new Error("Missing machines");
  const received = deferred<ClientMessage>(), remoteSocket = deferred<ServerWebSocket<undefined>>();
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) { return server.upgrade(request) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      open(socket) { remoteSocket.resolve(socket); socket.send(JSON.stringify({ type: "pty-data", pane_id: "remote-pane", data: "REMOTE" })); },
      message(socket, raw) { received.resolve(JSON.parse(String(raw))); socket.send(JSON.stringify({ type: "pong", id: 91 })); },
    },
  });
  const endpoint = spyOn(manager, "endpoint").mockImplementation(() => ({ url: `http://127.0.0.1:${remote.port}`, token: "test" }));
  const tracked = spyOn(manager, "trackTerminal").mockImplementation(() => () => {});
  try {
    const { link } = await connection(f);
    const socket = link.openSocket("/ws?machine_id=remote");
    await socket.opened;
    expect(await socket.until((message) => message.type === "pty-data")).toMatchObject({ data: "REMOTE" });
    socket.send({ type: "attach", pane_id: "remote-pane", cols: 80, rows: 24, flow_control: "ack", receipt_resume_id: "12345678-1234-4234-8234-123456789abc" });
    const forwarded = await bounded(received.promise);
    expect(forwarded).toEqual({ type: "attach", pane_id: "remote-pane", cols: 80, rows: 24, flow_control: "ack", receipt_resume_id: expect.stringMatching(RECEIPT_RESUME_ID) });
    expect(forwarded).not.toHaveProperty("receipt_resume_id", "12345678-1234-4234-8234-123456789abc");
    await socket.until((message) => message.type === "pong");
    const reset = deferred<string>();
    link.onFrame = (frame) => { if (frame.type === FrameType.RESET) reset.resolve(frame.payload.code); };
    (await bounded(remoteSocket.promise)).close(1001, "gone");
    expect([await bounded(reset.promise), (await bounded(socket.closed)).code, (await link.open("/api/health").response).status]).toEqual(["upstream_lost", 1006, 200]);
  } finally { endpoint.mockRestore(); tracked.mockRestore(); remote.stop(true); }
});

it("keeps a socket open past the deadline its /api/ route set before the upgrade, as Bun keeps a native one", async () => {
  const f = fixture();
  const clock = new TestClock();
  const { link } = await connection(f, "drive", {
    clock,
    dispatch: (request, context) => {
      context.timeout(request, 60);
      return handleRequest(new Request(new URL("/ws", request.url), { headers: request.headers }), context);
    },
  });
  const resets: string[] = [];
  link.onFrame = (frame) => { if (frame.type === FrameType.RESET) resets.push(frame.payload.code); };
  const socket = link.openSocket("/api/browser/live?tab=T1");
  await socket.opened;
  clock.advance(61_000);
  socket.send({ type: "ping", id: 7 });
  expect(await socket.until((message) => message.type === "pong")).toMatchObject({ id: 7 });
  expect(resets).toEqual([]);
});

it("drops queued frames on repeated carrier loss without resending them", async () => {
  const f = fixture();
  const device = await relayDevice(f);
  for (let attempt = 0; attempt < 3; attempt++) {
    const link = await relayConnection(f, { websocket: f.app.context.services.core.socketHandlers });
    await link.auth(device);
    const socket = link.openSocket();
    await socket.opened;
    socket.send({ type: "ping", id: 700 + attempt });
    expect(socket.stream.queuedBytes).toBeGreaterThan(0);
    link.stop();
    expect([(await bounded(socket.closed)).code, socket.stream.getBufferedAmount(), socket.messages.some((m) => m.type === "pong")]).toEqual([1006, 0, false]);
  }
  const fresh = await relayConnection(f, { websocket: f.app.context.services.core.socketHandlers });
  await fresh.auth(device);
  const socket = fresh.openSocket();
  await socket.opened;
  socket.send({ type: "ping", id: 999 });
  await socket.until((message) => message.type === "pong");
  expect(socket.messages.filter((message) => message.type === "pong")).toEqual([{ type: "pong", id: 999 }]);
});

it.each([false, true])("%s during attach invalidates the last client claim", async (revoke) => {
  const entered = deferred<void>(), release = deferred<boolean>();
  const f = fixture({ terminalAttach: () => { entered.resolve(); return release.promise; } });
  const { link, device } = await connection(f);
  const socket = link.openSocket();
  await socket.opened;
  const core = f.app.context.services.core;
  const handled = deferred<CoreSocket>();
  const message = core.socketHandlers.message;
  const tracked = spyOn(core.socketHandlers, "message").mockImplementation(async (client, raw) => { await message(client, raw); handled.resolve(client); });
  try {
    const paneId = await pane(f);
    socket.send({ type: "attach", pane_id: paneId, cols: 80, rows: 24, flow_control: "ack" });
    await bounded(entered.promise);
    if (revoke) f.app.context.services.devices.revoke(device.id);
    else link.stop();
    expect((await bounded(socket.closed)).code).toBe(revoke ? 1008 : 1006);
    release.resolve(true);
    const client = await bounded(handled.promise);
    expect([client.data.attached.size, client.data.output.size, client.readyState]).toEqual([0, 0, WebSocket.CLOSED]);
    const replacement = await attach((await connection(f)).link, paneId);
    expect(replacement.bytes).toBeGreaterThan(0);
    expect(replacement.socket.messages.some((frame) => frame.type === "error")).toBe(false);
  } finally { release.resolve(true); tracked.mockRestore(); }
});

it("counts only serialized stream bytes, drains on receipts, and closes overflow once", async () => {
  const drained = deferred<void>();
  let drains = 0, closes = 0;
  const { link, stream, socket: openSocket } = await openVirtualWs({ onClose: () => { closes++; }, onDrain: () => { drains++; drained.resolve(); } });
  const accepted = deferred<void>(), received: string[] = [];
  stream.onAccept = () => accepted.resolve();
  stream.onMessage = (raw) => { received.push(String(raw)); };
  await bounded(accepted.promise);
  const socket = await openSocket();
  const text = "한".repeat(30_000);
  expect([socket.send(text), socket.getBufferedAmount()]).toEqual([-1, Buffer.byteLength(text)]);
  await bounded(drained.promise);
  await link.flush();
  expect([drains, received]).toEqual([1, [text]]);
  expect(socket.send("x".repeat(LIMITS_V1.max_ws_message_bytes + 1))).toBe(0);
  socket.close(4008);
  expect(closes).toBe(1);
  await link.session.mux.flush();
  expect(link.frames.filter((frame) => frame.type === FrameType.WS_CLOSE)).toHaveLength(1);
});

it("delivers a frame over 1 MiB, and the frames behind it, to a phone that offered large messages (#2773)", async () => {
  const closes: number[] = [];
  const { stream, socket: openSocket } = await openVirtualWs({ large: true, onClose: (_s, code) => closes.push(code) });
  const received: string[] = [], both = deferred<void>();
  stream.onMessage = (raw) => { received.push(String(raw)); if (received.length === 2) both.resolve(); };
  const socket = await openSocket();
  const snapshot = JSON.stringify({ type: "snapshot", panes: "x".repeat(OUTPUT_HARD_BYTES) });
  expect(socket.send(snapshot)).not.toBe(0);
  expect(socket.send("after")).not.toBe(0);
  await bounded(both.promise);
  expect([received, closes]).toEqual([[snapshot, "after"], []]);
});

it("keeps RECEIVED transport accounting distinct from CREDIT while a WS sink is held", async () => {
  const { link, stream, socket: openSocket } = await openVirtualWs();
  const entered = deferred<void>(), release = deferred<void>();
  stream.onMessage = () => { entered.resolve(); return release.promise; };
  const socket = await openSocket();
  try {
    expect(socket.send("x".repeat(OUTPUT_LOW_BYTES))).toBe(-1);
    await bounded(entered.promise);
    await link.flush();
    expect([socket.getBufferedAmount(), stream.received, stream.consumed]).toEqual([0, BigInt(OUTPUT_LOW_BYTES), 0n]);
    expect(link.session.mux.stats.acknowledged).toBe(link.session.mux.stats.submitted);
  } finally { release.resolve(); }
});

it("drains accepted messages before a normal close without replay or duplicate close", async () => {
  let detached = 0;
  const { link, stream, socket: openSocket } = await openVirtualWs({ onClose: () => { detached++; } });
  const messages: string[] = [], closed = deferred<number>();
  stream.onMessage = (raw) => { messages.push(String(raw)); };
  stream.onClose = (event) => closed.resolve(event.code);
  const socket = await openSocket();
  expect([socket.send("first"), socket.send("last")]).toEqual([-1, -1]);
  socket.close(1000, "done");
  expect([socket.readyState, detached, socket.send("too late")]).toEqual([WebSocket.CLOSING, 1, 0]);
  expect(await bounded(closed.promise)).toBe(1000);
  expect([messages, socket.readyState, detached]).toEqual([["first", "last"], WebSocket.CLOSED, 1]);
  expect(link.frames.filter((frame) => frame.type === FrameType.WS_CLOSE)).toHaveLength(1);
});

it("ends the connection at the peer's close even while this side's close waits behind output", async () => {
  const detached: number[] = [];
  const { link, stream, socket: openSocket } = await openVirtualWs({ onClose: (_s, code) => detached.push(code) });
  const release = deferred<void>();
  stream.onMessage = () => release.promise;
  const socket = await openSocket();
  try {
    socket.send("x".repeat(700 * 1024)); await link.flush();
    socket.send("x".repeat(600 * 1024)); await link.flush();
    expect(socket.getBufferedAmount()).toBeGreaterThan(0);
    stream.close(1000);
    await link.flush();
    expect([detached, socket.readyState]).toEqual([[1000], WebSocket.CLOSING]);
  } finally { release.resolve(); }
});

it("delivers revocation's 1008 even when graceful draining exhausts its budget", async () => {
  const clock = new TestClock();
  const { f, link, device, stream, socket: openSocket } = await openVirtualWs({ clock });
  const release = deferred<void>(), close = deferred<number>();
  stream.onMessage = () => release.promise;
  stream.onClose = (event) => close.resolve(event.code);
  const socket = await openSocket();
  try {
    socket.send("x".repeat(700 * 1024)); await link.flush();
    expect(socket.getBufferedAmount()).toBe(0);
    socket.send("x".repeat(600 * 1024)); await link.flush();
    expect(socket.getBufferedAmount()).toBeGreaterThan(0);
    f.app.context.services.devices.revoke(device.id);
    await link.flush();
    expect(socket.readyState).toBe(WebSocket.CLOSING);
    clock.advance(5000);
    expect([await bounded(close.promise), await bounded(link.serverError)]).toEqual([1008, "auth_revoked"]);
    expect(link.frames.filter((frame) => frame.type === FrameType.WS_CLOSE)).toHaveLength(1);
  } finally { release.resolve(); }
});

it("hands admitted messages over before a peer's graceful close, without waiting for their handling", async () => {
  const entered = deferred<void>(), release = deferred<void>();
  const messages: string[] = [], detached: number[] = [];
  const { link, stream } = await openVirtualWs({
    onMessage: async (socket, raw) => {
      messages.push(String(raw));
      if (String(raw) === "ping" && socket.send("pong") === 0) socket.close(4008, "output delivery failed");
      if (messages.length === 1) { entered.resolve(); await release.promise; }
    },
    onClose: (_s, code) => detached.push(code),
  });
  const opened = deferred<void>(), closed = deferred<number>();
  stream.onAccept = () => opened.resolve();
  stream.onMessage = () => {};
  stream.onClose = (event) => closed.resolve(event.code);
  await bounded(opened.promise);
  const held: (string | ArrayBuffer)[] = [], burst = deferred<void>();
  const receive = link.session.receive.bind(link.session);
  const holding = spyOn(link.session, "receive").mockImplementation((data) => {
    held.push(data);
    if (typeof data !== "string" && decodeFrame(new Uint8Array(data)).type === FrameType.WS_CLOSE) burst.resolve();
  });
  restores.push(() => holding.mockRestore());
  try {
    for (const msg of ["first", "ping", "last"]) stream.send(msg);
    stream.close(1000);
    await bounded(burst.promise);
    holding.mockRestore();
    for (const data of held) receive(data);
    await bounded(entered.promise);
    await link.flush();
    expect([messages, detached, await bounded(closed.promise)]).toEqual([["first", "ping", "last"], [1000], 1000]);
    release.resolve();
    await link.flush();
    expect([messages, detached]).toEqual([["first", "ping", "last"], [1000]]);
  } finally { release.resolve(); }
});
