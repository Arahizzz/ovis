import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HealthAuth } from "../shared/protocol.ts";
import type { TailnetNodesAnswer } from "../shared/tailnet-nodes.ts";
import { exportAccountKey, newRecordId, signSafetyRecord, type BlockRecord } from "../shared/account-records.ts";
import { DeviceJournal } from "./account/device-journal.ts";
import { PcAccountState } from "./account/pc-binding.ts";
import { RemovalEvidence } from "./account/removal-evidence.ts";
import { SafetyLog } from "./account/safety-log.ts";
import { bounded } from "./relay/test-helpers.ts";
import { DeviceStore } from "./devices.ts";
import { MachineManager } from "./machines.ts";
import { createServer } from "./index.ts";
import { privateStateFs } from "./private-state.ts";
import { tempTracker } from "./server-test-helpers.ts";
import { handleTailnetNodeRequest, mergeTailnetNodes, TAILNET_NODES_FILE, tailnetNodeGate, TailnetNodes } from "./tailnet-nodes.ts";
import { parseWhois, TailnetIdentitySource } from "./tailscale.ts";

const OWNER = "owner@example.com";
const PHONE = "100.64.0.9", TABLET = "100.64.0.10", LAPTOP = "100.64.0.11", TAGGED = "100.64.0.12";
const PHONE_ID = "nPhone1CNTRL", TABLET_ID = "nTablet2CNTRL";
const STATUS = JSON.stringify({ BackendState: "Running", Self: { DNSName: "pc.example.ts.net.", UserID: 7, TailscaleIPs: ["100.100.100.100"] }, User: { "7": { LoginName: OWNER } } });
const NODES: Record<string, { id: string; name: string; login: string }> = {
  [PHONE]: { id: PHONE_ID, name: "pixel", login: OWNER },
  [TABLET]: { id: TABLET_ID, name: "ipad", login: OWNER },
  [LAPTOP]: { id: "nLaptop3CNTRL", name: "laptop", login: OWNER },
  [TAGGED]: { id: "nTagged4CNTRL", name: "tagged-phone", login: "tagged-devices" },
};
const whoisJson = (address: string) => {
  const n = NODES[address];
  return n === undefined ? null : JSON.stringify({ Node: { StableID: n.id, ComputedName: n.name, Name: `${n.name}.example.ts.net.` }, UserProfile: { LoginName: n.login } });
};
const guard = { "content-type": "application/json", "x-herdr-machine": "1" };
type Over = (address: string, extra?: Record<string, string>) => Record<string, string>;
const over: Over = (address, extra = {}) => ({ "x-forwarded-for": address, "tailscale-user-login": OWNER, ...extra });
const tagged: Over = (address, extra = {}) => ({ "x-forwarded-for": address, ...extra });
const BLOCKED = { authenticated: false, reason: "tailnet_blocked" }, ALLOWED = { authenticated: true, via: "tailscale" };

const dirs = tempTracker("ovis-tailnet-");
const servers: { stop: () => void }[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(); dirs.cleanup(); });
const stateDir = (name: string) => dirs.make(`ovis-tailnet-${name}-`);
const tailnetEntries = (journal: DeviceJournal) => journal.entries().filter((e) => e.kind === "tailnet");
const awaitClose = (ws: WebSocket) => new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve, { once: true }));

function start(dir: string) {
  const server = createServer({ port: 0, stateDir: dir, tailscaleOwner: OWNER, tailnet: new TailnetIdentitySource(async () => STATUS, async (a) => whoisJson(a)) });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const auth = async (headers: Record<string, string> = {}) => ((await (await fetch(`${base}/api/health?scope=bridge`, { headers })).json()) as { auth: HealthAuth }).auth;
  const nodes = (headers: Record<string, string> = {}) => fetch(`${base}/api/devices/tailnet-nodes`, { headers });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { method: "POST", headers: { ...guard, ...headers }, body: JSON.stringify(body) });
  const pair = async (address: string, via = over) => {
    const { code } = (await (await post("/api/devices/pair/start", {})).json()) as { code: string };
    const { token } = (await (await fetch(`${base}/api/devices/pair`, { method: "POST", headers: { ...guard, accept: "application/json" }, body: JSON.stringify({ code, label: "Phone" }) })).json()) as { token: string };
    const credential = { authorization: `Device ${token}` };
    expect(await auth(via(address, credential))).toMatchObject({ authenticated: true, via: "device" });
    const { devices } = (await (await fetch(`${base}/api/devices`)).json()) as { devices: { id: string }[] };
    return { id: devices.at(-1)!.id, credential };
  };
  const del = (id: string) => fetch(`${base}/api/devices/${id}`, { method: "DELETE", headers: guard });
  const openWs = async (path: string, address: string) => {
    expect(await auth(over(address))).toMatchObject(ALLOWED);
    const ws = new WebSocket(`${base.replace("http", "ws")}${path}`, { headers: over(address) } as unknown as string[]);
    await bounded(new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("close", reject, { once: true }); }), 5000);
    return ws;
  };
  return { server, base, auth, nodes, post, pair, del, openWs };
}

function openAccountStore(dir: string) {
  const log = SafetyLog.open(dir), journal = DeviceJournal.open(dir, () => log.ensureFile());
  const store = new DeviceStore(dir, null, null, { safety: log, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, log), journal });
  const nodes = new TailnetNodes(dir);
  store.attachTailnetNodes(nodes);
  return { store, nodes, journal };
}

async function addAccountMember(store: DeviceStore) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const spki = await exportAccountKey(keys.publicKey);
  const id = store.pairRelay(store.startPairing().code, "Phone", spki)!.device.id;
  store.linkAccountKey(id, spki, spki, "acct_1");
  return { keys, spki, id };
}

const makeBlock = (signer: Awaited<ReturnType<typeof addAccountMember>>, target: Awaited<ReturnType<typeof addAccountMember>>) =>
  signSafetyRecord({ v: 1, kind: "block", account: "acct_1", target: target.spki, target_no: 9, signer_no: 1, signer: signer.spki, signed_at: new Date().toISOString(), nonce: newRecordId() }, signer.keys.privateKey) as Promise<BlockRecord>;

const gateTailscale = (nodes: TailnetNodes, store: DeviceStore, address: string) =>
  tailnetNodeGate({ level: "full", via: "tailscale", role: "drive", login: OWNER }, { address, owner: OWNER, nodes, rows: store, whois: async (at) => parseWhois(whoisJson(at)) }).then(({ access }) => access);

async function withFailingTailnetWrite<T>(fn: () => Promise<T>): Promise<T> {
  const rename = privateStateFs.renameSync;
  const spy = spyOn(privateStateFs, "renameSync").mockImplementation(((from: string, to: string) => {
    if (String(to).endsWith(TAILNET_NODES_FILE)) throw new Error("simulated EIO");
    return rename(from, to);
  }) as typeof rename);
  try { return await fn(); } finally { spy.mockRestore(); }
}

describe("owner decision #13: a device removed on the PC stays out over Tailscale", () => {
  it("keeps a removed row's node out, asks this PC's own window, and Allow lets it in again; another node is in as today", async () => {
    const dir = stateDir("remove"), pc = start(dir), phone = await pc.pair(PHONE);
    expect(JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")).devices[0].tailnet_nodes).toEqual([PHONE_ID]);
    expect((await pc.del(phone.id)).status).toBe(204);
    expect(await pc.auth(over(PHONE))).toMatchObject(BLOCKED);
    expect((await fetch(`${pc.base}/api/session`, { headers: over(PHONE) })).status).toBe(401);
    const card = (await (await pc.nodes()).json()) as TailnetNodesAnswer;
    expect(card.pending).toMatchObject({ id: PHONE_ID, hostname: "pixel", login: OWNER });
    expect(card.nodes.find((n) => n.id === PHONE_ID)).toMatchObject({ blocked: true, rows: [] });
    expect(await pc.auth(over(TABLET))).toMatchObject(ALLOWED);
    expect((await pc.nodes(over(TABLET))).status).toBe(403);
    const fromTablet = await pc.post("/api/devices/tailnet-nodes/answer", { id: PHONE_ID, decision: "allow" }, over(TABLET));
    expect([fromTablet.status, ((await fromTablet.json()) as { error: { code: string } }).error.code]).toEqual([403, "local_required"]);
    expect(await pc.auth(over(PHONE))).toMatchObject(BLOCKED);
    expect((await pc.post("/api/devices/tailnet-nodes/answer", { id: PHONE_ID, decision: "allow" })).status).toBe(200);
    expect(await pc.auth(over(PHONE))).toMatchObject(ALLOWED);
  });

  it("Decline keeps the node out, and the block survives a restart", async () => {
    const dir = stateDir("restart"), first = start(dir), phone = await first.pair(PHONE);
    expect((await first.del(phone.id)).status).toBe(204);
    expect(await first.auth(over(PHONE))).toMatchObject(BLOCKED);
    expect((await first.post("/api/devices/tailnet-nodes/answer", { id: PHONE_ID, decision: "decline" })).status).toBe(200);
    expect(await first.auth(over(PHONE))).toMatchObject(BLOCKED);
    first.server.stop();
    const again = start(dir);
    expect([await again.auth(over(PHONE)), await again.auth(over(TABLET))]).toMatchObject([BLOCKED, ALLOWED]);
  });

  it("Revoke all keeps every node seen so far out; a node never seen gets in as before", async () => {
    const pc = start(stateDir("revoke-all"));
    await pc.pair(PHONE);
    expect(await pc.auth(over(TABLET))).toMatchObject(ALLOWED);
    expect((await pc.post("/api/devices/revoke-all", {})).status).toBe(200);
    expect([await pc.auth(over(PHONE)), await pc.auth(over(TABLET)), await pc.auth(over(LAPTOP))]).toMatchObject([BLOCKED, BLOCKED, ALLOWED]);
  });

  it("closes a live tailnet socket the moment its node is blocked from the dialog, and no other node's", async () => {
    const pc = start(stateDir("live")), tablet = await pc.openWs("/ws", TABLET), laptop = await pc.openWs("/ws", LAPTOP);
    const closed = awaitClose(tablet);
    try {
      expect((await pc.post("/api/devices/tailnet-nodes/block", { ids: [TABLET_ID] })).status).toBe(200);
      const event = await bounded(closed, 5000);
      expect([event.code, event.reason, laptop.readyState]).toEqual([1008, "Device access revoked", WebSocket.OPEN]);
    } finally { tablet.close(); laptop.close(); }
  });

  it("closes a live watch of another PC's browser the moment its node is blocked, as /ws", async () => {
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, inst) => (inst.upgrade(r) ? undefined : new Response(null, { status: 426 })), websocket: { message() {} } });
    const endpoint = spyOn(MachineManager.prototype, "endpoint").mockImplementation((id) => (id === "remote" ? { url: `http://127.0.0.1:${other.port}`, token: "remote" } : undefined));
    const pc = start(stateDir("live-watch"));
    try {
      const watch = await pc.openWs("/api/machines/remote/browser/live?tab=T1", TABLET), closed = awaitClose(watch);
      expect((await pc.post("/api/devices/tailnet-nodes/block", { ids: [TABLET_ID] })).status).toBe(200);
      const event = await bounded(closed, 5000);
      expect([event.code, event.reason]).toEqual([1008, "Device access revoked"]);
    } finally { endpoint.mockRestore(); other.stop(true); }
  });

  it.each([["by the owner's login", over, PHONE], ["tagged", tagged, TAGGED]] as const)(
    "pairing a removed device again with a code lets its node (%s) back in, journalled as an Allow (#5022)",
    async (_, via, address) => {
      const dir = stateDir("repair"), pc = start(dir), id = NODES[address]!.id;
      const removed = await pc.pair(address, via), earlier = await pc.pair(address, via);
      expect((await pc.del(removed.id)).status).toBe(204);
      expect(await pc.auth(via(address, earlier.credential))).toMatchObject(BLOCKED);
      expect((await fetch(`${pc.base}/ws`, { headers: via(address, earlier.credential) })).status).toBe(401);
      expect(((await (await pc.nodes()).json()) as TailnetNodesAnswer).pending).toMatchObject({ id });
      const again = await pc.pair(address, via);
      const socket = new WebSocket(`${pc.base.replace("http", "ws")}/ws`, { headers: via(address, again.credential) } as unknown as string[]);
      try {
        expect(await bounded(new Promise<string>((resolve) => {
          socket.addEventListener("message", () => resolve("message"), { once: true });
          socket.addEventListener("close", (e) => resolve(`closed ${e.code}`), { once: true });
        }), 5000)).toBe("message");
      } finally { socket.close(); }
      const view = (await (await pc.nodes()).json()) as TailnetNodesAnswer;
      expect([view.pending, view.nodes.find((n) => n.id === id)?.blocked]).toEqual([null, false]);
      expect(await pc.auth(via(address, earlier.credential))).toMatchObject({ authenticated: true, via: "device" });
      expect(tailnetEntries(DeviceJournal.open(dir)).map(({ how, row }) => [how, row])).toEqual([["block", removed.id], ["allow", null]]);
    },
  );

  it("the removal dialog blocks a node that never had a row, and only a node this PC has seen", async () => {
    const pc = start(stateDir("dialog"));
    expect(await pc.auth(over(TABLET))).toMatchObject(ALLOWED);
    expect((await pc.post("/api/devices/tailnet-nodes/block", { ids: ["nUnknown9CNTRL"] })).status).toBe(404);
    expect((await pc.post("/api/devices/tailnet-nodes/block", { ids: [TABLET_ID] }, over(LAPTOP))).status).toBe(403);
    expect((await pc.post("/api/devices/tailnet-nodes/block", { ids: [TABLET_ID] })).status).toBe(200);
    expect(await pc.auth(over(TABLET))).toMatchObject(BLOCKED);
  });
});

describe("the tailnet node list", () => {
  const view = (nodes: TailnetNodes) => nodes.list(() => []).map(({ id, blocked }) => [id, blocked]);

  it("refuses an Allow while the lock stands, and any request from a window that is not this PC's own", async () => {
    const nodes = new TailnetNodes(stateDir("guards")), allowed: string[] = [];
    nodes.block([{ id: PHONE_ID, hostname: "pixel" }]);
    nodes.ask({ id: PHONE_ID, hostname: "pixel", login: OWNER });
    const rows = { noteTailnetNode() {}, tailnetRowsOf: () => [], keepOutTailnetNodes: () => [], allowTailnetNode: (id: string) => { allowed.push(id); nodes.allow(id); } };
    const answer = (input: { ownWindow: boolean; locked: boolean }) => handleTailnetNodeRequest(
      new Request("http://127.0.0.1/api/devices/tailnet-nodes/answer", { method: "POST", headers: guard, body: JSON.stringify({ id: PHONE_ID, decision: "allow" }) }),
      "/api/devices/tailnet-nodes/answer", { nodes, rows, ...input },
    );
    expect([(await answer({ ownWindow: true, locked: true })).status, (await answer({ ownWindow: false, locked: false })).status, allowed]).toEqual([423, 403, []]);
    expect([(await answer({ ownWindow: true, locked: false })).status, allowed]).toEqual([200, [PHONE_ID]]);
  });

  it("asks about one node at a time", () => {
    const nodes = new TailnetNodes(stateDir("one"));
    nodes.block([{ id: PHONE_ID }, { id: TABLET_ID }]);
    nodes.ask({ id: PHONE_ID, hostname: "pixel", login: OWNER });
    nodes.ask({ id: TABLET_ID, hostname: "ipad", login: OWNER });
    expect(nodes.prompt()?.id).toBe(PHONE_ID);
  });

  it("merges a sibling folder like a tombstone: a block in either stands, unless an Allow came after it", () => {
    const [a, b] = [stateDir("merge-a"), stateDir("merge-b")];
    let at = Date.parse("2026-11-01T00:00:00Z"); const clock = () => at;
    new TailnetNodes(a, null, clock).block([{ id: PHONE_ID }]);
    at += 60_000; const sibling = new TailnetNodes(b, null, clock); sibling.block([{ id: TABLET_ID }, { id: PHONE_ID }]);
    at += 60_000; sibling.allow(PHONE_ID);
    expect(mergeTailnetNodes(a, b)).toBeNull();
    for (const dir of [a, b]) expect(view(new TailnetNodes(dir)).sort()).toEqual([[PHONE_ID, false], [TABLET_ID, true]]);
  });

  it("keeps every node out while its file cannot be read", () => {
    const dir = stateDir("bad");
    writeFileSync(join(dir, TAILNET_NODES_FILE), "not json", { mode: 0o600 });
    const nodes = new TailnetNodes(dir);
    expect([nodes.problem !== null, nodes.isBlocked("nAnything1CNTRL")]).toEqual([true, true]);
  });

  it("names a node by its StableID from tailscale whois, and nothing that is not one", () => {
    expect(parseWhois(whoisJson(PHONE))).toEqual({ id: PHONE_ID, hostname: "pixel", login: OWNER });
    expect([parseWhois(JSON.stringify({ Node: { StableID: "../x" } })), parseWhois(null)]).toEqual([null, null]);
  });

  it.each(["not_me", "remove"] as const)("an account record's drop keeps the row's node out: %s", async (how) => {
    const { store, nodes, journal } = openAccountStore(stateDir(`record-${how}`));
    const signer = await addAccountMember(store), target = await addAccountMember(store);
    store.noteTailnetNode(target.id, PHONE_ID);
    const ended: string[] = [];
    nodes.onBlocked(PHONE_ID, () => ended.push(how));
    if (how === "not_me") expect(await store.applyBlock(await makeBlock(signer, target), "session")).toMatchObject({ outcome: "applied" });
    else expect(store.removeAccountKey(target.spki, "acct_1", { id: newRecordId(), issuedAt: new Date().toISOString(), by: { device_id: signer.id, label: "Phone" } })).toBe(true);
    expect([store.has(target.id), await gateTailscale(nodes, store, PHONE), ended, tailnetEntries(journal).map(({ how: w, row }) => [w, row])])
      .toEqual([false, { level: "none", reason: "tailnet_blocked" }, [how], [["block", target.id]]]);
  });

  it("Not me with the node-list write failing still keeps the node out after a restart; a later Allow stands", async () => {
    const dir = stateDir("record-restart"), first = openAccountStore(dir);
    const signer = await addAccountMember(first.store), target = await addAccountMember(first.store);
    first.store.noteTailnetNode(target.id, PHONE_ID);
    const record = await makeBlock(signer, target);
    expect(await withFailingTailnetWrite(() => first.store.applyBlock(record, "session"))).toMatchObject({ outcome: "applied" });
    expect([first.store.has(target.id), first.nodes.problem !== null, await gateTailscale(first.nodes, first.store, PHONE)]).toEqual([false, true, { level: "none", reason: "tailnet_blocked" }]);
    const restarted = openAccountStore(dir);
    expect([restarted.nodes.problem, await gateTailscale(restarted.nodes, restarted.store, PHONE), (await gateTailscale(restarted.nodes, restarted.store, TABLET)).level]).toEqual([null, { level: "none", reason: "tailnet_blocked" }, "full"]);
    restarted.store.allowTailnetNode(PHONE_ID);
    const again = openAccountStore(dir);
    expect((await gateTailscale(again.nodes, again.store, PHONE)).level).toBe("full");
  });

  it("a row paired after the block lifts it only while no lock stands, its times parse, and the Allow is written", async () => {
    const setup = (name: string) => {
      const dir = stateDir(name), store = new DeviceStore(dir, null, null, { journal: DeviceJournal.open(dir) }), nodes = new TailnetNodes(dir);
      store.attachTailnetNodes(nodes); nodes.block([{ id: PHONE_ID, hostname: "pixel" }]);
      return { dir, store, nodes, row: store.match(store.pair(store.startPairing().code, "Phone", "drive", Date.now(), [], false)!.token)! };
    };
    const gate = (i: ReturnType<typeof setup>, extra: { locked?: () => boolean; whois?: () => Promise<{ id: string; hostname: string; login: string | null } | null> } = {}) =>
      tailnetNodeGate({ level: "full", via: "device", role: "drive", device: i.row }, { address: PHONE, owner: OWNER, nodes: i.nodes, rows: i.store, whois: async (at) => parseWhois(whoisJson(at)), ...extra }).then(({ access }) => access.level);

    const locking = setup("repair-lock");
    let locked = false; const lookup = Promise.withResolvers<null>();
    const pending = gate(locking, { locked: () => locked, whois: () => lookup.promise.then(() => parseWhois(whoisJson(PHONE))) });
    locked = true; lookup.resolve(null);
    expect([await pending, locking.nodes.isBlocked(PHONE_ID), locking.nodes.prompt()?.id]).toEqual(["none", true, PHONE_ID]);
    locked = false;
    expect([await gate(locking, { locked: () => locked }), locking.nodes.isBlocked(PHONE_ID)]).toEqual(["full", false]);

    const garbled = setup("repair-garbled"), file = join(garbled.dir, TAILNET_NODES_FILE);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { nodes: { changed_at: string }[] };
    saved.nodes[0]!.changed_at = "not a time";
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const reread = new TailnetNodes(garbled.dir); garbled.store.attachTailnetNodes(reread);
    expect([await gate({ ...garbled, nodes: reread }), reread.isBlocked(PHONE_ID)]).toEqual(["none", true]);

    const failing = setup("repair-write");
    expect([await withFailingTailnetWrite(() => gate(failing)), failing.nodes.isBlocked(PHONE_ID), failing.nodes.prompt()?.id]).toEqual(["none", true, PHONE_ID]);
  });

  it("journals a removal's block before the row goes, and an Allow", () => {
    const dir = stateDir("journal"), journal = DeviceJournal.open(dir), store = new DeviceStore(dir, null, null, { journal }), nodes = new TailnetNodes(dir);
    store.attachTailnetNodes(nodes);
    const row = store.match(store.pair(store.startPairing().code, "Phone", "drive", Date.now(), [], false)!.token)!;
    store.noteTailnetNode(row.id, PHONE_ID);
    expect([store.revoke(row.id), nodes.isBlocked(PHONE_ID)]).toEqual([true, true]);
    store.allowTailnetNode(PHONE_ID);
    expect(tailnetEntries(journal).map(({ how, row: subject, label }) => [how, subject, label])).toEqual([["block", row.id, `${PHONE_ID} · ${PHONE_ID}`], ["allow", null, `${PHONE_ID} · ${PHONE_ID}`]]);
  });
});
