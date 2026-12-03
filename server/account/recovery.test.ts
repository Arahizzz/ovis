/**
 * `ovis recover` (device-row-states rows R11, T70, P7, P23, S22, E41, E46): the recovery socket only this PC's user
 * reaches, and the temporary release of rows this PC already held from the wait for a whole read.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bounded } from "../relay/test-helpers.ts";
import { tempTracker } from "../server-test-helpers.ts";
import {
  RECOVER_DIR, RECOVER_SOCKET, RecoveryReleases, ReleaseJournalError, askRecovery, openRecoverySocket, releaseRefusal,
  type RecoveryCandidate, type RecoveryJournalEntry,
} from "./recovery.ts";

const ends: (() => void)[] = [];
const temps = tempTracker("ovis-recover-");
afterEach(() => { for (const end of ends.splice(0).reverse()) end(); temps.cleanup(); });

function stateDir(): string {
  const dir = temps.make();
  chmodSync(dir, 0o700);
  return dir;
}

const echo = async (request: unknown) => ({ heard: request });
const unix = process.platform !== "win32";

function opened(dir: string, handle: (request: unknown) => Promise<unknown> = echo) {
  const socket = openRecoverySocket({ stateDir: dir, handle });
  if ("refused" in socket) throw new Error(`The recovery socket did not open: ${socket.refused}`);
  ends.push(() => socket.stop());
  return socket;
}

test.if(unix)("R11: the recovery socket is in a folder only this PC's user may enter, and answers its user", async () => {
  const dir = stateDir();
  const socket = opened(dir);
  expect(statSync(join(dir, RECOVER_DIR)).mode & 0o777).toBe(0o700);
  expect(statSync(socket.path).mode & 0o777).toBe(0o600);
  expect(socket.path).toBe(join(dir, RECOVER_DIR, RECOVER_SOCKET));
  expect(await bounded(askRecovery(dir, { act: "list" }))).toEqual({ heard: { act: "list" } });
});

test.if(unix)("R11: the recovery socket delivers large replies and preserves UTF-8 across socket chunks", async () => {
  const dir = stateDir();
  const reply = { rows: "x".repeat(2 * 1024 * 1024) };
  opened(dir, async () => reply);
  expect(await bounded(askRecovery(dir, { act: "list" }))).toEqual(reply);

  const utfDir = stateDir();
  const label = "Téléphone€".repeat(80_000);
  opened(utfDir, async () => ({ label }));
  const result = await bounded(askRecovery(utfDir, { act: "list" })) as { label?: string };
  expect(typeof result?.label).toBe("string");
  expect(result.label!.includes("\ufffd")).toBe(false);
  expect(result.label === label).toBe(true);
});

test.if(unix).each([
  ["a recovery folder another user may enter", (dir: string) => { mkdirSync(join(dir, RECOVER_DIR), { mode: 0o700 }); chmodSync(join(dir, RECOVER_DIR), 0o755); }],
  ["a recovery folder that is a symlink", (dir: string) => symlinkSync(stateDir(), join(dir, RECOVER_DIR))],
] as const)("R11: %s is refused", (_label, prepare) => {
  const dir = stateDir();
  prepare(dir);
  expect(openRecoverySocket({ stateDir: dir, handle: echo })).toHaveProperty("refused");
});

test.if(unix).each([
  ["directory", (p: string) => mkdirSync(p), (p: string) => statSync(p).isDirectory()],
  ["file", (p: string) => writeFileSync(p, "leave this alone"), (p: string) => statSync(p).isFile()],
] as const)("R11: an existing %s at the socket path is refused and preserved", (_kind, create, check) => {
  const dir = stateDir();
  mkdirSync(join(dir, RECOVER_DIR), { mode: 0o700 });
  const path = join(dir, RECOVER_DIR, RECOVER_SOCKET);
  create(path);
  const result = openRecoverySocket({ stateDir: dir, handle: echo });
  if ("stop" in result) ends.push(() => result.stop());
  expect(result).toEqual({ refused: "socket_unsafe" });
  expect(check(path)).toBe(true);
});

test.if(unix)("R11: state folder permissions and ownership are enforced", () => {
  const dir = stateDir();
  chmodSync(dir, 0o777);
  expect(openRecoverySocket({ stateDir: dir, handle: echo })).toHaveProperty("refused");
  chmodSync(dir, 0o1777);
  const sticky = openRecoverySocket({ stateDir: dir, handle: echo });
  if ("stop" in sticky) sticky.stop();
  expect(sticky).not.toHaveProperty("refused");

  const owned = stateDir();
  expect(openRecoverySocket({ stateDir: owned, handle: echo, ownerOf: () => (process.getuid?.() ?? 0) + 1 })).toEqual({ refused: "state_dir_unsafe" });
  const root = openRecoverySocket({ stateDir: owned, handle: echo, ownerOf: () => 0 });
  if ("stop" in root) root.stop();
  expect(root).not.toHaveProperty("refused");
});

test.if(unix).each([
  ["a socket whose mode was widened after it was bound", (_dir: string, socketPath: string) => chmodSync(socketPath, 0o666)],
  ["a socket swapped for another after it was bound", (_dir: string, socketPath: string) => {
    const impostor = opened(stateDir(), async () => ({ impostor: true }));
    rmSync(socketPath);
    renameSync(impostor.path, socketPath);
  }],
  ["a recovery folder whose mode was widened after the socket was bound", (dir: string) => chmodSync(join(dir, RECOVER_DIR), 0o711)],
] as const)("R11: %s answers nothing", async (_label, tamper) => {
  const dir = stateDir();
  const socket = opened(dir);
  tamper(dir, socket.path);
  await expect(bounded(askRecovery(dir, { act: "list" }))).rejects.toThrow("The server answered nothing on its recovery socket");
});

test.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)("R11: another user cannot connect (needs Linux root to switch user)", async () => {
  const dir = stateDir();
  const socket = opened(dir);
  const run = Bun.spawn(["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", process.execPath, "-e", `
    import { createConnection } from "node:net";
    const socket = createConnection(process.argv[1]);
    socket.on("connect", () => { console.log("connected"); socket.destroy(); });
    socket.on("error", (error) => { console.log(JSON.stringify({ uid: process.getuid(), code: error.code })); });
  `, socket.path], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: process.env });
  ends.push(() => { if (run.exitCode === null) run.kill(); });
  const [exit, stdout, stderr] = await bounded(Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]));
  expect(exit, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual({ uid: 65534, code: "EACCES" });
});

test.if(unix)("R11: an HTTP request on the socket gets no HTTP answer", async () => {
  const socket = opened(stateDir());
  expect(await bounded(fetch("http://localhost/api/devices", { unix: socket.path }).then((r) => r.status, () => "refused"))).toBe("refused");
});

test("R11: no recovery socket opens on Windows", () => {
  const dir = stateDir();
  expect(openRecoverySocket({ stateDir: dir, handle: echo, platform: "win32" })).toEqual({ refused: "windows" });
  expect(existsSync(join(dir, RECOVER_DIR))).toBe(false);
});

const waiting = (id: string, extra: Partial<RecoveryCandidate> = {}): RecoveryCandidate => ({
  id, key: `key-${id}`, label: id, origin: { from: "remote", how: "list" }, waiting: "catching_up",
  joinHold: false, held: false, openNotice: false, expired: false, covered: false, frozen: false, lastSeenAt: null, ...extra,
});

test("T70: only a row that waits for a whole read, with an origin written here and nothing else against it, is releasable", () => {
  const cases: [Partial<RecoveryCandidate>, boolean, ReturnType<typeof releaseRefusal>][] = [
    [{}, true, null],
    [{ waiting: "held_by_age" }, true, null],
    [{ origin: { from: "legacy", how: "legacy" } }, true, null],
    [{ waiting: null }, true, "not_waiting"],
    [{ origin: null }, true, "no_origin"],
    [{ joinHold: true }, true, "join_hold"],
    [{ held: true }, true, "held"],
    [{ openNotice: true }, true, "notice_open"],
    [{ expired: true }, true, "expired"],
    [{ covered: true }, true, "removed"],
    [{ frozen: true }, true, "frozen"],
    [{}, false, "log_unreadable"],
  ];
  for (const [extra, logReadable, expected] of cases) expect(releaseRefusal(waiting("a", extra), { logReadable })).toBe(expected);
});

function releases(options: { failJournal?: () => boolean } = {}) {
  const journal: RecoveryJournalEntry[] = [];
  const closed: string[] = [];
  const store = new RecoveryReleases({
    journal: (entry) => { if (options.failJournal?.()) throw new Error("disk full"); journal.push(entry); },
  });
  const session = (row: string) => { const release = store.releaseOf(row)!; store.watch(release, () => closed.push(`${row}@${release}`)); };
  return { store, journal, closed, session };
}

test("T70: a release is journalled before it takes effect, and a failed write releases nobody", () => {
  let fail = true;
  const { store, journal } = releases({ failJournal: () => fail });
  expect(() => store.release([waiting("a")], "owner")).toThrow(ReleaseJournalError);
  expect(store.releaseOf("a")).toBeNull();
  fail = false;
  const id = store.release([waiting("a"), waiting("b")], "owner");
  expect(journal).toEqual([{ kind: "release", release: id, rows: [{ id: "a", key: "key-a" }, { id: "b", key: "key-b" }], by: "owner" }]);
  expect([store.releaseOf("a"), store.releaseOf("b"), store.releaseOf("c")]).toEqual([id, id, null]);
});

test("T70: a release ends at the first whole read and at a restart", () => {
  const { store } = releases();
  store.release([waiting("a")], "owner");
  store.endAll();
  expect(store.releaseOf("a")).toBeNull();
  releases().store.release([waiting("a")], "owner");
  expect(releases().store.releaseOf("a")).toBeNull();
});

test("T70: undo closes each session opened under the named release (even on journal error) and ends its whole release", () => {
  let fail = false;
  const { store, journal, closed, session } = releases({ failJournal: () => fail });
  const [first, second] = [store.release([waiting("a")], "owner"), store.release([waiting("b")], "owner")];
  session("a");
  session("a");
  session("b");
  fail = true;
  expect(store.undo(["a"], "owner").journalError).toBeInstanceOf(Error);
  expect(closed).toEqual([`a@${first}`, `a@${first}`]);
  expect([store.releaseOf("a"), store.releaseOf("b")]).toEqual([null, second]);
  fail = false;
  store.undo(undefined, "owner");
  expect(closed).toEqual([`a@${first}`, `a@${first}`, `b@${second}`]);
  expect(journal.at(-1)).toEqual({ kind: "undo", releases: [second], rows: ["b"], by: "owner" });

  const grouped = releases().store;
  const release = grouped.release([waiting("a"), waiting("b")], "owner");
  expect(grouped.undo(["a"], "owner").releases).toEqual([release]);
  expect([grouped.releaseOf("a"), grouped.releaseOf("b")]).toEqual([null, null]);
});

test("T70: the rows a source registers are the candidates, across every source, and a source can be removed", () => {
  const { store } = releases();
  const unregister = store.registerRecoverySource(() => [waiting("a")]);
  store.registerRecoverySource(() => [waiting("b", { waiting: null })]);
  expect(store.candidates().map((row) => row.id)).toEqual(["a", "b"]);
  unregister();
  expect(store.candidates().map((row) => row.id)).toEqual(["b"]);
});
