import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { herdrRpc, paneSendText, paneSendKeys } from "./herdr/client.ts";
import { OUTPUT_HARD_BYTES, OUTPUT_HIGH_BYTES, OUTPUT_STALL_MS } from "./output-window.ts";
import { withEnv, withTestServer } from "./server-test-helpers.ts";
import { OUTPUT_STALLED_CLOSE_CODE } from "../shared/terminal-flow.ts";
import type { ClientMessage, ServerMessage } from "../shared/protocol.ts";

const root = mkdtempSync(join(tmpdir(), "herdr-output-contract-"));
const server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: root });
const workspaces: string[] = [];
const sockets: WebSocket[] = [];
afterAll(async () => {
  for (const socket of sockets) socket.close();
  server.stop();
  for (const workspace of workspaces) await herdrRpc("workspace.close", { workspace_id: workspace });
  rmSync(root, { recursive: true, force: true });
});

async function until(check: () => boolean, label: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(10);
  }
}

async function pane(): Promise<string> {
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>(
    "workspace.create", { label: "ovis-test-output", cwd: root, focus: false },
  );
  workspaces.push(created.workspace.workspace_id);
  return created.root_pane.pane_id;
}

async function openWs(paneId: string, port = server.port, find = "") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(ws);
  const state = {
    bytes: 0, frames: 0, ack: true, code: 0, exits: 0, ready: 0, notReady: 0,
    latest: undefined as Extract<ServerMessage, { type: "pty-data" }> | undefined,
    errors: [] as string[], errorPanes: [] as (string | undefined)[], tail: "",
    first: undefined as string | undefined, find, found: false,
  };
  const send = (message: ClientMessage) => ws.send(JSON.stringify(message));
  const acknowledge = (frame = state.latest) => {
    if (frame?.flow && ws.readyState === WebSocket.OPEN) send({ type: "pty-ack", pane_id: paneId, ...frame.flow });
  };
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as ServerMessage;
    if (frame.type === "error") { state.errors.push(frame.code); state.errorPanes.push(frame.pane_id); }
    if (frame.type === "pty-exit" && frame.pane_id === paneId) state.exits++;
    if (frame.type === "input-ready" && frame.pane_id === paneId) frame.ready === false ? state.notReady++ : state.ready++;
    if (frame.type !== "pty-data" || frame.pane_id !== paneId) return;
    state.bytes += Buffer.byteLength(frame.data);
    state.frames++;
    state.latest = frame;
    state.first ??= frame.data;
    if (state.find && (state.tail.slice(-state.find.length) + frame.data).includes(state.find)) state.found = true;
    state.tail = (state.tail + frame.data).slice(-8192);
    if (state.ack) acknowledge(frame);
  });
  ws.addEventListener("close", (event) => { state.code = event.code; });
  await until(() => ws.readyState === WebSocket.OPEN, "socket open");
  return { ws, state, send, acknowledge };
}

async function connect(paneId: string, ack = true, observer = false, port = server.port, find = "") {
  const client = await openWs(paneId, port, find);
  client.state.ack = ack;
  if (observer) client.send({ type: "role", mode: "observe" });
  client.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
  await until(() => client.state.frames > 0, "initial terminal paint");
  return client;
}

const brokenPathEnv = () => {
  const previous = process.env["PATH"], previousHerdr = process.env["OVIS_HERDR_BIN"];
  return {
    OVIS_HERDR_BIN: Bun.which(previousHerdr || "herdr", { PATH: previous ?? "" }) ?? previousHerdr ?? "herdr",
    OVIS_PTY_SIDECAR_BIN: "/nonexistent/ovis-pty-sidecar",
    HOME: mkdtempSync(join(root, "home-")),
    PATH: "/nonexistent",
  };
};

const realHerdr = () => process.env["OVIS_HERDR_BIN"] || Bun.which("herdr") || "herdr";
const FLOOD = `python3 -u -c 'import sys,time; [(sys.stdout.write("\\033[H"+(str(i%10)*79+"\\n")*23),sys.stdout.flush(),time.sleep(.01)) for i in range(1500)]'`;

async function flood(paneId: string, command = FLOOD): Promise<void> {
  await Bun.sleep(150); // herdr's attach consumes very early keystrokes
  await paneSendText(paneId, command);
  await paneSendKeys(paneId, ["Enter"]);
}

describe("real terminal output flow control", () => {
  it("waits for the old attach to retire when a pane is reopened immediately", async () => {
    const paneId = await pane(), client = await connect(paneId);
    try {
      const old = client.state.latest!.flow!;
      client.send({ type: "detach", pane_id: paneId });
      client.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      await until(() => !!client.state.latest?.flow && client.state.latest.flow.stream_id !== old.stream_id, "fresh attach after retirement");
      client.send({ type: "pty-ack", pane_id: paneId, stream_id: old.stream_id, offset: Number.MAX_SAFE_INTEGER });
      await Bun.sleep(100);
      expect([client.state.errors, client.state.exits, client.state.code]).toEqual([[], 0, 0]);
    } finally { client.ws.close(); }
  }, 20_000);

  it("bounds a stalled observer, releases the operator, and leaves the pane alive", async () => {
    const paneId = await pane(), operator = await connect(paneId), observer = await connect(paneId, false, true);
    try {
      await flood(paneId);
      await until(() => observer.state.bytes >= OUTPUT_HIGH_BYTES, "observer high watermark", 15_000);
      const started = Date.now();
      await until(() => observer.state.code !== 0, "stalled observer closed", OUTPUT_STALL_MS + 3000);
      expect(observer.state.code).toBe(OUTPUT_STALLED_CLOSE_CODE);
      expect(observer.state.bytes).toBeLessThanOrEqual(OUTPUT_HARD_BYTES);
      expect(Date.now() - started).toBeLessThan(OUTPUT_STALL_MS + 2000);
      const received = operator.state.bytes;
      await until(() => operator.state.bytes > received + 4096, "operator output resumes");
      operator.send({ type: "input", pane_id: paneId, text: "\x03" });
      await Bun.sleep(200);
      operator.send({ type: "input", pane_id: paneId, text: "printf 'FLOW_%s\\n' ALIVE\r" });
      await until(() => operator.state.tail.includes("FLOW_ALIVE"), "pane survives observer eviction");
      expect([operator.state.code, operator.state.errors]).toEqual([0, []]);
    } finally { operator.ws.close(); observer.ws.close(); }
  }, 35_000);

  it("gives a late joiner time to acknowledge its replay without pausing the operator", async () => {
    const paneId = await pane(), operator = await connect(paneId);
    let joiner: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      await flood(paneId);
      await until(() => operator.state.bytes >= 160 * 1024, "operator fills the replay tail", 15_000);
      joiner = await connect(paneId, false);
      const joined = Date.now();
      expect(joiner.state.bytes).toBeGreaterThan(64 * 1024);
      await Bun.sleep(1000); // fixed wait: the joiner must stay silent past the time its window blocks
      const before = operator.state.bytes;
      await Bun.sleep(OUTPUT_STALL_MS); // fixed wait: proving nothing stalls or closes for a full stall deadline
      expect(operator.state.bytes - before).toBeGreaterThan(64 * 1024);
      expect(Date.now() - joined).toBeGreaterThan(OUTPUT_STALL_MS);
      expect(joiner.state.code).toBe(0);
      joiner.state.ack = true;
      joiner.acknowledge();
      const caught = joiner.state.bytes;
      await until(() => joiner!.state.bytes > caught + 4096, "joiner keeps receiving");
      expect([joiner.state.code, operator.state.code]).toEqual([0, 0]);
      operator.send({ type: "input", pane_id: paneId, text: "\x03" });
    } finally { operator.ws.close(); joiner?.ws.close(); }
  }, 30_000);

  it("repaints what was drawn once for a client joining after the replay tail lost it", async () => {
    const MARK = "STATIC_FRAME_TITLE";
    const program = `python3 -u -c 'import sys,time,itertools
sys.stdout.write("\\033[?1049h\\033[2J\\033[1;1H${MARK}\\033[2;1H"+"="*60); sys.stdout.flush()
for i in itertools.count(): sys.stdout.write("".join("\\033[%d;1H%s" % (r, str((i+r)%10)*79) for r in range(5,25))); sys.stdout.flush(); time.sleep(.01)'`;
    const paneId = await pane(), operator = await connect(paneId, true, false, server.port, MARK);
    let joiner: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      await flood(paneId, program);
      await until(() => operator.state.found, "the frame is drawn", 15_000);
      const drawn = operator.state.bytes;
      await until(() => operator.state.bytes - drawn > 192 * 1024, "the tail fills with updates", 20_000);
      joiner = await connect(paneId, true, false, server.port, MARK);
      expect(joiner.state.first?.includes(MARK)).toBe(false);
      await until(() => joiner!.state.found, "the frame reaches the joiner", 10_000);
      expect([joiner.state.errors, joiner.state.code, operator.state.code]).toEqual([[], 0, 0]);
    } finally { operator.send({ type: "input", pane_id: paneId, text: "\x03" }); operator.ws.close(); joiner?.ws.close(); }
  }, 45_000);

  it("resumes on valid ACKs and rejects future credit without accepting stale subscriptions", async () => {
    const paneId = await pane(), client = await connect(paneId, false);
    try {
      client.send({ type: "pty-ack", pane_id: paneId, stream_id: client.state.latest!.flow!.stream_id, offset: Number.MAX_SAFE_INTEGER });
      await until(() => client.state.errors.includes("invalid_ack"), "future ACK refused");
      await flood(paneId);
      await until(() => client.state.bytes >= OUTPUT_HIGH_BYTES, "pause at high watermark", 15_000);
      await Bun.sleep(200);
      const paused = client.state.bytes;
      client.send({ type: "pty-ack", pane_id: paneId, stream_id: "previous-subscription", offset: paused });
      await Bun.sleep(200);
      expect(client.state.bytes).toBe(paused);
      client.state.ack = true;
      client.acknowledge();
      await until(() => client.state.bytes > paused + 4096, "valid credit resumes output");
      expect(client.state.code).toBe(0);
      client.send({ type: "input", pane_id: paneId, text: "\x03" });
    } finally { client.ws.close(); }
  }, 30_000);
});

type AttachStep = { kind: "eof" | "read-race" | "real"; gate?: string; exitGate?: string; text?: string };

function scriptedAttachHerdr(steps: AttachStep[]) {
  const dir = mkdtempSync(join(root, "reattach-herdr-")), path = join(dir, "herdr.mjs");
  copyFileSync(join(import.meta.dir, "../scripts/fixtures/attach-sequence.mjs"), path);
  chmodSync(path, 0o700);
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ herdr: realHerdr(), steps }));
  return {
    path, dir,
    attempts: () => existsSync(join(dir, "count")) ? Number(readFileSync(join(dir, "count"), "utf8").trim() || 0) : 0,
    release: (gate: string) => writeFileSync(join(dir, gate), "go"),
  };
}

describe("same-terminal attach recovery", () => {
  it("reattaches after a transient EOF, becomes ready again and accepts input without ending", async () => {
    const paneId = await pane();
    const herdr = scriptedAttachHerdr([{ kind: "eof", text: "transient attach EOF\r\n", exitGate: "exit-1" }, { kind: "real" }]);
    await withTestServer({ stateDir: mkdtempSync(join(root, "same-terminal-ready-")), attachRelookupForMs: 500 }, async (h) => {
      await withEnv({ OVIS_HERDR_BIN: herdr.path, HERDR_ATTACH_TEST_DIR: herdr.dir }, async () => {
        const client = await connect(paneId, true, false, h.server.port);
        try {
          expect(client.state.ready).toBe(1);
          herdr.release("exit-1");
          await until(() => client.state.ready >= 2, "the same terminal becomes input-ready again", 5_000);
          expect([client.state.notReady, client.state.exits, herdr.attempts()]).toEqual([1, 0, 2]);
          await Bun.sleep(650); // fixed wait: proves no third attach appears after the recovery settles
          expect([herdr.attempts(), client.state.ready]).toEqual([2, 2]);
          client.send({ type: "input", pane_id: paneId, text: "printf 'same_id_input_%s\\n' 42\r" });
          await until(() => client.state.tail.includes("same_id_input_42"), "input reaches the recovered attach", 5_000);
          expect([client.state.errors, client.state.exits]).toEqual([[], 0]);
        } finally { client.ws.close(); }
      });
    });
  }, 20_000);

  it("bounds repeated ready-then-EOF replacements under one recovery deadline", async () => {
    const paneId = await pane();
    const herdr = scriptedAttachHerdr([{ kind: "eof", text: "flapping attach\r\n", exitGate: "exit-{attempt}" }]);
    await withTestServer({ stateDir: mkdtempSync(join(root, "same-terminal-flap-")), attachHoldMs: 20, attachRelookupForMs: 500 }, async (h) => {
      await withEnv({ OVIS_HERDR_BIN: herdr.path, HERDR_ATTACH_TEST_DIR: herdr.dir }, async () => {
        const client = await connect(paneId, true, false, h.server.port);
        try {
          let released = 0;
          const ended = () => client.state.exits === 1;
          while (!ended() && released < 20) {
            await until(() => ended() || client.state.ready > released, "the next replacement is ready", 4_000);
            if (ended()) break;
            herdr.release(`exit-${++released}`);
          }
          await until(() => client.state.exits === 1, "one bounded terminal exit", 4_000);
          const attempts = herdr.attempts();
          expect(attempts).toBeGreaterThan(1);
          expect(attempts).toBeLessThan(10);
          await Bun.sleep(700); // fixed wait: proves neither another attach nor another exit appears
          expect([herdr.attempts(), client.state.exits, client.state.notReady > 0]).toEqual([attempts, 1, true]);
        } finally { client.ws.close(); }
      });
    });
  }, 15_000);

  it("bounds read-race retries by the EOF recovery deadline", async () => {
    const paneId = await pane();
    const herdr = scriptedAttachHerdr([{ kind: "eof", text: "initial attach\r\n", exitGate: "initial-eof" }, { kind: "read-race" }]);
    await withTestServer({ stateDir: mkdtempSync(join(root, "same-terminal-read-race-")), attachHoldMs: 20, attachRetryForMs: 5_000, attachRelookupForMs: 500 }, async (h) => {
      await withEnv({ OVIS_HERDR_BIN: herdr.path, HERDR_ATTACH_TEST_DIR: herdr.dir }, async () => {
        const client = await connect(paneId, true, false, h.server.port);
        try {
          expect(client.state.ready).toBe(1);
          herdr.release("initial-eof");
          await until(() => client.state.exits === 1, "read-race recovery reaches its terminal exit", 4_000);
          const attempts = herdr.attempts();
          expect(attempts).toBeGreaterThan(1);
          expect(attempts).toBeLessThan(10);
          expect([client.state.ready, client.state.notReady]).toEqual([1, 1]);
          await Bun.sleep(700); // fixed wait: proves no retry runs after the shared recovery deadline
          expect([herdr.attempts(), client.state.exits]).toEqual([attempts, 1]);
        } finally { client.ws.close(); }
      });
    });
  }, 15_000);
});

describe("a terminal attach that cannot spawn (#154)", () => {
  it("reports the failure and leaves the pane attachable, never a record without a pty", async () => {
    const paneId = await pane(), raw = await openWs(paneId);
    await withEnv(brokenPathEnv(), async () => {
      raw.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      await until(() => raw.state.errors.includes("command_failed"), "the failed spawn is reported");
    });
    const second = await connect(paneId);
    second.ws.close();
    await until(() => second.state.code !== 0, "second client closed");
    const third = await connect(paneId);
    try { expect([third.state.errors, third.state.exits]).toEqual([[], 0]); } finally { third.ws.close(); raw.ws.close(); }
  }, 30_000);
});

describe("a herdr the server cannot start (#925)", () => {
  it("tells the attaching client and logs it, instead of a terminal that waits in silence", async () => {
    const paneId = await pane(), raw = await openWs(paneId), missing = join(root, "missing-herdr");
    const logged: string[] = [], log = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    try {
      await withEnv({ OVIS_HERDR_BIN: missing }, async () => {
        raw.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
        await until(() => raw.state.errors.includes("attach_failed"), "the missing herdr is reported", 3_000);
      });
    } finally { console.error = log; }
    expect([raw.state.errors, raw.state.errorPanes]).toEqual([["attach_failed"], [paneId]]);
    expect(logged.filter((line) => line.includes(paneId) && line.includes(missing))).toHaveLength(1);
    const client = await connect(paneId);
    try { expect(client.state.errors).toEqual([]); } finally { client.ws.close(); raw.ws.close(); }
  }, 30_000);
});

describe("an attach herdr refuses over a read in progress", () => {
  function refusingHerdr(refusals: number) {
    const dir = mkdtempSync(join(root, "refusing-herdr-")), count = join(dir, "count"), path = join(dir, "herdr");
    writeFileSync(path, [
      "#!/bin/sh", `n=$(cat '${count}' 2>/dev/null || echo 0)`, `echo $((n + 1)) > '${count}'`,
      `if [ "$n" -lt ${refusals} ]; then printf 'herdr: server shut down: terminal attach failed: terminal term_0 has a read in progress; retry\\r\\n'; exit 1; fi`,
      `exec '${realHerdr()}' "$@"`, "",
    ].join("\n"));
    chmodSync(path, 0o755);
    return { path, attempts: () => existsSync(count) ? Number(readFileSync(count, "utf8").trim() || 0) : 0 };
  }

  it("attaches again for the same client instead of ending its terminal", async () => {
    const paneId = await pane(), herdr = refusingHerdr(2);
    await withEnv({ OVIS_HERDR_BIN: herdr.path }, async () => {
      const client = await connect(paneId);
      try {
        await until(() => herdr.attempts() === 3 && client.state.tail.includes("\x1b[?1049h"), "the third attach paints");
        await Bun.sleep(300); // herdr's attach consumes very early keystrokes
        client.send({ type: "input", pane_id: paneId, text: "echo attach-$((6*7))\r" });
        await until(() => client.state.tail.includes("attach-42"), "the retried attach streams the pane");
        expect([herdr.attempts(), client.state.exits, client.state.errors, client.state.tail.includes("read in progress")]).toEqual([3, 0, [], false]);
      } finally { client.ws.close(); }
    });
  }, 30_000);

  it("ends the terminal, not the server, when a retried attach cannot spawn", async () => {
    const paneId = await pane(), herdr = refusingHerdr(1);
    await withEnv({ OVIS_HERDR_BIN: herdr.path }, async () => {
      const raw = await openWs(paneId);
      raw.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
      await until(() => herdr.attempts() === 1, "the refused attach started");
      await withEnv(brokenPathEnv(), () => until(() => raw.state.exits === 1, "pty-exit for the retry that failed to spawn"));
      expect([raw.state.errors, herdr.attempts()]).toEqual([["command_failed"], 1]);
      raw.ws.close();
      const client = await connect(paneId);
      try { expect([client.state.errors, herdr.attempts()]).toEqual([[], 2]); } finally { client.ws.close(); }
    });
  }, 30_000);

  it("still ends the terminal when herdr keeps refusing past the longest such read", async () => {
    const paneId = await pane(), herdr = refusingHerdr(1000);
    await withTestServer({ stateDir: mkdtempSync(join(root, "impatient-")), attachRetryForMs: 800 }, async (h) => {
      await withEnv({ OVIS_HERDR_BIN: herdr.path }, async () => {
        const raw = await openWs(paneId, h.server.port);
        raw.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
        await until(() => raw.state.exits === 1, "pty-exit once the retries run out");
        expect(herdr.attempts()).toBeGreaterThan(2);
        expect(raw.state.tail).toContain("read in progress");
        raw.ws.close();
      });
    });
  }, 30_000);
});

describe("herdr's attach-time terminal queries", () => {
  it("answers them in the bridge and keeps them out of every client's terminal", async () => {
    const dir = mkdtempSync(join(root, "probing-herdr-")), replies = join(dir, "replies"), path = join(dir, "herdr");
    writeFileSync(path, [
      "#!/bin/sh", "saved=$(stty -g)", "stty raw -echo", "printf '\\033[?1016$p\\033[c'",
      `timeout --foreground 5 head -c 18 > '${replies}'`, 'stty "$saved"', `exec '${realHerdr()}' "$@"`, "",
    ].join("\n"));
    chmodSync(path, 0o755);
    await withEnv({ OVIS_HERDR_BIN: path }, async () => {
      const paneId = await pane(), first = await connect(paneId);
      try {
        await until(() => first.state.tail.includes("\x1b[?1049h"), "the attach behind the queries paints");
        await until(() => existsSync(replies) && readFileSync(replies, "utf8").length === 18, "the bridge answered");
        expect(readFileSync(replies, "utf8")).toBe("\x1b[?1016;4$y\x1b[?1;2c");
        const second = await connect(paneId);
        try {
          for (const client of [first, second]) {
            expect([client.state.tail.includes("1016$p"), client.state.tail.includes("\x1b[c"), client.state.errors]).toEqual([false, false, []]);
          }
        } finally { second.ws.close(); }
      } finally { first.ws.close(); }
    });
  }, 30_000);
});
