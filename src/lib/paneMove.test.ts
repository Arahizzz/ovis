import { describe, expect, it } from "bun:test";
import { paneStorageId, type Machine } from "../../shared/machines.ts";
import { getMemoryCardText, heldCardTextFor, setCardText } from "./cardText.ts";
import { ComposerDraftStore, SEND_LEASE_MS } from "./composerDraft.ts";
import { PaneLifetimes, paneLifetimes } from "./paneLifetime.ts";
import { carryPaneState, movedView } from "./paneMove.ts";
import { ReplyCommentStore } from "./replyComments.ts";
import { readTerminalDraft, setTerminalDraftSending, writeTerminalDraft } from "./terminalDraft.ts";
import { memoryStorage, withGlobals } from "./test-helpers.ts";

const draftKey = (pane: string) => `ovis:composer-draft:${pane}`;
const listKey = (pane: string) => `ovis:reply-comments:${pane}`;
const cardPayload = (paneId: string, text: string) => JSON.stringify({ machineId: "local", paneId, session: "s1", promptId: "q1", text });

function fixture() {
  const store = memoryStorage();
  const storage = () => store;
  const tab = () => ({ drafts: new ComposerDraftStore(storage, () => 0), comments: new ReplyCommentStore(storage) });
  return { store, storage, drafts: new ComposerDraftStore(storage), comments: new ReplyCommentStore(storage), tab };
}

function sendFrom(tab: { drafts: ComposerDraftStore; comments: ReplyCommentStore }, pane: string, text: string) {
  const carried = tab.comments.unreserved(tab.comments.read(listKey(pane)));
  tab.drafts.set(draftKey(pane), text, "replace");
  expect(tab.drafts.claim(draftKey(pane), text)).toBe(true);
  tab.comments.reserve(carried);
  return carried;
}

it("carries drafts, terminal input, view and comments across moves, skipping other panes, cleared drafts and in-flight sends", () => {
  const { store, drafts, storage, comments } = fixture();
  drafts.set(draftKey("w1:p1"), "unsent question", "replace");
  store.setItem("ovis:terminal-draft:w1:p1", JSON.stringify({ text: "echo held", at: 1 }));
  store.setItem("ovis:view:w1:p1", "terminal");
  store.setItem(listKey("w1:p1"), JSON.stringify([{ id: "c1", quote: "q", comment: "c" }]));
  store.setItem("ovis:view:w1:p2", "chat");
  drafts.set(draftKey("remote:pc:w1%3Ap1"), "other PC", "replace");
  carryPaneState("local", "w1:p1", "w2:p4", drafts, storage, comments);
  expect([
    drafts.read(draftKey("w2:p4")), drafts.read(draftKey("w1:p1")).text,
    store.getItem("ovis:terminal-draft:w2:p4"), store.getItem("ovis:view:w2:p4"), store.getItem(listKey("w2:p4")),
    store.getItem("ovis:view:w1:p2"), drafts.read(draftKey("remote:pc:w1%3Ap1")).text,
  ]).toEqual([
    { text: "unsent question", sending: false }, "",
    JSON.stringify({ text: "echo held", at: 1 }), "terminal", JSON.stringify([{ id: "c1", quote: "q", comment: "c" }]),
    "chat", "other PC",
  ]);
  expect(Array.from({ length: store.length }, (_, i) => store.key(i)!).filter((k) => k.endsWith(":w1:p1"))).toEqual([]);

  const f2 = fixture();
  f2.drafts.set(draftKey("w1:p1"), "deploy", "replace");
  f2.store.removeItem(draftKey("w1:p1"));
  carryPaneState("local", "w1:p1", "w2:p4", f2.drafts, f2.storage);
  expect([f2.store.getItem(draftKey("w2:p4")), f2.drafts.read(draftKey("w2:p4")).text]).toEqual([null, ""]);

  const f3 = fixture();
  f3.drafts.set(draftKey("w1:p1"), "on its way", "replace");
  expect(f3.drafts.begin(draftKey("w1:p1"), "on its way")).toBe(true);
  f3.store.setItem("ovis:view:w1:p1", "chat"); f3.store.setItem("ovis:view:w2:p4", "terminal");
  carryPaneState("local", "w1:p1", "w2:p4", f3.drafts, f3.storage);
  expect([f3.drafts.read(draftKey("w1:p1")), f3.drafts.read(draftKey("w2:p4")).text, f3.store.getItem("ovis:view:w2:p4"), f3.store.getItem("ovis:view:w1:p1")])
    .toEqual([{ text: "on its way", sending: true }, "", "terminal", "chat"]);
});

it("carries waiting comments and preserves reservations across moves and refusals (#511/#2356)", () => {
  const f1 = fixture(), before = listKey("w1:p1"), after = listKey("w2:p4");
  f1.comments.add(before, "selected first", "send this");
  expect(f1.drafts.begin(draftKey("w1:p1"), "go")).toBe(true);
  const carried1 = f1.comments.read(before);
  f1.comments.add(before, "selected second", "save for next message");
  carryPaneState("local", "w1:p1", "w2:p4", f1.drafts, f1.storage, f1.comments);
  expect(f1.comments.read(after).map((i) => i.comment)).toEqual(["send this", "save for next message"]);
  f1.comments.removeSent(before, carried1);
  expect([f1.comments.read(after).map((i) => i.comment), f1.comments.read(before)]).toEqual([["save for next message"], []]);

  const f2 = fixture();
  const sender = f2.tab(), mover = f2.tab();
  sender.comments.add(before, "selected", "carried");
  const carried2 = sendFrom(sender, "w1:p1", "go");
  mover.comments.add(before, "later", "for the next message");
  carryPaneState("local", "w1:p1", "w2:p4", mover.drafts, f2.storage, mover.comments);
  expect(mover.comments.unreserved(mover.comments.read(after))).toEqual([]);
  sender.comments.removeSent(before, carried2);
  sender.drafts.end(draftKey("w1:p1"), sender.drafts.sendOf(draftKey("w1:p1")));
  mover.drafts.refresh(draftKey("w1:p1"));
  expect([mover.comments.unreserved(mover.comments.read(after)).map((i) => i.comment), mover.comments.read(after).map((i) => i.comment), f2.store.getItem(after) !== null])
    .toEqual([["for the next message"], ["for the next message"], true]);

  const f3 = fixture();
  f3.comments.add(after, "its own", "already here");
  f3.comments.add(before, "selected", "refused with its message");
  expect(f3.drafts.begin(draftKey("w1:p1"), "go")).toBe(true);
  carryPaneState("local", "w1:p1", "w2:p4", f3.drafts, f3.storage, f3.comments);
  expect(f3.comments.read(after).map((i) => i.comment)).toEqual(["already here", "refused with its message"]);

  const f4 = fixture();
  f4.comments.add(before, "quote", "carried");
  expect(f4.drafts.begin(draftKey("w1:p1"), "first")).toBe(true);
  const carried4 = f4.comments.read(before);
  f4.comments.reserve(carried4);
  carryPaneState("local", "w1:p1", "w2:p4", f4.drafts, f4.storage, f4.comments);
  expect([f4.drafts.read(draftKey("w2:p4")).sending, f4.comments.unreserved(f4.comments.read(after))]).toEqual([false, []]);
  f4.comments.add(after, "later", "for the next message");
  expect(f4.comments.unreserved(f4.comments.read(after)).map((i) => i.comment)).toEqual(["for the next message"]);
  f4.drafts.end(draftKey("w1:p1"), f4.drafts.sendOf(draftKey("w1:p1")));
  f4.comments.release(carried4);
  expect(f4.comments.unreserved(f4.comments.read(after)).map((i) => i.comment)).toEqual(["carried", "for the next message"]);
});

describe("comments moved while a send in another tab is on its way (#2356)", () => {
  it("holds comments across tabs, follows chained moves, tracks overlapping sends, and ignores expired moves", () => {
    const f1 = fixture(), a1 = f1.tab(), b1 = f1.tab(), c1 = f1.tab();
    a1.comments.add(listKey("w1:p1"), "q", "sent");
    sendFrom(a1, "w1:p1", "first");
    carryPaneState("local", "w1:p1", "w2:p2", b1.drafts, f1.storage, b1.comments);
    expect([b1.comments.unreserved(b1.comments.read(listKey("w2:p2"))), c1.comments.unreserved(c1.comments.read(listKey("w2:p2")))]).toEqual([[], []]);

    const f2 = fixture(), a2 = f2.tab(), b2 = f2.tab();
    a2.comments.add(listKey("w1:p1"), "q", "sent");
    const c2 = sendFrom(a2, "w1:p1", "first");
    carryPaneState("local", "w1:p1", "w2:p2", b2.drafts, f2.storage, b2.comments);
    carryPaneState("local", "w2:p2", "w3:p3", b2.drafts, f2.storage, b2.comments);
    a2.comments.removeSent(listKey("w1:p1"), c2);
    expect(b2.comments.read(listKey("w3:p3"))).toEqual([]);

    const f3 = fixture(), a3 = f3.tab(), b3 = f3.tab();
    a3.comments.add(listKey("w1:p1"), "q1", "first");
    const first3 = sendFrom(a3, "w1:p1", "one");
    carryPaneState("local", "w1:p1", "w2:p2", b3.drafts, f3.storage, b3.comments);
    b3.comments.add(listKey("w2:p2"), "q2", "second");
    const second3 = sendFrom(b3, "w2:p2", "two");
    expect(second3.map((i) => i.comment)).toEqual(["second"]);
    carryPaneState("local", "w2:p2", "w3:p3", a3.drafts, f3.storage, a3.comments);
    a3.comments.removeSent(listKey("w1:p1"), first3); b3.comments.removeSent(listKey("w2:p2"), second3);
    expect(b3.comments.read(listKey("w3:p3"))).toEqual([]);

    const f4 = fixture(), a4 = f4.tab(), b4 = f4.tab();
    a4.comments.add(listKey("w1:p1"), "q1", "first");
    sendFrom(a4, "w1:p1", "one");
    carryPaneState("local", "w1:p1", "w2:p2", b4.drafts, f4.storage, b4.comments);
    b4.comments.add(listKey("w2:p2"), "q2", "second");
    const second4 = sendFrom(b4, "w2:p2", "two");
    carryPaneState("local", "w2:p2", "w3:p3", b4.drafts, f4.storage, b4.comments);
    b4.comments.removeSent(listKey("w2:p2"), second4);
    b4.drafts.end(draftKey("w2:p2"), b4.drafts.sendOf(draftKey("w2:p2")));
    b4.comments.release(second4);
    expect(b4.comments.unreserved(b4.comments.read(listKey("w3:p3")))).toEqual([]);
    a4.drafts.end(draftKey("w1:p1"), a4.drafts.sendOf(draftKey("w1:p1")));
    expect(b4.comments.unreserved(b4.comments.read(listKey("w3:p3"))).map((i) => i.comment)).toEqual(["first"]);

    const f5 = fixture();
    const s5 = new ReplyCommentStore(f5.storage), m5 = new ReplyCommentStore(f5.storage);
    s5.add(listKey("w1:p1"), "selected", "carried");
    const c5 = s5.read(listKey("w1:p1"));
    f5.store.setItem(listKey("w1:p1"), JSON.stringify({ movedTo: listKey("w2:p4"), at: Date.now() - SEND_LEASE_MS - 1 }));
    f5.store.setItem(listKey("w2:p4"), JSON.stringify(c5));
    s5.removeSent(listKey("w1:p1"), c5);
    expect(m5.read(listKey("w2:p4"))).toEqual(c5);
  });

  it("lets a send for a retired herdr's pane leave the record a new send follows", () => {
    const shared = memoryStorage();
    const page = () => {
      const life = new PaneLifetimes(() => shared);
      const drafts = new ComposerDraftStore(() => life.paneStorage, () => 0, () => life.generation("local"));
      life.onRetire((id) => drafts.forget(id, life));
      return { life, drafts, comments: new ReplyCommentStore(() => life.paneStorage) };
    };
    const a = page(), b = page();
    const observe = (p: ReturnType<typeof page>, herdr_lifetime: string) =>
      p.life.observe([{ id: "local", snapshot: { panes: [], herdr_lifetime } } as unknown as Machine], (i) => i.pane_id);
    observe(a, "old"); observe(b, "old");
    a.comments.add(listKey("w1:p1"), "old quote", "old comment");
    const old = sendFrom(a, "w1:p1", "old"), oldSend = a.drafts.sendOf(draftKey("w1:p1"));
    observe(a, "new"); observe(b, "new");
    b.comments.add(listKey("w1:p1"), "new quote", "new comment");
    const fresh = sendFrom(b, "w1:p1", "new");
    carryPaneState("local", "w1:p1", "w2:p2", a.drafts, () => a.life.paneStorage, a.comments);
    expect(a.drafts.settle(draftKey("w1:p1"), "old", oldSend)).toBeNull();
    a.comments.removeSent(listKey("w1:p1"), old); b.comments.removeSent(listKey("w1:p1"), fresh);
    expect(b.comments.read(listKey("w2:p2"))).toEqual([]);
  });
});

it("carries terminal drafts, unproven-lifetime pane state and movedView selections", () => {
  const { drafts, storage, store } = fixture();
  writeTerminalDraft("w7:p1", "git status");
  carryPaneState("local", "w7:p1", "w8:p2", drafts, storage);
  expect([readTerminalDraft("w8:p2"), readTerminalDraft("w7:p1")]).toEqual(["git status", ""]);
  writeTerminalDraft("w7:p3", "make");
  setTerminalDraftSending("w7:p3", true);
  carryPaneState("local", "w7:p3", "w8:p4", drafts, storage);
  setTerminalDraftSending("w7:p3", false);
  expect([readTerminalDraft("w7:p3"), readTerminalDraft("w8:p4")]).toEqual(["make", ""]);

  withGlobals({ window: { localStorage: store } }, () => {
    paneLifetimes.observe([{ id: "older", snapshot: { panes: [] } } as unknown as Machine], (i) => i.pane_id);
    const before = paneStorageId("older", "w1:p1"), after = paneStorageId("older", "w2:p4");
    paneLifetimes.paneStorage.setItem(`ovis:terminal-draft:${before}`, JSON.stringify({ text: "echo held", at: 1 }));
    paneLifetimes.paneStorage.setItem(`ovis:view:${before}`, "terminal");
    carryPaneState("older", "w1:p1", "w2:p4", new ComposerDraftStore(() => paneLifetimes.paneStorage));
    expect([paneLifetimes.paneStorage.getItem(`ovis:terminal-draft:${after}`), paneLifetimes.paneStorage.getItem(`ovis:view:${after}`), paneLifetimes.paneStorage.getItem(`ovis:view:${before}`), store.length])
      .toEqual([JSON.stringify({ text: "echo held", at: 1 }), "terminal", null, 0]);
  });

  const split = { panes: { b: { machineId: "pc", paneId: "w1:p1" }, c: { machineId: "pc", paneId: "w4:p1" } }, active: "a" };
  expect(movedView({ machineId: "pc", paneId: "w1:p1" }, split, "pc", "w1:p1", "w2:p1"))
    .toEqual({ selection: "w2:p1", split: { panes: { b: { machineId: "pc", paneId: "w2:p1" }, c: { machineId: "pc", paneId: "w4:p1" } }, active: "a" } });
  expect(movedView({ machineId: "pc", paneId: "w9:p1" }, split, "pc", "w8:p1", "w2:p1")).toEqual({ selection: null, split: null });
  expect(movedView({ machineId: "other", paneId: "w1:p1" }, null, "pc", "w1:p1", "w2:p1")).toEqual({ selection: null, split: null });
  expect(movedView({ machineId: "pc", paneId: "w3:p1" }, null, "pc", "w1:p1", "w2:p1")).toEqual({ selection: null, split: null });
});

it("carries unsent card text across moves with write-first, conflict, cache and cross-tab rules (#3458)", () => {
  const { store, drafts, storage } = fixture();
  const parsedText = (pane: string) => (store.getItem(`ovis:card-text:${pane}`) ? JSON.parse(store.getItem(`ovis:card-text:${pane}`)!).text : undefined);

  store.setItem("ovis:card-text:w1:p1", cardPayload("w1:p1", "draft answer"));
  carryPaneState("local", "w1:p1", "w2:p4", drafts, storage);
  expect(store.getItem("ovis:card-text:w1:p1")).toBeNull();
  expect(JSON.parse(store.getItem("ovis:card-text:w2:p4")!)).toEqual({ machineId: "local", paneId: "w2:p4", session: "s1", promptId: "q1", text: "draft answer" });

  store.setItem("ovis:card-text:w3:p1", cardPayload("w3:p1", "source"));
  store.setItem("ovis:card-text:w4:p2", cardPayload("w4:p2", "existing dest"));
  carryPaneState("local", "w3:p1", "w4:p2", drafts, storage);
  expect([parsedText("w3:p1"), parsedText("w4:p2")]).toEqual(["source", "existing dest"]);

  const withSetHook = (hook: (key: string, value: string) => void) => () => ({ ...store, setItem: hook });
  store.setItem("ovis:card-text:w5:p1", cardPayload("w5:p1", "keep me"));
  const failDest = withSetHook((k, v) => { if (k === "ovis:card-text:w6:p2") throw new DOMException("Quota exceeded", "QuotaExceededError"); store.setItem(k, v); });
  carryPaneState("local", "w5:p1", "w6:p2", new ComposerDraftStore(failDest), failDest);
  expect([parsedText("w5:p1"), store.getItem("ovis:card-text:w6:p2")]).toEqual(["keep me", null]);

  store.setItem("ovis:card-text:w7:p1", cardPayload("w7:p1", "older stored"));
  const failSrc = withSetHook((k, v) => { if (k === "ovis:card-text:w7:p1") throw new DOMException("Quota exceeded", "QuotaExceededError"); store.setItem(k, v); });
  setCardText("w7:p1", { machineId: "local", paneId: "w7:p1", session: "s1", promptId: "q1", text: "newer memory" }, failSrc);
  carryPaneState("local", "w7:p1", "w8:p2", drafts, storage);
  expect([store.getItem("ovis:card-text:w7:p1"), parsedText("w8:p2")]).toEqual([null, "newer memory"]);

  store.setItem("ovis:card-text:w9:p1", cardPayload("w9:p1", "before race"));
  const race = withSetHook((k, v) => { store.setItem(k, v); if (k === "ovis:card-text:w10:p2") store.setItem("ovis:card-text:w9:p1", cardPayload("w9:p1", "written concurrently")); });
  carryPaneState("local", "w9:p1", "w10:p2", new ComposerDraftStore(race), race);
  expect([parsedText("w10:p2"), parsedText("w9:p1")]).toEqual(["before race", "written concurrently"]);

  store.setItem("ovis:card-text:w11:p1", cardPayload("w11:p1", "seen here"));
  expect(heldCardTextFor("w11:p1", storage)?.text).toBe("seen here");
  store.setItem("ovis:card-text:w11:p1", cardPayload("w11:p1", "typed in another tab"));
  carryPaneState("local", "w11:p1", "w12:p2", drafts, storage);
  expect([parsedText("w12:p2"), heldCardTextFor("w12:p2", storage)?.text, store.getItem("ovis:card-text:w11:p1")]).toEqual(["typed in another tab", "typed in another tab", null]);

  store.setItem("ovis:card-text:w13:p1", cardPayload("w13:p1", "carried by the other tab"));
  expect(heldCardTextFor("w13:p1", storage)?.text).toBe("carried by the other tab");
  store.removeItem("ovis:card-text:w13:p1");
  store.setItem("ovis:card-text:w14:p2", cardPayload("w14:p2", "carried by the other tab"));
  carryPaneState("local", "w13:p1", "w14:p2", drafts, storage);
  expect([getMemoryCardText("w13:p1"), heldCardTextFor("w14:p2", storage)?.text]).toEqual([undefined, "carried by the other tab"]);

  store.setItem("ovis:card-text:w15:p1", cardPayload("w15:p1", "answered elsewhere"));
  expect(heldCardTextFor("w15:p1", storage)?.text).toBe("answered elsewhere");
  store.removeItem("ovis:card-text:w15:p1");
  carryPaneState("local", "w15:p1", "w16:p2", drafts, storage);
  expect([store.getItem("ovis:card-text:w16:p2"), getMemoryCardText("w15:p1"), getMemoryCardText("w16:p2")]).toEqual([null, undefined, undefined]);
});
