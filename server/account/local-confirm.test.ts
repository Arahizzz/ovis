/**
 * Proof from the PC's own screen (device-row-states rows P11, P20, P22, R8, R10, N4, N6, N7, Q20, and T46/T47 for the
 * proof): one named act, confirmed on one of two screens of this PC, used up once. No test sleeps: the clock is
 * moved by hand and every wait is for the answer its line names.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bounded } from "../relay/test-helpers.ts";
import { tempTracker } from "../server-test-helpers.ts";
import {
  CONFIRM_MS, LOCAL_CONFIRM_FILE, LocalConfirms, desktopOwnerChannel, dropDesktopOwnerFd, openConfirmListener, openOnDesktop, peerUidInTable, peerUidOnLinux, takeDesktopOwnerFd, unknownServeArgument,
  type ScreenAction,
} from "./local-confirm.ts";

const ends: (() => void)[] = [];
const temps = tempTracker("ovis-confirm-");
afterEach(() => { for (const end of ends.splice(0)) end(); temps.cleanup(); });

const LOCK: ScreenAction = { kind: "lock" };
const LOCK_SHOWN = { title: "Lock this PC", lines: [] as string[] };
const linux = process.platform === "linux";

function clocked() {
  let now = 1_000_000;
  const confirms = new LocalConfirms({ now: () => now });
  return { confirms, advance: (ms: number) => { now += ms; } };
}

function desktop(confirms: LocalConfirms) {
  const told: unknown[] = [];
  let push!: (line: string) => void;
  const input = new ReadableStream<Uint8Array>({ start(c) { push = (line) => c.enqueue(new TextEncoder().encode(line)); } });
  const channel = desktopOwnerChannel(confirms, { input, write: (line) => { told.push(JSON.parse(line)); } });
  ends.push(() => channel.stop());
  return { told, send: (message: unknown) => push(`${typeof message === "string" ? message : JSON.stringify(message)}\n`) };
}

function desktopLock(action: ScreenAction = LOCK, shown: { title: string; lines: string[]; fingerprint?: string } = LOCK_SHOWN) {
  const c = clocked();
  const screen = desktop(c.confirms);
  const { id } = c.confirms.request(action, shown);
  return { ...c, screen, id };
}

function listener(confirms: LocalConfirms, peerUid: (port: number, peer: number) => number | null = () => process.getuid!()) {
  const dir = temps.make();
  const opened = openConfirmListener(confirms, { stateDir: dir, platform: "linux", peerUid });
  if (opened === null) throw new Error("The confirm listener did not open");
  ends.push(() => opened.stop());
  return { ...opened, dir, origin: `http://127.0.0.1:${opened.port}` };
}

function openLock(peerUid?: (port: number, peer: number) => number | null) {
  const c = clocked();
  const l = listener(c.confirms, peerUid);
  const { id } = c.confirms.request(LOCK, LOCK_SHOWN);
  return { ...c, ...l, id };
}

async function page(origin: string, id: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${origin}/confirm/${id}`, { headers });
  const html = await response.text();
  return { response, html, nonce: /name="nonce" value="([^"]+)"/.exec(html)?.[1] };
}

const answer = (origin: string, id: string, form: Record<string, string>, headers: Record<string, string> = { origin }) =>
  fetch(`${origin}/confirm/${id}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form) });

async function spawnWithPipeFd(childArgs: string[]): Promise<unknown> {
  const parent = `const { spawn } = require("node:child_process");
    const c = spawn(process.execPath, ${JSON.stringify(childArgs)}, { stdio: ["ignore", "pipe", "inherit", "pipe"] });
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.on("exit", () => { process.stdout.write(out); process.exit(0); });`;
  const run = Bun.spawn([process.execPath, "-e", parent], { stdout: "pipe", stderr: "inherit" });
  return JSON.parse(await bounded(new Response(run.stdout).text()));
}

test("T46: screen confirmations bind their exact action, snapshot input, show key fingerprints, and consume once", async () => {
  const lock = desktopLock();
  lock.screen.send({ approve: lock.id });
  expect(await bounded(lock.confirms.answer(lock.id))).toBe("approved");
  expect([lock.confirms.consume(lock.id, { kind: "unlock", lock: "l1" }), lock.confirms.consume(lock.id, LOCK), lock.confirms.consume(lock.id, LOCK)]).toEqual([false, true, false]);

  const action = { kind: "approve_key" as const, pending: "p1", fingerprint: "AAAA-BBBB" };
  const shown = { title: "Approve this device", lines: ["Phone"], fingerprint: "EEEE-FFFF" };
  const key = desktopLock(action, shown);
  expect(key.confirms.pending()[0]!.shown.fingerprint).toBe("AAAA-BBBB");
  action.fingerprint = "CCCC-DDDD";
  shown.lines.push("changed");
  expect(key.confirms.pending()[0]!.shown.lines).toEqual(["Phone"]);
  key.screen.send({ approve: key.id });
  expect(await bounded(key.confirms.answer(key.id))).toBe("approved");
  expect(key.confirms.consume(key.id, action)).toBe(false);
  expect(key.confirms.consume(key.id, { kind: "approve_key", pending: "p1", fingerprint: "AAAA-CCCC" })).toBe(false);
  expect(key.confirms.consume(key.id, { kind: "approve_key", pending: "p2", fingerprint: "AAAA-BBBB" })).toBe(false);
  expect(key.confirms.consume(key.id, { kind: "approve_key", pending: "p1", fingerprint: "AAAA-BBBB" })).toBe(true);

  const { confirms } = clocked();
  confirms.request({ kind: "approve_replacement", row: "r1", fingerprint: "1111-2222" }, { title: "Replace this key", lines: [] });
  expect(confirms.pending()[0]!.shown.fingerprint).toBe("1111-2222");
});

test("T46: expired, unanswered, or declined confirmations authorize nothing", async () => {
  const expired = desktopLock();
  expired.advance(CONFIRM_MS + 1);
  expect(expired.confirms.pending().map((o) => o.id)).not.toContain(expired.id);
  expired.screen.send({ approve: expired.id });
  const later = expired.confirms.request({ kind: "leave_account" }, { title: "Leave the account", lines: [] });
  expired.screen.send({ approve: later.id });
  expect(await bounded(expired.confirms.answer(later.id))).toBe("approved");
  expect(expired.confirms.consume(expired.id, LOCK)).toBe(false);

  const lateUse = desktopLock();
  lateUse.screen.send({ approve: lateUse.id });
  expect(await bounded(lateUse.confirms.answer(lateUse.id))).toBe("approved");
  lateUse.advance(CONFIRM_MS + 1);
  expect(lateUse.confirms.consume(lateUse.id, LOCK)).toBe(false);

  const declined = desktopLock();
  expect(declined.confirms.consume(declined.id, LOCK)).toBe(false);
  declined.screen.send({ decline: declined.id });
  expect(await bounded(declined.confirms.answer(declined.id))).toBe("declined");
  expect(declined.confirms.consume(declined.id, LOCK)).toBe(false);
});

test("R8: the desktop-owner channel is told every open act and answers only an open one by its id", async () => {
  const { confirms, screen, id } = desktopLock(LOCK, { title: "Lock this PC", lines: ["2 devices will be signed out"] });
  expect(screen.told.at(-1)).toEqual({ pending: [{ id, action: LOCK, shown: { title: "Lock this PC", lines: ["2 devices will be signed out"] } }] });
  for (const bad of ["not json", { approve: "no-such-id" }, { approve: [id] }]) screen.send(bad);
  const other = confirms.request({ kind: "leave_account" }, { title: "Leave the account", lines: [] });
  screen.send({ approve: other.id });
  expect(await bounded(confirms.answer(other.id))).toBe("approved");
  expect(confirms.pending().map((open) => open.id)).toEqual([id]);
});

test.if(linux)("R8: the local confirm listener approves an act from its own page, which names the act and the key's fingerprint", async () => {
  const { confirms } = clocked();
  const { origin } = listener(confirms);
  const action: ScreenAction = { kind: "approve_key", pending: "p1", fingerprint: "AAAA-BBBB" };
  const { id } = confirms.request(action, { title: "Approve this device", lines: ["Phone"] });
  const shown = await page(origin, id);
  expect(shown.response.status).toBe(200);
  expect(shown.html).toContain("Approve this device");
  expect(shown.html).toContain("AAAA-BBBB");
  expect((await answer(origin, id, { nonce: shown.nonce!, answer: "approve" })).status).toBe(200);
  expect(await bounded(confirms.answer(id))).toBe("approved");
  expect(confirms.consume(id, action)).toBe(true);
});

test.if(linux)("Q20: page nonces are single-use, confirm-bound, replaced on reload, and expire with their confirm", async () => {
  const { confirms, advance, origin, id } = openLock();
  const second = confirms.request({ kind: "leave_account" }, { title: "Leave the account", lines: [] });

  const firstPage = await page(origin, id);
  expect((await answer(origin, second.id, { nonce: firstPage.nonce!, answer: "approve" })).status).toBe(403);
  expect((await answer(origin, id, { nonce: firstPage.nonce!, answer: "maybe" })).status).toBe(403);
  expect((await answer(origin, id, { nonce: firstPage.nonce!, answer: "approve" })).status).toBe(403);

  const [earlier, later] = [await page(origin, id), await page(origin, id)];
  expect((await answer(origin, id, { nonce: earlier.nonce!, answer: "approve" })).status).toBe(403);
  expect((await answer(origin, id, { nonce: later.nonce!, answer: "decline" })).status).toBe(200);
  expect(await bounded(confirms.answer(id))).toBe("declined");
  expect((await answer(origin, id, { nonce: later.nonce!, answer: "approve" })).status).toBe(403);
  expect(confirms.consume(id, LOCK)).toBe(false);

  const expiring = await page(origin, second.id);
  advance(CONFIRM_MS + 1);
  expect((await answer(origin, second.id, { nonce: expiring.nonce!, answer: "approve" })).status).toBe(403);
  expect(confirms.consume(second.id, { kind: "leave_account" })).toBe(false);
});

test.if(linux)("Q20: the listener refuses proxy headers, bad Hosts, foreign Origins, and other users", async () => {
  const { confirms, origin, port, id } = openLock();
  for (const header of ["x-forwarded-for", "forwarded", "via", "x-real-ip", "tailscale-user-login", "cf-connecting-ip"]) {
    expect((await page(origin, id, { [header]: "100.64.0.9" })).response.status).toBe(403);
  }
  const shown = await page(origin, id);
  expect((await answer(origin, id, { nonce: shown.nonce!, answer: "approve" }, { origin, "x-forwarded-for": "100.64.0.9" })).status).toBe(403);
  for (const host of [`localhost:${port}`, `rebound.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`]) {
    expect((await page(origin, id, { host })).response.status).toBe(403);
  }
  for (const headers of [{} as Record<string, string>, { origin: "http://evil.example" }, { origin: `http://localhost:${port}` }, { origin: "null" }]) {
    const fresh = await page(origin, id);
    expect((await answer(origin, id, { nonce: fresh.nonce!, answer: "approve" }, headers)).status).toBe(403);
  }
  expect(confirms.pending().map((open) => open.id)).toEqual([id]);
  for (const uid of [process.getuid!() + 1, null]) {
    expect((await page(listener(confirms, () => uid).origin, id)).response.status).toBe(403);
  }
});

test.if(linux)("Q20: the listener sends no CORS header, cannot be framed, sets same-origin referrer, and writes a 0600 port file", async () => {
  const { dir, origin, port, stop, id } = openLock();
  const path = join(dir, LOCAL_CONFIRM_FILE);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ port });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const preflight = await fetch(`${origin}/confirm/${id}`, { method: "OPTIONS", headers: { origin: "http://evil.example", "access-control-request-method": "POST" } });
  const shown = await page(origin, id);
  for (const res of [preflight, shown.response]) {
    expect([...res.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
  }
  expect(shown.response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(shown.response.headers.get("x-frame-options")).toBe("DENY");
  expect(shown.response.headers.get("referrer-policy")).toBe("same-origin");
  stop();
  expect(existsSync(path)).toBe(false);
});

test("Q20: no listener opens where the system cannot name the peer's user", () => {
  const { confirms } = clocked();
  for (const platform of ["darwin", "win32"] as const) {
    const dir = temps.make();
    expect(openConfirmListener(confirms, { stateDir: dir, platform })).toBeNull();
    expect(existsSync(join(dir, LOCAL_CONFIRM_FILE))).toBe(false);
  }
});

test.if(linux)("Q20: on Linux the peer's user is read from the kernel's socket table", async () => {
  let seen: number | null | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, bun) { seen = peerUidOnLinux(server.port!, bun.requestIP(req)!.port); return new Response("ok"); } });
  ends.push(() => server.stop(true));
  await fetch(`http://127.0.0.1:${server.port}/`);
  expect(seen).toBe(process.getuid!());
  expect(peerUidOnLinux(server.port!, 1)).toBeNull();
});

test.if(linux)("N6: the desktop-owner descriptor and its argument reach no child, and non-server processes drop and close it", async () => {
  const report = await spawnWithPipeFd([join(import.meta.dir, "local-confirm.child.fixture.ts")]) as { channel: string; taken: boolean; argv: string[]; inherited: boolean };
  expect(report.channel).toStartWith("socket:");
  expect(report).toMatchObject({ taken: true, argv: ["ovis-server"], inherited: false });

  const fd = openSync(join(temps.make(), "plain"), "w");
  ends.push(() => closeSync(fd));
  const argv = ["supervisor", "--desktop-owner-fd", String(fd), "--other"];
  dropDesktopOwnerFd(argv);
  expect(argv).toEqual(["supervisor", "--other"]);
  expect(fstatSync(fd).isFile()).toBe(true);
  const script = `const { dropDesktopOwnerFd } = await import(${JSON.stringify(join(import.meta.dir, "local-confirm.ts"))});
    const { fstatSync } = await import("node:fs");
    dropDesktopOwnerFd(["supervisor", "--desktop-owner-fd", "3"]);
    let open = true; try { fstatSync(3); } catch { open = false; }
    process.stdout.write(JSON.stringify({ open }));`;
  expect(await spawnWithPipeFd(["-e", script])).toEqual({ open: false });
});

test("N6: serve argument parsing and non-socket descriptor rejection", () => {
  const fd = openSync(join(temps.make(), "plain"), "w");
  ends.push(() => closeSync(fd));
  for (const argv of [["serve", "--desktop-owner-fd", String(fd)], ["serve", `--desktop-owner-fd=${fd}`], ["serve", "--desktop-owner-fd", "1"],
    ["serve", "--desktop-owner-fd"], ["serve", "--desktop-owner-fd=x"], ["serve", "--desktop-owner-fd=1e3"], ["serve", "--desktop-owner-fd=99999"]]) {
    expect(takeDesktopOwnerFd(argv)).toBeNull();
    expect(argv).toEqual(["serve"]);
  }
  const trailing = ["serve", "--desktop-owner-fd", "--other"];
  expect(takeDesktopOwnerFd(trailing)).toBeNull();
  expect(trailing).toEqual(["serve", "--other"]);
  for (const args of [[], ["--desktop-owner-fd", "5"], ["--desktop-owner-fd=5"], ["--desktop-owner-fd"], ["--desktop-owner-fd=x"]]) {
    expect(unknownServeArgument(args)).toBeUndefined();
  }
  expect([unknownServeArgument(["--port", "8080"]), unknownServeArgument(["8080"]), unknownServeArgument(["--desktop-owner-fd", "5", "extra"])]).toEqual(["--port", "8080", "extra"]);
});

test("N6: a channel that fails ends loudly and answers nothing more", () => {
  const { confirms } = clocked();
  const logged: string[] = [];
  using _err = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { logged.push(parts.join(" ")); });
  let fail = false;
  desktopOwnerChannel(confirms, { input: new ReadableStream<Uint8Array>({ start() {} }), write: () => { if (fail) throw new Error("EPIPE"); } });
  fail = true;
  confirms.request(LOCK, LOCK_SHOWN);
  expect(logged.join("\n")).toContain("EPIPE");
});

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const tcpRow = (local: string, remote: string, uid: number, state = "01") => `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 1`;
const tcpTable = (...rows: string[]) => [TCP_HEADER, ...rows].join("\n");
const hex = (port: number) => port.toString(16).toUpperCase();
const LOOP_LOCAL = `0100007F:${hex(0xa000)}`;
const LOOP_REMOTE = `0100007F:${hex(0x9c40)}`;

test("Q20: socket table parsing and bounded retries reject ambiguous or non-established rows", () => {
  const otherLoop = tcpRow(`0200007F:${hex(0xa000)}`, LOOP_REMOTE, 2000);
  const exact = tcpRow(LOOP_LOCAL, LOOP_REMOTE, 1000);
  const other = tcpRow(LOOP_LOCAL, LOOP_REMOTE, 1001);
  expect(peerUidInTable(tcpTable(otherLoop, exact), 0x9c40, 0xa000)).toBe(1000);
  expect(peerUidInTable(tcpTable(otherLoop), 0x9c40, 0xa000)).toBeNull();
  expect(peerUidInTable(tcpTable(tcpRow(LOOP_LOCAL, LOOP_REMOTE, 2000, "06"), exact), 0x9c40, 0xa000)).toBe(1000);
  expect(peerUidInTable(tcpTable(tcpRow(LOOP_LOCAL, LOOP_REMOTE, 1000, "06")), 0x9c40, 0xa000)).toBeNull();
  expect(peerUidInTable(tcpTable(exact, tcpRow(LOOP_LOCAL, LOOP_REMOTE, 2000)), 0x9c40, 0xa000)).toBeNull();

  const reads = (tables: string[][]) => {
    let count = 0;
    const uid = peerUidOnLinux(0x9c40, 0xa000, () => tcpTable(...(tables[count++] ?? [])));
    return { uid, count };
  };
  expect(reads([[], [exact, exact], [exact]])).toEqual({ uid: 1000, count: 3 });
  expect(reads([[], [], [], [exact]])).toEqual({ uid: null, count: 3 });
  expect(reads([[other]])).toEqual({ uid: 1001, count: 1 });
  expect(reads([[exact, other], [exact]])).toEqual({ uid: null, count: 1 });
});

test("R8: the confirm page counts as opened only once xdg-open started; a desktop without it is told so", async () => {
  const bin = temps.make();
  const env = { DISPLAY: ":0", PATH: bin };
  expect(await bounded(openOnDesktop("http://127.0.0.1:1/", env, "linux"))).toBe(false);
  writeFileSync(join(bin, "xdg-open"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "xdg-open"), 0o755);
  expect(await bounded(openOnDesktop("http://127.0.0.1:1/", env, "linux"))).toBe(true);
  expect(await openOnDesktop("http://127.0.0.1:1/", {}, "linux")).toBe(false);
});
