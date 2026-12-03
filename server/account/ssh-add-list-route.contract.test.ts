/**
 * The adding PC's half of an add over SSH to an account that keeps a signed list (docs/account.md, "Adding a PC over SSH
 * to an account that keeps a list"). Covers both the contract flow and the adversarial review findings/pins.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Socket } from "bun";
import { startBunRelay } from "../../relay/bun.ts";
import { entryFromText, readBody } from "../../shared/account-list-entry.ts";
import { signCard } from "../../shared/account-list.ts";
import type { FakeAccountService } from "../../shared/account-service-fake.ts";
import { tempDir } from "../../shared/fs-test-helpers.ts";
import { BRIDGE_PROTOCOL, REMOTE_BUNDLE_VERSION, type BridgeIdentity, type SetupJob } from "../../shared/machines.ts";
import { exportPublicKey, generateKeyPair, importPublicKey } from "../../shared/relay-e2ee.ts";
import type { BridgeDescriptor } from "../bridge.ts";
import { MachineManager } from "../machines.ts";
import { posixHost } from "../remote-host.ts";
import { SshConnection } from "../ssh.ts";
import { ListFollow, type AddedPc } from "./list-follow.ts";
import { listAndAdmit as listAndAdmitAccount, listMember, TestList } from "./list.test-helpers.ts";
import { pairingPc, setUpFor, type Pc } from "./pairing.test-helpers.ts";
import { askRecovery, openRecoverySocket } from "./recovery.ts";

const ACCOUNT = "acct_1";
const REMOTE_SOCKET = "/home/fixture/.local/state/ovis/recover/recover.sock";
const unixTest = test.skipIf(process.platform === "win32");

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function localRelay(): number {
  const relay = startBunRelay({ port: 0 });
  cleanups.push(() => relay.stop());
  return relay.port;
}

const endpointOf = (pc: Pc): string => bytesToHex(importPublicKey(pc.app.context.services.relay.currentIdentity()!.public_key));
const aHolds = (a: Pc, b: Pc): boolean => a.app.context.services.accountList!.holdsPc(endpointOf(b));
const pcEntriesFor = (service: FakeAccountService, endpoint: string): number =>
  service.accountList(ACCOUNT)!.entries.map((text) => readBody(entryFromText(text).body)).filter((body) => {
    const field = body.own.find((own) => own.name === "endpoint");
    return body.kind === "pc" && field !== undefined && (bytesToHex(field.value) === endpoint || new TextDecoder().decode(field.value) === endpoint);
  }).length;

const listAndAdmit = (service: FakeAccountService, fields: { server_id: string; public_key: string }) =>
  listAndAdmitAccount(service, fields, ACCOUNT, "Other PC");

async function pinToNewList(made: Pc): Promise<{ list: TestList; ownKey: string }> {
  const { services } = made.app.context;
  const list = await TestList.start(made.account, ACCOUNT);
  const accountList = services.accountList!;
  const pull = async () => { await services.accountMailbox.pull(); await accountList.settled(); };
  await pull();
  await accountList.wantList(list.id);
  await list.addPostedPc(endpointOf(made));
  await pull();
  expect(accountList.status()).toMatchObject({ pinned: true, standing: "in" });
  list.refresh();
  return { list, ownKey: made.account.accountList(ACCOUNT)!.state.pcs[endpointOf(made)]!.key! };
}

async function addingPc(options: { list: boolean; hook?: (request: Request, forward: () => Promise<Response>) => Promise<Response> }): Promise<{ pc: Pc; list: TestList | null; ownKey: string | null }> {
  const { hook } = options;
  const made = await pairingPc({ server: { accountOpensAll: true, platform: "linux" }, startRelay: false,
    ...(hook === undefined ? {} : { accountFetch: (request: Request, service: FakeAccountService) => hook(request, () => service.fetch(request)) }) });
  made.account.opensAll = true;
  made.account.listAccounts = "*";
  cleanups.push(() => made.close());
  const call = (path: string, body: unknown, header: string) => made.local(path, { method: "POST", headers: { [header]: "1" }, body });
  if ((await call("/api/relay/start", undefined, "x-herdr-update")).status !== 200) throw new Error("The relay did not start");
  if ((await call("/api/account/relay-account", { account: ACCOUNT }, "x-herdr-machine")).status !== 204) throw new Error("The account was not named");
  await listAndAdmit(made.account, made.app.context.services.relay.currentIdentity()!);
  if ((await call("/api/account/one-press", { account: ACCOUNT }, "x-herdr-machine")).status !== 200) throw new Error("The adding PC was not added");
  if (!options.list) return { pc: made, list: null, ownKey: null };
  const { list, ownKey } = await pinToNewList(made);
  return { pc: made, list, ownKey };
}

async function otherPc(service: FakeAccountService): Promise<Pc> {
  const made = await pairingPc({ relayPort: localRelay(), startRelay: false, server: { accountOpensAll: true }, accountFetch: (request) => service.fetch(request) });
  cleanups.push(() => made.close());
  return made;
}

async function boundBefore(b: Pc, service: FakeAccountService): Promise<void> {
  await askRecovery(b.stateDir, { act: "account_add_inspect" });
  await setUpFor(b, ACCOUNT);
  await listAndAdmit(service, b.app.context.services.relay.currentIdentity()!);
  const pressed = await b.local("/api/account/one-press", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { account: ACCOUNT } });
  if (pressed.status !== 200) throw new Error(`Not added in one press: ${pressed.status} ${JSON.stringify(pressed.body)}`);
}

function recorded(pc: Pc, answer: (request: unknown, said: unknown) => unknown = (_request, said) => said): { path: string; seen: Record<string, unknown>[] } {
  const seen: Record<string, unknown>[] = [];
  const dir = tempDir("ovis-ssh-list-");
  const proxy = openRecoverySocket({ stateDir: dir, handle: async (request) => { seen.push(request as Record<string, unknown>); return answer(request, await askRecovery(pc.stateDir, request)); } });
  if ("refused" in proxy) throw new Error(proxy.refused);
  cleanups.push(() => { proxy.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { path: proxy.path, seen };
}

function rawRecorded(pc: Pc): { path: string; lines: string[] } {
  const lines: string[] = [];
  const dir = tempDir("ovis-ssh-raw-");
  const path = join(dir, "r.sock");
  const listener = Bun.listen<{ buffered: string }>({ unix: path, socket: {
    open(socket) { socket.data = { buffered: "" }; },
    async data(socket, chunk) {
      socket.data.buffered += new TextDecoder().decode(chunk);
      const newline = socket.data.buffered.indexOf("\n");
      if (newline < 0) return;
      const line = socket.data.buffered.slice(0, newline + 1);
      lines.push(line);
      socket.write(`${JSON.stringify(await askRecovery(pc.stateDir, JSON.parse(line)))}\n`);
    },
  } });
  cleanups.push(() => { listener.stop(true); rmSync(dir, { recursive: true, force: true }); });
  return { path, lines };
}

function droppy(pc: Pc, fate: (request: Record<string, unknown>, index: number) => "answer" | "lost" | "dropped"): { path: string; seen: { request: Record<string, unknown>; fate: string }[] } {
  const seen: { request: Record<string, unknown>; fate: string }[] = [];
  const dir = tempDir("rv-");
  const path = join(dir, "s.sock");
  const listener = Bun.listen<{ buffered: string; done: boolean }>({ unix: path, socket: {
    open(socket) { socket.data = { buffered: "", done: false }; },
    data(socket: Socket<{ buffered: string; done: boolean }>, chunk) {
      if (socket.data.done) return;
      socket.data.buffered += chunk.toString();
      const newline = socket.data.buffered.indexOf("\n");
      if (newline < 0) return;
      socket.data.done = true;
      const request = JSON.parse(socket.data.buffered.slice(0, newline)) as Record<string, unknown>;
      const said = fate(request, seen.length);
      seen.push({ request, fate: said });
      if (said === "dropped") { socket.end(); return; }
      void askRecovery(pc.stateDir, request).then((answer) => {
        if (said === "answer") socket.write(`${JSON.stringify(answer)}\n`);
        socket.end();
      }, () => socket.end());
    },
  } });
  cleanups.push(() => { listener.stop(true); rmSync(dir, { recursive: true, force: true }); });
  return { path, seen };
}

function sshTo(socket: string): void {
  const herdr = "/home/fixture/.config/herdr/herdr.sock";
  const descriptor = (): BridgeDescriptor => ({ pid: 12345, port: 17317, token: "a".repeat(64), socket_path: herdr, bridge_protocol: BRIDGE_PROTOCOL, bundle_version: REMOTE_BUNDLE_VERSION, managed_remote: false, recover_socket: REMOTE_SOCKET });
  const mocks: { mockRestore(): void }[] = [
    spyOn(SshConnection.prototype, "run").mockImplementation(async (script) => {
      if (script.includes("uname")) return `Linux\nx86_64\n/home/fixture\n/home/fixture/.config\n/usr/bin/herdr\n\n${JSON.stringify(descriptor())}\n`;
      if (script.startsWith("socket=")) return herdr;
      if (script.includes("--version")) return "herdr 0.9.5";
      if (script.startsWith("kill -0")) return "live";
      throw new Error(`Unexpected remote command: ${script}`);
    }),
    spyOn(SshConnection.prototype, "start").mockImplementation(async () => {}),
    spyOn(SshConnection.prototype, "close").mockImplementation(() => {}),
    spyOn(SshConnection.prototype, "connected").mockReturnValue(true),
    spyOn(SshConnection.prototype, "forwardSocket").mockImplementation(async () => socket),
    spyOn(SshConnection.prototype, "closeSocketForward").mockImplementation(async () => {}),
    spyOn(MachineManager.prototype as unknown as { verify(): Promise<unknown> }, "verify").mockImplementation(async () => ({
      endpoint: { url: "http://127.0.0.1:1", token: "fixture-token" },
      identity: { ...descriptor(), managed_remote: false, socket_id: "fixture-socket", herdr: { version: "0.9.5", protocol: 22 } } satisfies BridgeIdentity,
    })),
    spyOn(MachineManager.prototype as unknown as { observe(): Promise<void> }, "observe").mockResolvedValue(undefined),
    spyOn(posixHost, "installBundle").mockImplementation(async () => { throw new Error("must not install a bridge"); }),
    spyOn(posixHost, "start").mockImplementation(async () => { throw new Error("must not start a bridge"); }),
  ];
  cleanups.push(() => { for (const mock of mocks) mock.mockRestore(); });
}

async function connected(a: Pc): Promise<SetupJob> {
  const machines = a.app.context.services.core.machines!;
  return await new Promise<SetupJob>((resolve, reject) => {
    let job: SetupJob | undefined;
    const timeout = setTimeout(() => { off(); reject(new Error(`setup did not settle: ${JSON.stringify(job)}`)); }, 5000);
    const off = machines.subscribe(() => {
      if (job && ["failed", "connected", "cancelled"].includes(job.phase)) { clearTimeout(timeout); off(); resolve(job); }
    });
    job = machines.setup({ destination: "fixture-pc", account_add: true });
  });
}

const sshAdd = (a: Pc, job: SetupJob) => a.local("/api/account/ssh-add", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { job_id: job.id, server_id: job.account_add!.server_id } });

async function pairSsh(options: {
  list?: boolean;
  admit?: boolean;
  hook?: (request: Request, forward: () => Promise<Response>) => Promise<Response>;
  answer?: (request: unknown, said: unknown, ctx: { list: TestList | null; b: Pc }) => unknown;
} = {}) {
  const a = await addingPc({ list: options.list ?? true, hook: options.hook });
  const b = await otherPc(a.pc.account);
  const socket = recorded(b, options.answer ? (req, said) => options.answer!(req, said, { list: a.list, b }) : undefined);
  sshTo(socket.path);
  const job = await connected(a.pc);
  if (options.admit !== false) await listAndAdmit(a.pc.account, job.account_add!);
  return { a, list: a.list!, b, socket, job };
}

function flaky(): { readonly hook: (request: Request, forward: () => Promise<Response>) => Promise<Response>; readonly sent: string[][]; down: boolean } {
  const state = {
    sent: [] as string[][], down: false,
    hook: async (request: Request, forward: () => Promise<Response>): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === "/v2/pc/list/entries") state.sent.push((await request.clone().json() as { entries: string[] }).entries);
      if (state.down && (path === "/v2/pc/list/entries" || path === "/v2/pc/list/log")) throw new TypeError("connection lost");
      return await forward();
    },
  };
  return state;
}

const dropAfterFirstTake = (b: Pc) => {
  let takes = 0;
  return droppy(b, (request) => request.act !== "account_add_take" ? "answer" : ++takes === 1 ? "answer" : "dropped");
};

unixTest("on a list account the adding PC names its list and its own key over SSH, signs the other PC's `pc` entry with the card it took back, and the other PC joins by the list", async () => {
  const { a, list, b, socket, job } = await pairSsh();
  expect(job.phase).toBe("connected");
  const added = await sshAdd(a.pc, job);
  expect([added.status, added.body]).toEqual([200, { account: ACCOUNT, server_id: job.account_add!.server_id, relay: { phase: "online", blocked: null }, list_joined: true }]);
  expect(b.devices.account()).toBe(ACCOUNT);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, pinned_list: list.id, standing: "in" });
  const held = a.pc.account.accountList(ACCOUNT)!;
  const row = held.state.pcs[endpointOf(b)]!;
  expect(row).toMatchObject({ how: "added", removed: null });
  expect(held.state.signers[row.key!]).toMatchObject({ by: a.ownKey, power: "full" });
  const entry = readBody(entryFromText(held.entries.at(-1)!).body);
  expect([entry.kind, entry.signer]).toEqual(["pc", a.ownKey!]);
  expect(socket.seen.map((request) => request.act)).toEqual(["account_add_inspect", "account_add_take", "account_add_take"]);
  for (const take of socket.seen.slice(1)) expect(take).toEqual({ act: "account_add_take", account: ACCOUNT, server_id: job.account_add!.server_id, list: list.id, adder: a.ownKey! });
});

unixTest("an account with no list is added exactly as before: the take names the account alone, and the other PC takes the admission", async () => {
  const a = await addingPc({ list: false });
  const b = await otherPc(a.pc.account);
  const raw = rawRecorded(b);
  sshTo(raw.path);
  const job = await connected(a.pc);
  await listAndAdmit(a.pc.account, job.account_add!);
  const added = await sshAdd(a.pc, job);
  expect([added.status, added.body]).toEqual([200, { account: ACCOUNT, server_id: job.account_add!.server_id, relay: { phase: "online", blocked: null } }]);
  expect(b.devices.account()).toBe(ACCOUNT);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: false });
  expect(raw.lines).toEqual(['{"act":"account_add_inspect"}\n', `{"act":"account_add_take","account":"${ACCOUNT}","server_id":"${job.account_add!.server_id}"}\n`]);
});

unixTest("an Ovis on the other PC from before this cannot be named a list: the add says to update it there, and nothing is signed", async () => {
  const { a, list, b, job } = await pairSsh({ answer: (request, said) => (request as Record<string, unknown>).list !== undefined ? { error: "Unexpected field list" } : said });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const added = await sshAdd(a.pc, job);
  expect([added.status, added.body.error?.code]).toEqual([409, "that_pc_old"]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.devices.account()).toBeNull();
  expect(list.id).toEqual(expect.any(String));
});

unixTest("the other PC already in the list by an entry of this PC's: nothing more is signed, and it joins by the list", async () => {
  const { a, b, job } = await pairSsh();
  expect((await sshAdd(a.pc, job)).status).toBe(200);
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const second = await sshAdd(a.pc, await connected(a.pc));
  expect([second.status, second.body.account]).toEqual([200, ACCOUNT]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
});

unixTest("a PC the window did not list and admit is not placed: the account service asks its own post and an own sign-in's listing, and the forward closes", async () => {
  const { a, b, socket, job } = await pairSsh({ admit: false });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const added = await sshAdd(a.pc, job);
  expect([added.status, added.body.error?.code]).toEqual([409, "list_not_added"]);
  expect(added.body.error?.message).toContain("not_posted");
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.devices.account()).toBeNull();
  expect(socket.seen.map((request) => request.act)).toEqual(["account_add_inspect", "account_add_take"]);
});

unixTest("entries lost on the way and a read-back that fails: the add says it may be in; Add again sends the very request this PC signed, and nothing is signed twice", async () => {
  const service = flaky();
  const { a, b, job } = await pairSsh({ hook: service.hook });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  service.down = true;
  const first = await sshAdd(a.pc, job);
  expect([first.status, first.body.error?.code]).toEqual([409, "take_unanswered"]);
  expect(b.devices.account()).toBeNull();
  service.down = false;
  const second = await sshAdd(a.pc, await connected(a.pc));
  expect([second.status, second.body.account]).toEqual([200, ACCOUNT]);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
  expect(service.sent.length).toBeGreaterThan(1);
  expect(new Set(service.sent.map((entries) => JSON.stringify(entries))).size).toBe(1);
  expect(a.pc.account.accountList(ACCOUNT)!.head.seq).toBe(head.seq + 1);
});

unixTest("a run that stopped after that PC posted and before anything was signed says so, and Add again adds it", async () => {
  let spoil = true;
  const { a, b, job } = await pairSsh({
    answer: (_request, said) => {
      if (!spoil || said === null || typeof said !== "object" || (said as { state?: unknown }).state !== "waiting") return said;
      spoil = false;
      return { ...said, card: "A".repeat(86) };
    },
  });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const first = await sshAdd(a.pc, job);
  expect([first.status, first.body.error?.code]).toEqual([409, "list_not_added"]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  const second = await sshAdd(a.pc, await connected(a.pc));
  expect([second.status, second.body.account]).toEqual([200, ACCOUNT]);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
});

unixTest("a run that stopped after this PC signed and before that PC took its entry says so, and Add again finishes it with nothing more signed", async () => {
  const a = await addingPc({ list: true });
  const b = await otherPc(a.pc.account);
  let first: unknown = null;
  let cut = true;
  const dir = tempDir("ovis-ssh-list-cut-");
  const proxy = openRecoverySocket({ stateDir: dir, handle: async (request) => {
    const asked = request as Record<string, unknown>;
    if (cut && asked.act === "account_add_take" && first !== null) return first;
    const said = await askRecovery(b.stateDir, request);
    if (asked.act === "account_add_take") first = said;
    return said;
  } });
  if ("refused" in proxy) throw new Error(proxy.refused);
  cleanups.push(() => { proxy.stop(); rmSync(dir, { recursive: true, force: true }); });
  sshTo(proxy.path);
  const job = await connected(a.pc);
  await listAndAdmit(a.pc.account, job.account_add!);
  const stopped = await sshAdd(a.pc, job);
  expect([stopped.status, stopped.body.error?.code]).toEqual([409, "list_unbound"]);
  expect(b.devices.account()).toBeNull();
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  expect(a.pc.account.accountList(ACCOUNT)!.state.pcs[endpointOf(b)]).toMatchObject({ removed: null });
  cut = false;
  first = null;
  const finished = await sshAdd(a.pc, await connected(a.pc));
  expect([finished.status, finished.body.account]).toEqual([200, ACCOUNT]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
}, 20_000);

unixTest("a PC the add puts in the list: the answer says it joined the list now; added again, it does not", async () => {
  const { a, job } = await pairSsh();
  expect((await sshAdd(a.pc, job)).body.list_joined).toBe(true);
  const again = await sshAdd(a.pc, await connected(a.pc));
  expect([again.status, again.body.list_joined]).toEqual([200, undefined]);
});

// Review findings & pins (originally review-ssh-p8.test.ts)

unixTest("finding M1: a PC the list removed, which has not read its removal yet, is not said added when the person adds it over SSH again", async () => {
  const { a, list, b, job } = await pairSsh();
  expect((await sshAdd(a.pc, job)).status).toBe(200);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
  list.refresh();
  await list.remove(a.pc.account.accountList(ACCOUNT)!.state.pcs[endpointOf(b)]!.key!);
  await a.pc.app.context.services.accountMailbox.pull();
  await a.pc.app.context.services.accountList!.settled();
  expect(aHolds(a.pc, b)).toBe(false);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
  const second = await sshAdd(a.pc, await connected(a.pc));
  expect(second.status, JSON.stringify(second.body)).not.toBe(200);
});

unixTest("finding M1 (a B that lies): the first take answered `{ account, relay }` is not taken as added while this PC's copy does not hold that PC", async () => {
  const { a, b, job } = await pairSsh({ answer: (request, said) => (request as Record<string, unknown>).list !== undefined ? { account: ACCOUNT, relay: { phase: "online", blocked: null } } : said });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const added = await sshAdd(a.pc, job);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(aHolds(a.pc, b)).toBe(false);
  expect(added.status, JSON.stringify(added.body)).not.toBe(200);
});

unixTest("finding M2a: a lost answer to the first take, for a PC in the account from before its list, is not said added: nothing was signed and that PC follows no list", async () => {
  const a = await addingPc({ list: false });
  const b = await otherPc(a.pc.account);
  await boundBefore(b, a.pc.account);
  await pinToNewList(a.pc);
  const forward = droppy(b, (request) => request.act === "account_add_take" && request.list !== undefined ? "lost" : "answer");
  sshTo(forward.path);
  const job = await connected(a.pc);
  expect(job.account_add!.account).toBe(ACCOUNT);
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const added = await sshAdd(a.pc, job);
  expect(forward.seen.map((seen) => `${seen.request.act} ${seen.fate}`)).toEqual(["account_add_inspect answer", "account_add_take lost"]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: false });
  expect(aHolds(a.pc, b)).toBe(false);
  expect([added.status, added.body.error?.code]).toEqual([409, "take_unanswered"]);
});

unixTest("finding M2b: a take lost after the entry is placed, for a PC in the account from before its list, is not said added while that PC has not taken the list", async () => {
  const a = await addingPc({ list: false });
  const b = await otherPc(a.pc.account);
  await boundBefore(b, a.pc.account);
  await pinToNewList(a.pc);
  sshTo(dropAfterFirstTake(b).path);
  const added = await sshAdd(a.pc, await connected(a.pc));
  expect(pcEntriesFor(a.pc.account, endpointOf(b))).toBe(1);
  expect(aHolds(a.pc, b)).toBe(true);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: false, want: null });
  expect([added.status, added.body.error?.code]).toEqual([409, "list_unbound"]);
});

unixTest("finding L1: a take lost after the entry is placed, for a PC in no account, is not answered `refused` (\"not added, try again\") while that PC's entry is in the list", async () => {
  const a = await addingPc({ list: true });
  const b = await otherPc(a.pc.account);
  sshTo(dropAfterFirstTake(b).path);
  const job = await connected(a.pc);
  await listAndAdmit(a.pc.account, job.account_add!);
  const added = await sshAdd(a.pc, job);
  expect(pcEntriesFor(a.pc.account, endpointOf(b))).toBe(1);
  expect(aHolds(a.pc, b)).toBe(true);
  expect(b.devices.account()).toBeNull();
  expect([added.status, added.body.error?.code]).toEqual([409, "list_unbound"]);
});

unixTest("finding L2: an error a current Ovis there gives with no code is not taken for an Ovis from before lists", async () => {
  const { a, b, job } = await pairSsh();
  writeFileSync(join(b.stateDir, "account-log.json"), "not json", { mode: 0o600 });
  const added = await sshAdd(a.pc, job);
  expect([added.status, added.body.error?.code]).toEqual([409, "that_pc_error"]);
});

unixTest("pin: this PC signs that PC's `pc` entry at the relay key and with the name its own inspect read, never ones that PC's answer names", async () => {
  const elsewhere = bytesToHex(importPublicKey(exportPublicKey(generateKeyPair().publicKey)));
  const { a, b, job } = await pairSsh({
    answer: (request, said) => {
      const answer = said as Record<string, unknown>;
      if ((request as Record<string, unknown>).list === undefined || answer.state !== "waiting") return said;
      return { ...answer, endpoint: elsewhere, label: "Not the inspect's name", server_id: "f".repeat(32), public_key: "nope" };
    },
  });
  const signed: AddedPc[] = [];
  const realAddPc = ListFollow.prototype.addPc;
  ListFollow.prototype.addPc = function (this: ListFollow, pc: AddedPc) { signed.push(pc); return realAddPc.call(this, pc); };
  cleanups.push(() => { ListFollow.prototype.addPc = realAddPc; });
  expect((await sshAdd(a.pc, job)).status).toBe(200);
  expect(signed.map((pc) => [pc.endpoint, pc.label])).toEqual([[bytesToHex(importPublicKey(job.account_add!.public_key)), job.account_add!.label]]);
  expect(pcEntriesFor(a.pc.account, elsewhere)).toBe(0);
  expect(pcEntriesFor(a.pc.account, endpointOf(b))).toBe(1);
});

unixTest("pin: a card of that PC's key for another relay key than the inspect read is not signed: nothing is placed and that PC binds nothing", async () => {
  const other = await listMember();
  const elsewhere = bytesToHex(importPublicKey(exportPublicKey(generateKeyPair().publicKey)));
  const { a, b, job } = await pairSsh({
    answer: async (request, said, { list }) => {
      const answer = said as Record<string, unknown>;
      if ((request as Record<string, unknown>).list === undefined || answer.state !== "waiting") return said;
      return { ...answer, key: other.key, enc: other.enc, card: await signCard({ key: other.key, enc: other.enc, list: list!.id, endpoint: elsewhere, invite: null }, other.keys.privateKey) };
    },
  });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const added = await sshAdd(a.pc, job);
  expect([added.status, added.body.error?.code]).toEqual([409, "list_not_added"]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.devices.account()).toBeNull();
});

unixTest("pin: two Adds of one job at once place one entry, signed once", async () => {
  const { a, b, job } = await pairSsh();
  const [first, second] = await Promise.all([sshAdd(a.pc, job), sshAdd(a.pc, job)]);
  expect([first.status, second.status]).toContain(200);
  expect(pcEntriesFor(a.pc.account, endpointOf(b))).toBe(1);
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, standing: "in" });
});

unixTest("pin: a PC the list removed is not taken for one in it: its card is signed into nothing, and the add says so", async () => {
  let card: { key: string; enc: string; card: string } | null = null;
  const { a, list, b, job } = await pairSsh({
    answer: (request, said) => card !== null && (request as Record<string, unknown>).list !== undefined ? { state: "waiting", standing: "waiting", ...card } : said,
  });
  expect((await sshAdd(a.pc, job)).status).toBe(200);
  list.refresh();
  await list.remove(a.pc.account.accountList(ACCOUNT)!.state.pcs[endpointOf(b)]!.key!);
  await a.pc.app.context.services.accountMailbox.pull();
  await a.pc.app.context.services.accountList!.settled();
  expect(aHolds(a.pc, b)).toBe(false);
  card = (await b.app.context.services.accountList!.cardFor(list.id))!;
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const second = await sshAdd(a.pc, await connected(a.pc));
  expect([second.status, second.body.error?.code]).toEqual([409, "list_not_added"]);
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
});

unixTest("pin: an account service that refuses every placement head_moved gets nothing said added: nothing is placed, that PC binds nothing and its relay stays off", async () => {
  const { a, list, b, socket, job } = await pairSsh();
  a.pc.account.tamperList(list.id, { headMoved: true });
  const head = a.pc.account.accountList(ACCOUNT)!.head;
  const added = await sshAdd(a.pc, job);
  expect(added.status).toBe(409);
  expect(["take_unanswered", "list_not_added"]).toContain(added.body.error?.code ?? "");
  expect(a.pc.account.accountList(ACCOUNT)!.head).toEqual(head);
  expect(b.devices.account()).toBeNull();
  expect(b.app.context.services.relay.status().phase).toBe("off");
  expect(socket.seen.map((request) => request.act)).toEqual(["account_add_inspect", "account_add_take"]);
});

unixTest("pin: a PC that follows another list of its account takes no entry by a take that names this one, and posts nothing for it", async () => {
  const { a, list, b, job } = await pairSsh();
  expect((await sshAdd(a.pc, job)).status).toBe(200);
  const taken = await askRecovery(b.stateDir, { act: "account_add_take", account: ACCOUNT, server_id: b.app.context.services.relay.currentIdentity()!.server_id, list: "e".repeat(64), adder: list.first.key });
  expect(taken).toMatchObject({ code: "pinned" });
  expect(b.app.context.services.accountList!.status()).toMatchObject({ pinned: true, pinned_list: list.id });
});
