import { describe, expect, it, spyOn } from "bun:test";
import { paneStorageId } from "../../shared/machines.ts";
import type { PendingMessage, ServerMessage } from "../../shared/protocol.ts";
import { greetingMemory } from "./greeting.ts";
import { MachineSession, MachineSessionRegistry } from "./machineSession.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { pasteFolder } from "./pasteFolders.ts";
import { PendingMessageStore, pendingMessages } from "./pendingMessages.ts";
import { currentWaitingSends, forgetWaitingSends, observeWaitingClock, settleWaitingSends, waitingKey } from "./sentWaiting.ts";
import { memoryStorage, withGlobals } from "./test-helpers.ts";
import type { HerdrSocket } from "./ws.ts";

type FeaturesFrame = Extract<ServerMessage, { type: "features" }>;
type PendingFrame = Extract<ServerMessage, { type: "pending-messages" }>;

class FakeSocket {
  connected = false;
  connects = 0;
  closes = 0;
  private readonly handlers = new Set<(message: ServerMessage) => void>();
  private readonly disconnects = new Set<() => void>();
  private trusted: (frame: FeaturesFrame) => boolean = () => false;
  on(handler: (message: ServerMessage) => void): () => void { this.handlers.add(handler); return () => { this.handlers.delete(handler); }; }
  onDisconnect(handler: () => void): () => void { this.disconnects.add(handler); return () => { this.disconnects.delete(handler); }; }
  connect(): void { this.connects++; this.connected = true; }
  close(): void { this.closes++; this.connected = false; this.handlers.clear(); this.disconnects.clear(); }
  trustFeatures(check: (frame: FeaturesFrame) => boolean): void { this.trusted = check; }
  trusts(frame: FeaturesFrame): boolean { return this.trusted(frame); }
  receive(message: ServerMessage): void { for (const handler of this.handlers) handler(message); }
  disconnect(): void { this.connected = false; for (const handler of this.disconnects) handler(); }
}

const BARE = { version: "test", protocol: 22, workspaces: [], tabs: [], panes: [], agents: [], layouts: [] };
const snapshot: ServerMessage = { type: "snapshot", features: ["submit", "pending-input"], snapshot: BARE };
const named = (herdr_lifetime: string, extra: Record<string, unknown> = {}): ServerMessage =>
  ({ type: "snapshot", features: ["submit", "pending-input"], snapshot: { ...BARE, herdr_lifetime }, ...extra }) as ServerMessage;
const featuresOf = (connection: string, extra: Partial<FeaturesFrame> = {}): FeaturesFrame =>
  ({ type: "features", features: ["pending-input"], connection, ...extra });
const pendingOf = (extra: Partial<PendingFrame> = {}): PendingFrame =>
  ({ type: "pending-messages", pane_id: "w1:p1", messages: [], ...extra });
const heldOf = (id: string, ms = 60_000, now = Date.now(), until = now + ms): PendingFrame =>
  pendingOf({ held: [id], held_ms: { [id]: ms }, held_until: { [id]: until }, server_time: now });
const message = (id: string, state: PendingMessage["state"] = "queued"): PendingMessage =>
  ({ id, request_id: 1, text: "review this next", state, created_at: "2026-10-11T00:00:00Z" });
const userMsg = (text: string, at: number) =>
  ({ role: "user" as const, ts: new Date(at).toISOString(), parts: [{ kind: "text" as const, text }] });

function setup(machineId = "local", sharedStore?: PendingMessageStore) {
  const port = memoryStorage();
  const store = sharedStore ?? new PendingMessageStore(() => port);
  const socket = new FakeSocket();
  const session = new MachineSession(machineId, { socket: socket as unknown as HerdrSocket, pendingStore: store });
  return { session, socket, store, port, owner: paneStorageId(machineId, "w1:p1") };
}
const start = (session: MachineSession, socket: FakeSocket) => { session.connect(); socket.receive(snapshot); };
const withStorage = (run: () => void) => withGlobals({ window: { localStorage: memoryStorage() } }, run);
function withWaiting(machineId: string, initialNow: number | null, run: (ctx: ReturnType<typeof setup> & { key: string; setNow: (t: number) => void }) => void) {
  const ctx = setup(machineId);
  const key = waitingKey(machineId, "w1:p1");
  let now = initialNow ?? Date.now();
  const clock = initialNow === null ? null : spyOn(Date, "now").mockImplementation(() => now);
  try { run({ ...ctx, key, setNow: (t) => { now = t; } }); } finally { clock?.mockRestore(); forgetWaitingSends(key); ctx.session.close(); }
}

describe("PC connection ownership", () => {
  it("recovers a queued draft's lost acceptance as a copy, never as the new socket's input", () => {
    const { session, socket, store, owner } = setup("retry-queue");
    start(session, socket);
    session.acceptPending("w1:p1", message("before-disconnect"), session.epoch, true);
    expect(store.read(owner)).toMatchObject([{ id: "before-disconnect", serverOwned: false, state: "uncertain" }]);
    socket.receive(heldOf("before-disconnect"));
    expect(store.read(owner)).toMatchObject([{ id: "before-disconnect", serverOwned: false, state: "held" }]);
    session.close();
  });

  it("keeps the upload folder each PC's features frame names, and forgets it when one names none (#2771)", () => {
    const { session, socket } = setup("paste-folder-pc");
    session.connect();
    socket.receive(featuresOf("c1", { paste_dir: "/tmp/shots.png backup" }));
    expect([pasteFolder("paste-folder-pc"), pasteFolder("local")]).toEqual(["/tmp/shots.png backup", undefined]);
    socket.receive(featuresOf("c2"));
    expect(pasteFolder("paste-folder-pc")).toBeUndefined();
    socket.receive(featuresOf("c3", { paste_dir: "/tmp/shots.png backup" }));
    socket.disconnect();
    expect(pasteFolder("paste-folder-pc")).toBeUndefined();
    socket.receive(featuresOf("c4", { paste_dir: "/tmp/shots.png backup" }));
    session.close();
    expect(pasteFolder("paste-folder-pc")).toBeUndefined();
  });

  it.each(["sent", "discarded", "held"] as const)("settles a reloaded copy after the snapshot proves an early resumed %s receipt's lifetime", (outcome) => {
    const { session, socket, store, owner } = setup(`reload-receipt-${outcome}`);
    store.accept(owner, message("saved"), null);
    session.connect();
    socket.receive(featuresOf("reload", { herdr_lifetime: "reload-herdr" }));
    expect(session.scope).toBeNull();
    socket.receive(outcome === "held" ? heldOf("saved") : pendingOf({ removed: [{ id: "saved", outcome, resumed: true }] }));
    expect(store.read(owner)).toMatchObject([{ id: "saved", state: "uncertain", serverOwned: false }]);
    socket.receive(named("reload-herdr"));
    expect(store.read(owner)).toMatchObject(outcome === "held" ? [{ id: "saved", state: "held", serverOwned: false }] : []);
    session.close();
  });

  it("keeps one PC's proven held copy held when another PC's connection drops", () => {
    const a = setup("pc-a"), b = setup("pc-b", a.store), store = a.store;
    const connect = ({ session, socket }: typeof a, lifetime: string) => {
      session.connect();
      socket.receive(featuresOf(lifetime, { herdr_lifetime: lifetime, server_time: Date.now() }));
      socket.receive(named(lifetime));
    };
    connect(a, "herdr-a"); connect(b, "herdr-b");
    a.session.acceptPending("w1:p1", message("on-a"), a.session.epoch);
    b.session.acceptPending("w1:p1", message("on-b"), b.session.epoch);
    b.socket.disconnect(); connect(b, "herdr-b");
    b.socket.receive(heldOf("on-b"));
    expect(store.read(b.owner)).toMatchObject([{ id: "on-b", state: "held" }]);
    a.socket.disconnect();
    expect(store.read(a.owner)).toMatchObject([{ id: "on-a", state: "uncertain" }]);
    expect(store.read(b.owner)).toMatchObject([{ id: "on-b", state: "held" }]);
    b.socket.disconnect();
    expect(store.read(b.owner)).toMatchObject([{ id: "on-b", state: "uncertain" }]);
    a.session.close(); b.session.close();
  });

  it("holds a resumed copy only until the bridge's end, whichever frame came late, and never past a later disconnect", () => {
    let now = Date.parse("2026-11-08T00:00:00Z");
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { session, socket, store, owner } = setup("held-clock");
      const reconnect = (conn: string, serverTime: number) => {
        socket.disconnect(); session.connect();
        socket.receive(featuresOf(conn, { herdr_lifetime: "clock-herdr", server_time: serverTime }));
        socket.receive(named("clock-herdr"));
      };
      store.accept(owner, message("saved"), null);
      const bridgeEnd = now + 10 * 60 * 1000;
      session.connect();
      const featuresSent = now;
      now += 60_000;
      socket.receive(featuresOf("c1", { herdr_lifetime: "clock-herdr", server_time: featuresSent }));
      socket.receive(named("clock-herdr"));
      now = bridgeEnd - 10_000;
      socket.receive(heldOf("saved", 10_000, now, bridgeEnd));
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "held" }]);
      now = bridgeEnd + 1;
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "uncertain" }]);
      socket.receive(heldOf("saved", 5_000, bridgeEnd - 5_000, bridgeEnd));
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "uncertain" }]);
      now += 1_000;
      socket.receive(heldOf("saved", 60_000, now));
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "held" }]);
      socket.disconnect();
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "uncertain" }]);
      reconnect("c2", now);
      socket.receive(pendingOf());
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "uncertain" }]);
      reconnect("c3", now + 10 * 60 * 1000);
      reconnect("c4", now);
      socket.receive(heldOf("saved", 60_000, now));
      expect(store.read(owner)).toMatchObject([{ id: "saved", state: "held" }]);
      session.close();
    } finally { clock.mockRestore(); }
  });

  it("settles durable reload state only after the lifetime fence exposes that herdr's storage", () => {
    withStorage(() => {
      const { session, socket, owner } = setup("durable-reload", pendingMessages);
      window.localStorage.setItem(`ovis:pane-lifetime:${session.machineId}`, "durable-herdr");
      window.localStorage.setItem(`ovis:pending:${owner}`, JSON.stringify({ version: 1, messages: [message("saved")] }));
      session.connect();
      socket.receive(featuresOf("reload", { herdr_lifetime: "durable-herdr" }));
      socket.receive(pendingOf({ removed: [{ id: "saved", outcome: "sent", resumed: true }] }));
      expect(window.localStorage.getItem(`ovis:pending:${owner}`)).not.toBeNull();
      socket.receive(named("durable-herdr"));
      expect(pendingMessages.read(owner)).toEqual([]);
      expect(window.localStorage.getItem(`ovis:pending:${owner}`)).toBeNull();
      session.close();
    });
  });

  it.each(["different lifetime", "no lifetime", "disconnected", "ordinary receipt"] as const)("does not settle an early receipt with %s", (scenario) => {
    const { session, socket, store, owner } = setup(`reload-reject-${scenario}`);
    store.accept(owner, message("saved"), null);
    session.connect();
    socket.receive(featuresOf("reload", { herdr_lifetime: "early-herdr" }));
    socket.receive(pendingOf({ removed: [{ id: "saved", outcome: "sent", ...(scenario === "ordinary receipt" ? {} : { resumed: true }) }] }));
    if (scenario === "disconnected") { socket.disconnect(); session.connect(); }
    socket.receive(scenario === "no lifetime" ? snapshot : named(scenario === "different lifetime" ? "other-herdr" : "early-herdr"));
    expect(store.read(owner)).toMatchObject([{ id: "saved", serverOwned: false }]);
    socket.receive(named("early-herdr"));
    expect(store.read(owner)).toHaveLength(1);
    session.close();
  });

  it("bounds early resumed receipts and keeps only resumed removals from a mixed frame", () => {
    const { session, socket, store, owner } = setup("reload-bounded");
    for (const id of ["oldest", "latest", "ordinary"]) store.accept(owner, message(id), null);
    session.connect();
    socket.receive(featuresOf("reload", { herdr_lifetime: "bounded-herdr" }));
    for (let i = 0; i < 129; i++) {
      socket.receive(pendingOf({
        messages: [message("live")],
        removed: [{ id: i === 0 ? "oldest" : "latest", outcome: "sent", resumed: true }, { id: "ordinary", outcome: "sent" }],
      }));
    }
    socket.receive(named("bounded-herdr"));
    expect(store.read(owner).map(({ id }) => id)).toEqual(["oldest", "ordinary"]);
    session.close();
  });

  it("knows the PC's id for the open connection from its snapshot, and none once it drops", () => {
    const { session, socket } = setup();
    expect(session.connection).toBeNull();
    session.connect();
    socket.receive({ ...snapshot, connection: "c1" } as ServerMessage);
    expect(session.connection).toBe("c1");
    socket.disconnect();
    expect(session.connection).toBeNull();
    start(session, socket);
    expect(session.connection).toBeNull();
  });

  it("owns a queued send's receipt from a features frame naming the herdr it knows, and keeps it live through the snapshot (#2257)", () => {
    withStorage(() => {
      const { session, socket, owner } = setup("known-herdr-pc", pendingMessages);
      session.connect(); socket.receive(named("known-herdr-a"));
      socket.disconnect(); session.connect();
      const features = featuresOf("c1", { features: ["submit", "pending-input"], herdr_lifetime: "known-herdr-a" });
      expect(socket.trusts(features)).toBe(true);
      socket.receive(features);
      expect(session.connection).toBe("c1");
      session.acceptPending("w1:p1", message("p1"), session.epoch);
      socket.receive(pendingOf({ messages: [message("p1")] }));
      expect(pendingMessages.read(owner).map(({ state, serverOwned }) => [state, serverOwned])).toEqual([["queued", true]]);
      const scope = session.scope;
      socket.receive(named("known-herdr-a"));
      expect(session.scope).toBe(scope);
      expect(pendingMessages.isOwned(owner, "p1", session.scope)).toBe(true);
      expect(paneLifetimes.unsent().filter((item) => item.machine_id === "known-herdr-pc")).toEqual([]);
      session.close();
    });
  });

  it("waits for the snapshot when a features frame names another herdr, or none: its pane IDs may be given out again (#2257)", () => {
    withStorage(() => {
      const { session, socket } = setup("replaced-herdr-pc", pendingMessages);
      session.connect(); socket.receive(named("replaced-herdr-a"));
      socket.disconnect(); session.connect();
      for (const features of [
        featuresOf("c1", { features: ["submit", "pending-input"], herdr_lifetime: "replaced-herdr-b" }),
        featuresOf("c1", { features: ["submit", "pending-input"] }),
      ]) {
        expect(socket.trusts(features)).toBe(false);
        socket.receive(features);
        expect([session.scope, session.connection]).toEqual([null, null]);
      }
      socket.receive(named("replaced-herdr-b", { connection: "c1" }));
      expect(paneLifetimes.generation("replaced-herdr-pc")).toBe("replaced-herdr-b");
      expect(session.scope).not.toBeNull();
      expect(session.connection).toBe("c1");
      session.close();
    });
  });

  it("lends its sessions to a peek without making one", () => {
    const made: string[] = [];
    const registry = new MachineSessionRegistry((id) => { made.push(id); return setup(id).session; });
    expect(registry.peek("local")).toBeUndefined();
    const session = registry.get("local");
    expect(registry.peek("local")).toBe(session);
    expect(made).toEqual(["local"]);
  });

  it("creates no network connection until explicitly connected and replays only the current role", () => {
    const { session, socket } = setup();
    expect(socket.connects).toBe(0);
    start(session, socket);
    socket.receive({ type: "role-ack", mode: "observe" });
    socket.receive({ type: "pty-data", pane_id: "w1:p1", data: "private output" });
    const events: ServerMessage[] = [];
    const off = session.on((frame) => events.push(frame));
    expect(events).toEqual([{ type: "role-ack", mode: "observe" }]);
    off(); socket.disconnect();
    session.on((frame) => events.push(frame));
    expect(events).toHaveLength(1);
    session.close();
  });

  it("keeps the same scope while views unsubscribe and accepts a held receipt with no mounted pane", () => {
    const { session, socket, store, owner } = setup();
    start(session, socket);
    const scope = session.scope;
    const off = session.on(() => {});
    socket.receive(pendingOf({ messages: [message("p1")] }));
    off();
    socket.receive(pendingOf({ messages: [message("p1", "held")] }));
    expect([session.scope, socket.closes]).toEqual([scope, 0]);
    expect(store.read(owner)).toMatchObject([{ id: "p1", state: "held", serverOwned: true }]);
    expect(store.isOwned(owner, "p1", session.scope)).toBe(true);
    session.close();
  });

  it.each(["held", "sending", "uncertain"] as const)("keeps newer %s stream state when a queued submit promise is handled later", async (state) => {
    const { session, socket, store, owner } = setup();
    start(session, socket);
    const epoch = session.epoch, accepted = message("p1");
    socket.receive(pendingOf({ messages: [accepted] }));
    const settled = Promise.resolve().then(() => session.acceptPending("w1:p1", accepted, epoch));
    const current = { ...message("p1", state), error: { code: "newer_state", message: "Review the current pane state" } };
    socket.receive(pendingOf({ messages: [current] }));
    await settled;
    expect(store.read(owner)).toEqual([{ ...current, serverOwned: true }]);
    expect(store.isOwned(owner, "p1", session.scope)).toBe(true);
    session.close();
  });

  it("publishes a matching removal and remembers sent chat before notifying a view", () => {
    const { session, socket, store, owner } = setup("receipt-test-pc");
    start(session, socket);
    socket.receive(pendingOf({ messages: [message("p1")] }));
    let sentCount = 0;
    session.on((frame, sent) => {
      if (frame.type !== "pending-messages" || !sent) return;
      sentCount++;
      expect(store.read(owner)).toEqual([]);
      expect(greetingMemory(owner).sent).toBe(true);
    });
    const removal = pendingOf({ removed: [{ id: "p1", outcome: "sent" }] });
    socket.receive(removal); socket.receive(removal);
    expect(sentCount).toBe(1);
    session.acceptPending("w1:p1", message("p1"), session.epoch);
    expect(store.read(owner)).toEqual([]);
    session.close();
  });

  it("keeps a typed row in the chat as a waiting message, timed from when it went out", () => {
    withWaiting("drain-pc", 1000, ({ session, socket, key, setNow }) => {
      start(session, socket);
      socket.receive(pendingOf({ messages: [message("p1")] }));
      socket.receive(pendingOf({ messages: [message("p1", "sending")] }));
      setNow(3000);
      const removal = pendingOf({ removed: [{ id: "p1", outcome: "sent" }] });
      socket.receive(removal); socket.receive(removal);
      expect(currentWaitingSends(key)).toMatchObject([{ text: "review this next", at: 1000 }]);
      socket.receive(pendingOf({ messages: [message("p2")] }));
      socket.receive(pendingOf({ removed: [{ id: "p2", outcome: "discarded" }] }));
      expect(currentWaitingSends(key)).toHaveLength(1);
    });
  });

  it("times a row sent again from its own try, not from an earlier one that left it held", () => {
    withWaiting("retry-pc", 1000, ({ session, socket, key, setNow }) => {
      start(session, socket);
      socket.receive(pendingOf({ messages: [message("p1", "sending")] }));
      socket.receive(pendingOf({ messages: [message("p1", "held")] }));
      setNow(90_000);
      socket.receive(pendingOf({ messages: [message("p1", "sending")] }));
      setNow(91_000);
      socket.receive(pendingOf({ removed: [{ id: "p1", outcome: "sent" }] }));
      expect(currentWaitingSends(key)).toMatchObject([{ text: "review this next", at: 90_000 }]);
    });
  });

  it("settles a row by its own turn, not another device's identical one just before it, though its frame came after its Enter", () => {
    const pc = Date.parse("2026-11-05T10:00:00Z");
    const earlier = userMsg("earlier", pc + 37);
    withWaiting("late-frame-pc", pc + 1_200_000, ({ session, socket, key, setNow }) => {
      start(session, socket);
      settleWaitingSends(key, [earlier], pc + 600_080, true);
      observeWaitingClock(key, new Date(pc + 1_201_450).toISOString());
      setNow(pc + 1_201_500);
      socket.receive(pendingOf({ messages: [{ ...message("p1", "sending"), sending_at: new Date(pc + 1_200_000).toISOString() }] }));
      socket.receive(pendingOf({ removed: [{ id: "p1", outcome: "sent" }] }));
      settleWaitingSends(key, [earlier, userMsg("review this next", pc + 1_199_700)], pc + 1_201_550, true);
      expect(currentWaitingSends(key)).toHaveLength(1);
      settleWaitingSends(key, [earlier, userMsg("review this next", pc + 1_199_700), userMsg("review this next", pc + 1_200_400)], pc + 1_201_600, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles a row by the PC's stamp though its chat never read the pane, with this browser's clock a minute ahead", () => {
    const pc = Date.parse("2026-11-05T10:00:00Z");
    withWaiting("unread-stamp-pc", pc + 60_000, ({ session, socket, key }) => {
      start(session, socket);
      socket.receive(pendingOf({ messages: [{ ...message("p1", "sending"), sending_at: new Date(pc).toISOString() }] }));
      socket.receive(pendingOf({ removed: [{ id: "p1", outcome: "sent" }] }));
      settleWaitingSends(key, [userMsg("review this next", pc - 300)], pc + 60_500, true);
      expect(currentWaitingSends(key)).toHaveLength(1);
      settleWaitingSends(key, [userMsg("review this next", pc - 300), userMsg("review this next", pc + 400)], pc + 60_600, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps no waiting message for a row removed as sent that this connection never saw sending", () => {
    withWaiting("elsewhere-pc", null, ({ session, socket, key }) => {
      start(session, socket);
      socket.receive(pendingOf({ messages: [message("p1", "held")] }));
      socket.receive(pendingOf({ removed: [{ id: "p1", outcome: "sent" }] }));
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("accepts an unmounted pane's submit receipt on its captured live connection", () => {
    const { session, socket, store, owner } = setup();
    start(session, socket);
    const epoch = session.epoch;
    session.on(() => {})();
    session.acceptPending("w1:p1", message("p1"), epoch);
    expect(store.isOwned(owner, "p1", session.scope)).toBe(true);
    expect(store.read(owner)[0]?.state).toBe("queued");
    session.close();
  });

  it("suspends ownership on a real disconnect before view callbacks and never revives it on reconnect; a hold its sender asked for stays held", () => {
    const { session, socket, store, port, owner } = setup();
    start(session, socket);
    const epoch = session.epoch, oldScope = session.scope;
    session.acceptPending("w1:p1", message("queued"), epoch);
    session.acceptPending("w1:p1", { ...message("held", "held"), error: { code: "pending_turn_unconfirmed", message: "The next turn did not start in time; review and send the remaining messages explicitly" } }, epoch);
    session.acceptPending("w1:p1", message("asked", "held"), epoch);
    const rows = () => store.read(owner).map(({ id, state, serverOwned }) => [id, state, serverOwned]);
    const expected = [["queued", "uncertain", false], ["held", "uncertain", false], ["asked", "held", false]];
    session.onDisconnect(() => {
      expect([session.scope, session.epoch]).toEqual([null, epoch + 1]);
      expect(rows()).toEqual(expected);
    });
    socket.disconnect(); start(session, socket);
    expect(session.scope).not.toBe(oldScope);
    socket.receive(pendingOf());
    session.acceptPending("w1:p1", message("queued"), epoch);
    expect(rows()).toEqual(expected);
    expect(new PendingMessageStore(() => port).read(owner).map(({ id, state }) => [id, state]))
      .toEqual([["queued", "uncertain"], ["held", "uncertain"], ["asked", "held"]]);
    session.close();
  });

  it("isolates identical pane and pending IDs across PCs and closes only the selected registry entry", () => {
    const sessions = new Map<string, ReturnType<typeof setup>>();
    const sharedStore = setup("store-only").store;
    const registry = new MachineSessionRegistry((id) => { const item = setup(id, sharedStore); sessions.set(id, item); return item.session; });
    const local = registry.get("local"), remote = registry.get("remote");
    expect(registry.get("local")).toBe(local);
    start(local, sessions.get("local")!.socket); start(remote, sessions.get("remote")!.socket);
    local.acceptPending("w1:p1", message("same"), local.epoch);
    remote.acceptPending("w1:p1", message("same"), remote.epoch);
    expect(local.scope).not.toBe(remote.scope);
    expect(sharedStore.isOwned(paneStorageId("local", "w1:p1"), "same", local.scope)).toBe(true);
    expect(sharedStore.isOwned(paneStorageId("remote", "w1:p1"), "same", remote.scope)).toBe(true);
    registry.retainMachines(new Set(["remote"]));
    expect([sessions.get("local")!.socket.closes, sessions.get("remote")!.socket.closes]).toEqual([1, 0]);
    expect(sessions.get("remote")!.store.isOwned(paneStorageId("remote", "w1:p1"), "same", remote.scope)).toBe(true);
    registry.closeAll();
  });

  it("closeAll clears ownership and is reusable after an effect restart", () => {
    const made: ReturnType<typeof setup>[] = [];
    const registry = new MachineSessionRegistry((id) => { const item = setup(id); made.push(item); return item.session; });
    const old = registry.get("local");
    start(old, made[0]!.socket);
    old.acceptPending("w1:p1", message("p1"), old.epoch);
    registry.closeAll(); registry.closeAll();
    expect(made[0]!.socket.closes).toBe(1);
    expect(made[0]!.store.read("w1:p1")).toMatchObject([{ state: "uncertain", serverOwned: false }]);
    const next = registry.get("local");
    expect(next).not.toBe(old);
    expect(made[1]!.socket.connects).toBe(0);
    start(next, made[1]!.socket);
    expect(next.scope).not.toBeNull();
    registry.closeAll();
  });

  it("gives the page the herdr a reconnected PC names before any pane hears of its snapshot (#1608)", () => {
    const { session, socket } = setup("fence-pc");
    paneLifetimes.observe([{ id: "fence-pc", snapshot: { ...BARE, herdr_lifetime: "fence-herdr-a" } }], (pane) => pane.pane_id);
    const drawnUnder: (string | null | undefined)[] = [];
    session.on((msg) => { if (msg.type === "snapshot") drawnUnder.push(paneLifetimes.generation("fence-pc")); });
    session.connect();
    socket.receive({ type: "snapshot", snapshot: { ...BARE, herdr_lifetime: "fence-herdr-b" } });
    expect(drawnUnder).toEqual(["fence-herdr-b"]);
    session.close();
  });

  it("draws a reconnected PC's panes under no herdr when its snapshot proves none, before any pane hears of it (#1608)", () => {
    const { session, socket, owner } = setup("unproven-pc");
    const seen: { lifetime: string | null | undefined; text: string | null }[] = [];
    session.on((msg) => {
      if (msg.type === "snapshot") seen.push({ lifetime: paneLifetimes.generation("unproven-pc"), text: paneLifetimes.paneStorage.getItem(`ovis:composer-draft:${owner}`) });
    });
    session.connect();
    socket.receive({ type: "snapshot", snapshot: { ...BARE, herdr_lifetime: "unproven-herdr-a" } });
    paneLifetimes.paneStorage.setItem(`ovis:composer-draft:${owner}`, "old socket pane text");
    socket.disconnect(); session.connect();
    socket.receive({ type: "snapshot", snapshot: BARE });
    expect(seen).toEqual([{ lifetime: "unproven-herdr-a", text: null }, { lifetime: null, text: null }]);
    session.close();
  });

  it("brings a PC's own drafts back once its connection names its herdr again, and leaves what was typed with no proof to recovery (#1608)", () => {
    withStorage(() => {
      const { session, socket } = setup("ingress-pc");
      const draft = (pane: string) => `ovis:composer-draft:${paneStorageId("ingress-pc", pane)}`;
      session.connect();
      socket.receive({ type: "snapshot", snapshot: { ...BARE, herdr_lifetime: "ingress-herdr-a" } });
      paneLifetimes.paneStorage.setItem(draft("w1:p1"), "A's own draft");
      socket.disconnect(); session.connect();
      socket.receive({ type: "snapshot", snapshot: BARE });
      expect(paneLifetimes.paneStorage.getItem(draft("w1:p1"))).toBeNull();
      paneLifetimes.paneStorage.setItem(draft("w1:p2"), "unidentified new draft");
      socket.disconnect(); session.connect();
      socket.receive({ type: "snapshot", snapshot: { ...BARE, herdr_lifetime: "ingress-herdr-a" } });
      expect(paneLifetimes.paneStorage.getItem(draft("w1:p1"))).toBe("A's own draft");
      expect(paneLifetimes.paneStorage.getItem(draft("w1:p2"))).toBeNull();
      expect(paneLifetimes.unsent().filter((item) => item.machine_id === "ingress-pc").map((item) => `${item.pane_id}=${item.text}`)).toEqual(["w1:p2=unidentified new draft"]);
      session.close();
    });
  });
});
