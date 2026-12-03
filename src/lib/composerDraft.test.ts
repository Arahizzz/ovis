import { expect, it, setSystemTime, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PendingInputs } from "../../server/pending-input.ts";
import type { PendingMessage, ServerMessage } from "../../shared/protocol.ts";
import { ComposerDraftStore, composerDrafts, SEND_LEASE_MS, storageEventDraft } from "./composerDraft.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { PendingMessageStore, pendingMessages } from "./pendingMessages.ts";
import { memoryStorage, withProperties } from "./test-helpers.ts";
import { useComposerSends, type ComposerSendsDeps } from "./useComposerSends.ts";
import type { HerdrSocket, SubmitResult } from "./ws.ts";

function fixture() {
  const storage = memoryStorage();
  const makeStore = (timer?: ConstructorParameters<typeof ComposerDraftStore>[1]) => new ComposerDraftStore(() => storage, timer);
  return { storage, store: makeStore(), makeStore };
}

function composerActions(owner: string, extra: Partial<ComposerSendsDeps> = {}) {
  let actions!: ReturnType<typeof useComposerSends>;
  function Composer() {
    actions = useComposerSends({
      paneId: "p", paneRef: { current: "p" }, queueOwner: owner,
      socketRef: { current: null }, pendingScopeRef: { current: "scope" },
      stillOpenRef: { current: null }, settings: { autoSendQueued: false }, answering: null, pendingAnswer: null,
      knownOutcomes: () => [], inputRowNow: () => "ready",
      ...extra,
    } as ComposerSendsDeps);
    return null;
  }
  renderToStaticMarkup(createElement(Composer));
  return actions;
}

async function withPaneStorage<T>(owner: string, fn: (ctx: { storage: typeof paneLifetimes.paneStorage; key: string }) => Promise<T>): Promise<T> {
  const data = new Map<string, string>(), storage = paneLifetimes.paneStorage, key = `ovis:composer-draft:${owner}`;
  const spies = [
    spyOn(storage, "getItem").mockImplementation((k) => data.get(k) ?? null),
    spyOn(storage, "setItem").mockImplementation((k, v) => { data.set(k, v); }),
    spyOn(storage, "removeItem").mockImplementation((k) => { data.delete(k); }),
  ];
  try { return await fn({ storage, key }); } finally {
    for (const row of pendingMessages.read(owner)) {
      pendingMessages.publish(owner, [], [{ id: row.id, outcome: "discarded" }], "scope");
      pendingMessages.removeCopy(owner, row.id);
    }
    composerDrafts.set(key, "", "replace");
    for (const spy of spies) spy.mockRestore();
  }
}

const heldLeaseLost = (id: string): PendingMessage => ({
  id, request_id: 1, text: "withdraw me", state: "held", created_at: "2026-10-27T00:00:00Z",
  error: { code: "pending_lease_lost", message: "The pane connection changed; send this message explicitly after reviewing it" },
});

it("can claim and key a draft on HTTP without crypto.randomUUID", () => {
  const { store } = fixture();
  store.set("p", "continue", "replace");
  expect(store.claim("p", "continue")).toBe(true);
  withProperties(crypto, { randomUUID: undefined }, () => {
    expect(store.commandKey("p", "continue")).toMatch(/^[a-f0-9-]{36}$/);
  });
});

it.each(["continue", "> reply\ncontinue"])("another tab retries the unchanged draft with the original key: %s", (message) => {
  const { store, makeStore } = fixture(), other = makeStore(), key = "ovis:composer-draft:p";
  store.set(key, "continue", "replace");
  expect(store.claim(key, "continue")).toBe(true);
  const sent = store.commandKey(key, message);
  expect(sent).toBeString();
  store.end(key);
  expect(other.claim(key, "continue")).toBe(true);
  expect(other.commandKey(key, message)).toBe(sent);
  expect(other.commandKey(key, "> a different reply\ncontinue")).not.toBe(sent);
});

it("rotates command keys on replacement, explicit forget, edits and settlement, and keeps them on manual retry", () => {
  const { store, makeStore } = fixture(), other = makeStore(), key = "ovis:composer-draft:p";
  store.set(key, "continue", "replace");
  expect(store.claim(key, "continue")).toBe(true);
  const sent = store.commandKey(key, "continue")!;
  store.end(key);
  other.set(key, "", "replace"); other.set(key, "continue", "replace");
  expect(store.claim(key, "continue")).toBe(true);
  expect(store.commandKey(key, "continue")).not.toBe(sent);

  const f2 = fixture(), k2 = "ovis:composer-draft:p";
  f2.store.set(k2, "continue", "replace");
  expect(f2.store.claim(k2, "continue")).toBe(true);
  const first = f2.store.commandKey(k2, "continue")!;
  f2.store.forgetCommand(k2, first); f2.store.end(k2);
  const o2 = f2.makeStore();
  expect(o2.claim(k2, "continue")).toBe(true);
  const second = o2.commandKey(k2, "continue");
  expect(second).toBeString(); expect(second).not.toBe(first);
  f2.store.forgetCommand(k2, first);
  expect(o2.commandKey(k2, "continue")).toBe(second);

  const f3 = fixture(), k3 = "pane", text = "echo once";
  const claim = () => { expect(f3.store.claim(k3, text)).toBe(true); const id = f3.store.commandKey(k3, text); expect(id).toBeString(); f3.store.end(k3); return id; };
  f3.store.set(k3, text, "replace");
  const c1 = claim();
  expect(claim()).toBe(c1);
  f3.store.set(k3, "echo edited", "box"); f3.store.set(k3, text, "box");
  const edited = claim();
  expect(edited).not.toBe(c1);
  f3.store.settle(k3, text); f3.store.set(k3, text, "replace");
  expect(claim()).not.toBe(edited);
});

it("does not edit another tab's saved held copy without authoritative withdrawal", () =>
  withPaneStorage("edit-unowned", async ({ storage, key }) => {
    const owner = "edit-unowned", original = new PendingMessageStore(() => storage), message = heldLeaseLost("another-tabs-held-id");
    original.accept(owner, message, "original");
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    expect(pendingMessages.read(owner)[0]).toMatchObject({ state: "held", serverOwned: false });
    composerDrafts.set(key, "existing draft", "replace");
    await composerActions(owner, { pendingScopeRef: { current: "other" } }).actOnPending(message.id, "edit");
    expect([composerDrafts.read(key).text, pendingMessages.read(owner).length]).toEqual(["existing draft", 1]);
    original.refresh(owner);
    expect(original.read(owner)).toMatchObject([{ id: message.id, serverOwned: true }]);
  }));

it.each(["sent", "discarded", "dismissed"] as const)("restores an edited row only on its exact withdrawal receipt: %s", (outcome) =>
  withPaneStorage(`edit-receipt-${outcome}`, async ({ storage, key }) => {
    const owner = `edit-receipt-${outcome}`, other = new PendingMessageStore(() => storage);
    const message: PendingMessage = { id: `held-${outcome}`, request_id: 1, text: "withdraw me", state: "held", created_at: "2026-10-27T00:00:00Z" };
    const listeners = new Set<(frame: ServerMessage) => void>();
    pendingMessages.accept(owner, message, "scope");
    expect(other.read(owner)).toHaveLength(1);
    composerDrafts.set(key, "existing draft", "replace");
    const socket = {
      on: (l: (frame: ServerMessage) => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
      pendingAction: async (pane: string, id: string, action: string) => {
        expect([pane, id, action]).toEqual(["p", message.id, "discard"]);
        for (const l of listeners) l({ type: "pending-messages", pane_id: "p", messages: [], removed: [{ id: "another-id", outcome: "discarded" }] });
        expect(composerDrafts.read(key).text).toBe("existing draft");
        const frame: ServerMessage = { type: "pending-messages", pane_id: "p", messages: [], removed: [{ id, outcome }] };
        pendingMessages.publish(owner, frame.messages, frame.removed!, "scope");
        for (const l of listeners) { l(frame); l(frame); }
        return { ok: true as const };
      },
    } as unknown as HerdrSocket;
    await composerActions(owner, { socketRef: { current: socket } }).actOnPending(message.id, "edit");
    expect(composerDrafts.read(key).text).toBe(outcome === "discarded" ? "existing draft\n\nwithdraw me" : "existing draft");
    expect(pendingMessages.read(owner)).toEqual([]);
    other.refresh(owner);
    expect([other.read(owner), new PendingMessageStore(() => storage).read(owner), listeners.size]).toEqual([[], [], 0]);
  }));

it("drops a busy saved copy when its delayed resend learns that another tab withdrew it", () =>
  withPaneStorage("edit-delayed-resend", async ({ storage }) => {
    const owner = "edit-delayed-resend", original = new PendingMessageStore(() => storage), message = heldLeaseLost("withdrawn-during-resend");
    const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<SubmitResult>();
    let sending: Promise<void> | undefined;
    try {
      original.accept(owner, message, "original");
      pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
      expect(pendingMessages.read(owner)[0]?.serverOwned).toBe(false);
      const actions = composerActions(owner, {
        socketRef: { current: { connected: true } as HerdrSocket }, pendingScopeRef: { current: "other" },
        heldRef: { current: false }, secretRef: { current: null }, observeRef: { current: false }, draftHeldForRef: { current: null },
        submitComposerMessage: () => { started.resolve(); return reply.promise; },
      });
      sending = actions.actOnPending(message.id, "steer");
      await started.promise;
      original.publish(owner, [], [{ id: message.id, outcome: "discarded" }], "original");
      pendingMessages.refresh(owner);
      expect(pendingMessages.isBusy(owner, message.id)).toBe(true);
      reply.resolve({ ok: false, code: "pending_discarded", message: "This pending message was withdrawn" });
      await sending;
      expect([pendingMessages.read(owner), new PendingMessageStore(() => storage).read(owner)]).toEqual([[], []]);
    } finally {
      reply.resolve({ ok: false, code: "pending_discarded", message: "This pending message was withdrawn" });
      await sending;
    }
  }));

it("does not restore an already-editing row after another tab's ambiguous resend", () =>
  withPaneStorage("edit-ambiguous-resend", async ({ storage, key }) => {
    const owner = "edit-ambiguous-resend", listeners = new Set<(frame: ServerMessage) => void>(), removals: string[] = [];
    const other = new PendingMessageStore(() => storage);
    const server = new PendingInputs<string, null>((_o, pane, messages, removed) => {
      pendingMessages.publish(owner, messages, removed ?? [], "scope");
      for (const r of removed ?? []) removals.push(r.outcome);
      for (const l of listeners) l({ type: "pending-messages", pane_id: pane, messages, removed });
    });
    const item = server.enqueue("original", "p", 1, "ambiguous Enter", null, { agent: "claude", terminalId: "p", session: null }, true);
    let deliveries = 0;
    expect(other.read(owner)[0]).toMatchObject({ state: "held", serverOwned: false, heldByRequest: true });
    composerDrafts.set(key, "existing draft", "replace");
    const socket = {
      on: (l: (frame: ServerMessage) => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
      pendingAction: async (_p: string, _id: string, _a: string, _g: number, withdrawalOnly: boolean) => {
        expect(withdrawalOnly).toBe(true);
        expect(other.unconfirm(owner, item.message.id)).toBe(true);
        const reply = await server.resend("p", item.message.id, "fingerprint", async () => {
          deliveries++; return { ok: false, code: "submit_changed", message: "Enter may have reached the terminal" };
        });
        other.fail(owner, item.message.id, { code: reply.code!, message: reply.message! }, true, 0);
        return server.discard(item, withdrawalOnly) ? { ok: true } : { ok: false, code: "pending_uncertain", message: "Check the terminal" };
      },
    } as unknown as HerdrSocket;
    await composerActions(owner, { socketRef: { current: socket } }).actOnPending(item.message.id, "edit");
    expect([deliveries, composerDrafts.read(key).text, listeners.size]).toEqual([1, "existing draft", 0]);
    expect(removals).not.toContain("discarded");
    expect(server.list("original", "p")).toMatchObject([{ id: item.message.id, state: "uncertain" }]);
    expect(pendingMessages.read(owner)).toMatchObject([{ id: item.message.id, state: "uncertain" }]);
  }));

it("restores withdrawn text, tracks in-flight sends, isolates owners and handles concurrent/storage-less edits", () => {
  const { store, storage } = fixture();
  store.set("a", "@/tmp/image.png draft", "replace");
  store.begin("a", "@/tmp/image.png draft");
  storage.setItem("a", "@/tmp/image.png draft plus concurrent typing");
  store.restorePending("a", "withdrawn");
  expect(store.read("a").text).toBe("@/tmp/image.png draft plus concurrent typing\n\nwithdrawn");
  store.settle("a", "@/tmp/image.png draft"); store.end("a");
  expect(store.read("a").text).toBe(" plus concurrent typing\n\nwithdrawn");
  store.restorePending("b", "another pane");
  expect(store.read("b").text).toBe("another pane");
  expect(store.read("a").text).toContain("withdrawn");

  const f2 = fixture();
  f2.store.set("a", "check delivery", "replace");
  expect(f2.store.begin("a", "check delivery")).toBe(true);
  expect(f2.store.read("a")).toEqual({ text: "check delivery", sending: true });
  expect(f2.store.begin("a", "check delivery")).toBe(false);
  f2.store.settle("a", "check delivery"); f2.store.end("a");
  expect(f2.store.read("a")).toEqual({ text: "", sending: false });
  f2.store.set("a", "retry this", "replace"); f2.store.begin("a", "retry this"); f2.store.end("a");
  expect(f2.store.read("a")).toEqual({ text: "retry this", sending: false });
  expect(f2.store.begin("a", "retry this")).toBe(true);

  const f3 = fixture();
  f3.store.set("local:a", "sent", "replace"); f3.store.begin("local:a");
  f3.store.set("remote:a", "other PC", "replace");
  expect(f3.store.begin("local:a")).toBe(false);
  f3.store.settle("local:a", "sent"); f3.store.end("local:a");
  expect([f3.store.read("local:a"), f3.storage.getItem("local:a"), f3.store.read("remote:a").text]).toEqual([{ text: "", sending: false }, null, "other PC"]);

  const f4 = fixture();
  f4.store.set("a", "sent plus next", "replace");
  expect(f4.store.settle("a", "sent")).toEqual({ text: " plus next", edited: false });
  f4.store.set("a", "edited sent", "replace");
  expect(f4.store.settle("a", "sent")).toEqual({ text: "edited sent", edited: true });
  f4.storage.setItem("a", "another tab's draft");
  expect(f4.store.settle("a", "sent").text).toBe("another tab's draft");

  const f5 = fixture();
  f5.store.set("a", "sent", "replace"); f5.store.begin("a");
  let updates = 0;
  const off = f5.store.subscribe(() => { updates++; });
  f5.store.end("a");
  expect(f5.store.read("a").text).toBe("sent");
  f5.store.settle("a", "sent");
  expect(updates).toBe(2); off();

  const blocked = new ComposerDraftStore(() => { throw new Error("blocked"); });
  blocked.set("a", "sent then next", "replace");
  expect(blocked.settle("a", "sent").text).toBe(" then next");
});

it("keeps cleared-and-retyped drafts, coordinates multi-tab leases, and parses storage event keys", () => {
  const { store, storage } = fixture();
  store.set("a", "a", "replace"); store.begin("a", "a");
  store.set("a", "", "replace"); store.set("a", "ab", "replace");
  expect(store.settle("a", "a")).toEqual({ text: "ab", edited: true }); store.end("a");
  store.set("a", "x", "replace"); store.begin("a", "x"); store.set("a", "xy", "replace");
  expect(store.settle("a", "x")).toEqual({ text: "y", edited: false }); store.end("a");

  store.set("b", "sent", "replace"); store.begin("b", "sent");
  storage.removeItem("b"); store.refresh("b");
  storage.setItem("b", "sent again"); store.refresh("b");
  expect(store.settle("b", "sent")).toEqual({ text: "sent again", edited: true }); store.end("b");

  const f2 = fixture(), second = f2.makeStore();
  f2.store.set("a", "do the thing", "replace"); f2.store.begin("a", "do the thing");
  second.read("a"); second.refresh("a");
  expect([second.read("a"), second.begin("a")]).toEqual([{ text: "do the thing", sending: true }, false]);
  f2.store.end("a"); second.refresh("a");
  expect([second.read("a"), second.begin("a")]).toEqual([{ text: "do the thing", sending: false }, true]);

  const f3 = fixture();
  f3.storage.setItem("ovis:composer-sending:a", JSON.stringify({ sent: "x", at: Date.now() - SEND_LEASE_MS - 1 }));
  f3.store.read("a"); f3.store.refresh("a");
  expect([f3.store.read("a").sending, f3.store.begin("a")]).toEqual([false, true]);
  f3.storage.setItem("ovis:composer-sending:b", "not json");
  f3.store.read("b"); f3.store.refresh("b");
  expect(f3.store.begin("b")).toBe(true);
  f3.store.set("c", "mine", "replace"); f3.store.refresh("c");
  f3.storage.setItem("c", "theirs"); f3.store.refresh("c");
  expect(f3.store.read("c").text).toBe("theirs");

  const key = "ovis:composer-draft:local:w1:p1";
  expect([storageEventDraft(key), storageEventDraft(`ovis:composer-sending:${key}`), storageEventDraft("ovis:settings"), storageEventDraft(null)])
    .toEqual([key, key, null, null]);

  const f4 = fixture(), wakeUps: Array<{ run: () => void; ms: number }> = [];
  const other = f4.makeStore((run, ms) => { wakeUps.push({ run, ms }); return 0; });
  const start = Date.now();
  try {
    setSystemTime(start);
    expect(f4.store.begin(key, "hello")).toBe(true);
    other.refresh(key);
    expect([other.read(key).sending, other.begin(key, "hello"), wakeUps.length]).toEqual([true, false, 1]);
    expect(wakeUps[0]!.ms).toBeGreaterThan(SEND_LEASE_MS - 1000);
    let told = 0;
    other.subscribe(() => { told += 1; });
    setSystemTime(start + SEND_LEASE_MS + 1);
    wakeUps[0]!.run();
    expect([other.read(key).sending, told, other.begin(key, "hello")]).toEqual([false, 1, true]);
  } finally { setSystemTime(); }
});
