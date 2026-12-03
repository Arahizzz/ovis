import { afterEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { accountDeviceId } from "../../shared/account-records.ts";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import { createServer } from "../index.ts";
import { privateStateFs } from "../private-state.ts";
import { bounded, relayConnection } from "../relay/test-helpers.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ask, firstPairingRead, memberRow, pairingPc, phone, setUpFor } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";

const FROM = "acct_1", INTO = "acct_after", service = "https://account.test", JOURNAL = "account-move.json";
const headers = { "x-herdr-machine": "1" };
const temps = tempTracker("ovis-move-");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); temps.cleanup(); });

interface Faults { leave: number; pass: boolean; mailbox: boolean }

async function fixture({ limit = false, sibling = false, relayPass = false } = {}) {
  const member = await memberRow(FROM), leaves: string[] = [], intoPasses: string[] = [];
  const faults: Faults = { leave: 0, pass: false, mailbox: false };
  const siblingDir = sibling ? temps.make("ovis-move-sibling-") : null;
  const down = () => Response.json({ error: { code: "unavailable", message: "Try again later" } }, { status: 503 });
  const pc = await pairingPc({
    rows: [member.row], server: { accountOpensAll: true, ...(siblingDir === null ? {} : { siblingStateDir: siblingDir }) }, relayPass,
    accountFetch: async (request, fake) => {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.clone().json().catch(() => null) as { account?: string } | null : null;
      if (path.endsWith("/leave")) { leaves.push(String(body?.account)); if (faults.leave > 0) { faults.leave -= 1; return down(); } }
      if (body?.account === INTO && ((path === "/v1/pc/relay-pass" && faults.pass) || (path === "/v1/pc/mailbox" && faults.mailbox))) return down();
      const response = await fake.fetch(request);
      if (body?.account === INTO && path === "/v1/pc/relay-pass" && response.ok) intoPasses.push((await response.clone().json() as { pass: string }).pass);
      return response;
    },
  });
  cleanups.push(() => pc.close());
  pc.account.relayPassSlots = limit ? 0 : 10;
  const identity = pc.app.context.services.relay.currentIdentity();
  if (!identity) throw new Error("Missing fixture identity");
  pc.account.saysListingAdmitted = true;
  pc.account.completions = true;
  await firstPairingRead(pc);
  await setUpFor(pc, FROM);
  const token = pc.account.issueToken(INTO, { twoStep: true }), path = `/v1/pcs/${identity.server_id}`;
  const entry = { label: "Desk", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.test" };
  const send = (route: string, method: string, body?: unknown, bearer = token) => pc.account.fetch(new Request(service + route, {
    method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const put = () => send(path, "PUT", entry), admit = () => send(`${path}/admit`, "POST", {});
  const rows = async (account: string) => (await (await send("/v1/pcs", "GET", undefined, pc.account.issueToken(account))).json()).pcs;
  const move = (stage?: "prepare" | "cancel") => pc.local("/api/account/move", { method: "POST", headers, body: { into: INTO, ...(stage === undefined ? {} : { stage }) } });
  const prepareAndPut = async () => { expect((await move("prepare")).status).toBe(200); expect((await put()).status).toBe(200); };
  const ready = async () => { await prepareAndPut(); expect((await admit()).status).toBe(200); };
  const journal = () => existsSync(join(pc.stateDir, JOURNAL));
  const keptRows = () => pc.stored().map(({ id, relay_public_key, token_hash, role }) => ({ id, relay_public_key, token_hash, role }));
  return { pc, move, prepareAndPut, ready, put, admit, send, rows, journal, leaves, intoPasses, faults, original: keptRows(), keptRows, path, token, entry, identity, member, siblingDir };
}

function reopen(pc: Awaited<ReturnType<typeof pairingPc>>, options: Partial<Parameters<typeof createServer>[0]> = {}) {
  const app = createServer({ stateDir: pc.stateDir, port: 0, hostname: "127.0.0.1", token: "", tailscaleOwner: null, sidecar: false, accountOpensAll: true, accountService: { url: service, fetch: pc.account.fetch }, ...options });
  cleanups.push(async () => { await app.stop(); });
  return app;
}

async function journalGone(dir: string): Promise<void> {
  const path = join(dir, JOURNAL);
  let watcher: FSWatcher | undefined;
  try { await bounded(new Promise<void>((resolve) => { watcher = watch(dir, () => { if (!existsSync(path)) resolve(); }); if (!existsSync(path)) resolve(); }), 20_000); }
  finally { watcher?.close(); }
}

test("moving a bound PC preserves local rows, keeps its pre-switch relay pass, leaves W, and gates source/role checks", async () => {
  const f = await fixture({ relayPass: true });
  expect(await f.pc.local("/api/account/one-press", { method: "POST", headers, body: { account: FROM } })).toMatchObject({ status: 409, body: { error: { code: "in_account" } } });
  expect(await f.pc.local("/api/account/move", { method: "POST", headers, body: { into: INTO, stage: "prepare", from: "acct_seen_gone" } })).toMatchObject({ status: 409, body: { error: { code: "source_changed" } } });
  const link = await relayConnection(f.pc, { serverId: f.identity.server_id });
  await link.auth({ id: f.member.row.id, keys: f.member.key.keys, publicKey: f.member.key.spki });
  expect(await ask(link, "/api/account/move", { method: "POST", body: { into: INTO, stage: "prepare" } })).toMatchObject({ status: 403 });
  expect(f.journal()).toBe(false);
  expect((await f.pc.local("/api/account/move", { method: "POST", headers, body: { into: INTO, stage: "prepare", from: FROM } })).status).toBe(200);
  expect([(await f.put()).status, (await f.admit()).status, f.journal()]).toEqual([200, 200, true]);
  expect(await f.move()).toMatchObject({ status: 200, body: { state: "moved", account: INTO } });
  expect([f.pc.devices.account(), f.keptRows(), f.pc.devices.accountSession(f.member.row.id, f.member.key.spki), f.leaves, f.journal()]).toEqual([INTO, f.original, false, [FROM], false]);
  expect(await f.rows(FROM)).toEqual([]);
  expect(await f.rows(INTO)).toMatchObject([{ completed_at: expect.any(String) }]);
  const kept = JSON.parse(readFileSync(join(f.pc.stateDir, "relay", "pass.json"), "utf8")) as { pass: string };
  expect([f.intoPasses.length, kept.pass]).toEqual([1, f.intoPasses[0]!]);
});

test.each(["account_deleted", "pc_removed"] as const)("handles source %s during move and mailbox status", async (kind) => {
  const del = (f: Awaited<ReturnType<typeof fixture>>) => kind === "account_deleted"
    ? f.send("/v1/account", "DELETE", undefined, f.pc.account.issueToken(FROM))
    : f.send(f.path, "DELETE", undefined, f.pc.account.issueToken(FROM, { twoStep: true }));

  const f1 = await fixture();
  await f1.ready();
  expect((await del(f1)).status).toBe(204);
  if (kind === "account_deleted") {
    expect(await f1.move()).toMatchObject({ status: 200, body: { state: "moved", account: INTO } });
    expect([f1.pc.devices.account(), f1.keptRows(), f1.journal()]).toEqual([INTO, f1.original, false]);
  } else {
    expect(await f1.move()).toMatchObject({ status: 200, body: { state: "aborted", account: INTO, reason: "binding_changed" } });
    expect([f1.pc.devices.account(), f1.journal()]).toEqual([null, false]);
  }

  const f2 = await fixture(), mailbox = f2.pc.app.context.services.accountMailbox;
  await mailbox.pull();
  expect((await f2.pc.local("/api/account/status")).body).not.toHaveProperty("account_gone");
  expect((await del(f2)).status).toBe(204);
  await mailbox.pull();
  if (kind === "account_deleted") {
    expect([f2.pc.devices.account(), f2.keptRows()]).toEqual([FROM, f2.original]);
    expect((await f2.pc.local("/api/account/status")).body).toMatchObject({ account: FROM, account_gone: true });
  } else {
    expect(f2.pc.devices.account()).toBeNull();
    expect((await f2.pc.local("/api/account/status")).body).not.toHaveProperty("account_gone");
  }
});

test("preserves listed device pairings across join hold and restart during local row write", async () => {
  const f1 = await fixture(), listed1 = await phone(), id1 = accountDeviceId(f1.identity.server_id, listed1.spki);
  f1.pc.account.registerDevice(FROM, listed1.spki, "Listed");
  expect(await f1.pc.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  expect(f1.pc.app.context.services.accountRows?.row(id1)?.state).toBe("hold");
  await f1.ready();
  expect((await f1.move()).status).toBe(200);
  expect(f1.pc.stored().find((row) => row.id === id1)?.relay_public_key).toBe(listed1.spki);
  const later = spyOn(Date, "now").mockReturnValue(Date.now() + JOIN_HOLD_MS + 1_000);
  try {
    const link = await relayConnection(f1.pc, { serverId: f1.identity.server_id });
    await link.auth({ id: id1, keys: listed1.keys, publicKey: listed1.spki });
    expect((await ask(link, "/api/devices")).status).toBe(200);
  } finally { later.mockRestore(); }

  const f2 = await fixture(), listed2 = await phone(), id2 = accountDeviceId(f2.identity.server_id, listed2.spki);
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() - JOIN_HOLD_MS - 1_000);
  try { f2.pc.account.registerDevice(FROM, listed2.spki, "Listed"); expect(await f2.pc.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true }); }
  finally { clock.mockRestore(); }
  expect(f2.pc.devices.sessionRow(id2)?.key).toBe(listed2.spki);
  await f2.ready();
  const rename = privateStateFs.renameSync;
  const write = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (to === join(f2.pc.stateDir, "devices.json") && f2.pc.devices.account() === INTO) throw Object.assign(new Error("Registry write was interrupted"), { code: "EIO" });
    rename(from, to);
  });
  try { expect([(await f2.move()).status, f2.pc.devices.account(), f2.journal(), f2.leaves]).toEqual([202, INTO, true, []]); }
  finally { write.mockRestore(); }
  await f2.pc.app.stop();
  const app = reopen(f2.pc);
  await journalGone(f2.pc.stateDir);
  const link2 = await relayConnection({ ...f2.pc, app }, { serverId: f2.identity.server_id });
  await link2.auth({ id: id2, keys: listed2.keys, publicKey: listed2.spki });
  expect([(await ask(link2, "/api/devices")).status, app.context.services.devices.accountSession(id2, listed2.spki), await f2.rows(FROM)]).toEqual([200, false, []]);
});

test.each(["relay_limit", "cancel"] as const)("%s keeps W and leaves the G listing visible", async (reason) => {
  const f = await fixture({ limit: reason === "relay_limit" });
  if (reason === "cancel") await f.prepareAndPut(); else await f.ready();
  expect((reason === "cancel" ? await f.move("cancel") : await f.move()).body).toMatchObject({ state: "aborted", account: INTO });
  expect([f.pc.devices.account(), f.keptRows(), (await f.rows(FROM)).length, (await f.rows(INTO)).length, f.leaves, f.journal()]).toEqual([FROM, f.original, 1, 1, [], false]);
  await f.pc.app.stop();
  const app = reopen(f.pc);
  expect(await (await fetch(`http://127.0.0.1:${app.port}/api/account/move`)).json()).toEqual({ into: null, aborted: { state: "aborted", account: INTO, reason: reason === "cancel" ? "cancelled" : "relay_limit" } });
});

test.each([false, true])("retries a failed W leave until 204 (destination drops PC=%s)", async (dropDest) => {
  const f = await fixture();
  f.faults.leave = 1;
  await f.ready();
  expect([(await f.move()).status, f.pc.devices.account()]).toEqual([202, INTO]);
  if (!dropDest) expect(f.journal()).toBe(true); else expect((await f.send(f.path, "DELETE")).status).toBe(204);
  await journalGone(f.pc.stateDir);
  expect([f.leaves, await f.rows(FROM), f.keptRows()]).toEqual([[FROM, FROM], [], f.original]);
});

test("finishes admitted moves automatically, resists cancel after admission, pauses cancel on mailbox outage, and retries denied binding rename", async () => {
  const f1 = await fixture();
  await f1.ready();
  await journalGone(f1.pc.stateDir);
  expect([f1.pc.devices.account(), f1.keptRows(), await f1.rows(FROM)]).toEqual([INTO, f1.original, []]);

  const f2 = await fixture();
  f2.faults.pass = true;
  await f2.ready();
  expect((await f2.move()).status).toBe(202);
  expect(await f2.move("cancel")).toMatchObject({ status: 202, body: { state: "pending" } });
  expect([f2.journal(), f2.pc.devices.account()]).toEqual([true, FROM]);
  f2.faults.pass = false;
  await journalGone(f2.pc.stateDir);
  expect([f2.pc.devices.account(), await f2.rows(FROM)]).toEqual([INTO, []]);

  const f3 = await fixture();
  await f3.prepareAndPut();
  f3.faults.mailbox = true;
  expect(await f3.move("cancel")).toMatchObject({ status: 202, body: { state: "pending" } });
  expect(f3.journal()).toBe(true);
  f3.faults.mailbox = false;
  expect(await f3.move("cancel")).toMatchObject({ status: 200, body: { state: "aborted", reason: "cancelled" } });
  expect(f3.pc.devices.account()).toBe(FROM);

  const f4 = await fixture();
  await f4.ready();
  const rename = privateStateFs.renameSync;
  const locked = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (to === join(f4.pc.stateDir, "account-pc.json")) throw Object.assign(new Error("Sharing violation"), { code: "EPERM" });
    rename(from, to);
  });
  try { expect([(await f4.move()).status, f4.pc.devices.account(), f4.keptRows(), f4.leaves, f4.journal()]).toEqual([202, FROM, f4.original, [], true]); }
  finally { locked.mockRestore(); }
  await journalGone(f4.pc.stateDir);
  expect([f4.pc.devices.account(), f4.keptRows()]).toEqual([INTO, f4.original]);
});

test("recovers sibling folder locks and unfinished cancels across restarts", async () => {
  const f1 = await fixture();
  await f1.prepareAndPut();
  await f1.pc.app.stop();
  const sibling = temps.make("ovis-move-locked-");
  const child = Bun.spawn([process.execPath, "-e", `import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "pc-binding.ts"))}; withFileLock(${JSON.stringify(join(sibling, JOURNAL))}, () => process.kill(process.pid, "SIGKILL"));`], { env: { ...process.env }, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  await bounded(child.exited);
  expect([child.signalCode, existsSync(join(sibling, `${JOURNAL}.lock`))]).toEqual(["SIGKILL", true]);
  const app1 = reopen(f1.pc, { siblingStateDir: sibling });
  expect([app1.context.services.devices.failsClosed, (await f1.admit()).status]).toEqual([false, 200]);
  await journalGone(f1.pc.stateDir);
  expect([app1.context.services.devices.account(), existsSync(join(sibling, JOURNAL))]).toEqual([INTO, false]);

  const f2 = await fixture({ sibling: true }), siblingDir = f2.siblingDir!;
  await f2.prepareAndPut();
  const unlink = privateStateFs.unlinkSync;
  const stopped = spyOn(privateStateFs, "unlinkSync").mockImplementation((path) => {
    if (String(path).endsWith(JOURNAL)) throw Object.assign(new Error("Stopped while removing the journal"), { code: "EIO" });
    unlink(path);
  });
  try { expect(await f2.move("cancel")).toMatchObject({ status: 202, body: { state: "pending" } }); } finally { stopped.mockRestore(); }
  expect(f2.journal()).toBe(true);
  await f2.pc.app.stop();
  mkdirSync(join(siblingDir, "relay"), { recursive: true });
  copyFileSync(join(f2.pc.stateDir, "relay", "identity.json"), join(siblingDir, "relay", "identity.json"));
  expect((await f2.admit()).status).toBe(200);
  const app2 = reopen(f2.pc, { stateDir: siblingDir, siblingStateDir: f2.pc.stateDir });
  await journalGone(siblingDir);
  expect([app2.context.services.devices.account(), PcAccountState.open(f2.pc.stateDir).binding()?.account, (await f2.rows(FROM)).length]).toEqual([FROM, FROM, 1]);
});

test.skipIf(process.platform === "win32").each(["journal", "put", "admit", "admission", "pass", "switch", "complete", "leave"] as const)(
  "SIGKILL after %s leaves one local binding and the server finishes forward by itself", async (boundary) => {
    const f = await fixture();
    await f.pc.app.stop();
    const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => f.pc.account.fetch(request) });
    const child = Bun.spawn([process.execPath, "-e", `
      import { createServer } from ${JSON.stringify(join(import.meta.dir, "../index.ts"))};
      import { privateStateFs } from ${JSON.stringify(join(import.meta.dir, "../private-state.ts"))};
      import { readFileSync } from "node:fs"; import { join } from "node:path";
      const c = ${JSON.stringify({ boundary, dir: f.pc.stateDir, fake: fake.url.origin, path: f.path, token: f.token, entry: f.entry, into: INTO })};
      const killed = at => { if (at === c.boundary) process.kill(process.pid, "SIGKILL"); };
      const app = createServer({ stateDir: c.dir, port: 0, hostname: "127.0.0.1", token: "", tailscaleOwner: null, sidecar: false,
        accountOpensAll: true, accountService: { url: "https://account.test", fetch: async request => {
          const path = new URL(request.url).pathname, body = await request.clone().json();
          const response = await fetch(new Request(c.fake + path, request));
          if (response.ok) {
            if (body.account === c.into) {
              if (path === "/v1/pc/admission") killed("admission");
              if (path === "/v1/pc/relay-pass") killed("pass");
              if (path === "/v1/pc/complete") killed("complete");
            }
            if (path.endsWith("/leave")) killed("leave");
          }
          return response;
        } } });
      const rename = privateStateFs.renameSync;
      privateStateFs.renameSync = (from, to) => {
        rename(from, to);
        if (to === join(c.dir, "account-move.json")) killed("journal");
        if (to === join(c.dir, "account-pc.json") && JSON.parse(readFileSync(to, "utf8")).binding?.account === c.into) killed("switch");
      };
      const base = "http://127.0.0.1:" + app.port;
      const move = stage => fetch(base + "/api/account/move", { method: "POST", headers: { origin: base, "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ into: c.into, stage }) });
      const req = r => { if (!r.ok) throw new Error("Unexpected HTTP " + r.status); };
      req(await move("prepare"));
      const target = (path, method, body) => fetch(c.fake + path, { method, body: JSON.stringify(body), headers: { authorization: "Bearer " + c.token, "content-type": "application/json" } });
      req(await target(c.path, "PUT", c.entry)); killed("put");
      req(await target(c.path + "/admit", "POST", {})); killed("admit");
      req(await move()); await app.stop();
    `], { env: { ...process.env }, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    try { await bounded(child.exited); expect(child.signalCode).toBe("SIGKILL"); }
    finally { if (child.exitCode === null && child.signalCode === null) child.kill(); await child.exited; await fake.stop(true); }
    const beforeSwitch = ["journal", "put", "admit", "admission", "pass"].includes(boundary);
    expect([PcAccountState.open(f.pc.stateDir).binding()?.account, (await f.rows(FROM)).length]).toEqual([beforeSwitch ? FROM : INTO, boundary === "leave" ? 0 : 1]);
    const app = reopen(f.pc);
    if (boundary === "journal") expect((await f.put()).status).toBe(200);
    if (boundary === "journal" || boundary === "put") expect((await f.admit()).status).toBe(200);
    await journalGone(f.pc.stateDir);
    expect([app.context.services.devices.account(), f.keptRows(), await f.rows(FROM), (await f.rows(INTO)).length]).toEqual([INTO, f.original, [], 1]);
  },
);

test.skipIf(process.platform !== "win32")("a Windows read handle delays the binding switch without losing rows", async () => {
  const f = await fixture();
  await f.ready();
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "$f=[IO.File]::Open($env:OVIS_MOVE_TEST_FILE,'Open','Read','Read'); [Console]::WriteLine('held'); [Console]::ReadLine(); $f.Dispose()"], {
    env: { ...process.env, OVIS_MOVE_TEST_FILE: join(f.pc.stateDir, "account-pc.json") }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  try {
    expect(new TextDecoder().decode((await bounded(child.stdout.getReader().read())).value).trim()).toBe("held");
    expect([(await f.move()).status, f.pc.devices.account(), f.keptRows(), f.journal()]).toEqual([202, FROM, f.original, true]);
  } finally { child.stdin.end(); await bounded(child.exited); }
  await journalGone(f.pc.stateDir);
  expect([f.pc.devices.account(), f.keptRows()]).toEqual([INTO, f.original]);
});
