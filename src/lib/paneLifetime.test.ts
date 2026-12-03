import { describe, expect, it } from "bun:test";
import type { Machine } from "../../shared/machines.ts";
import type { HerdrPane, SessionSnapshot } from "../../shared/protocol.ts";
import { ComposerDraftStore } from "./composerDraft.ts";
import { DRAFT_TTL_MS } from "./draft.ts";
import { PaneLifetimes, UNSENT_UNDO_WINDOW_MS, type UndoTimers } from "./paneLifetime.ts";
import { PendingMessageStore } from "./pendingMessages.ts";
import { messageWithComments } from "./replyComments.ts";

class MemoryStorage implements Storage {
  readonly data = new Map<string, string>();
  refuse: string | null = null;
  get length(): number { return this.data.size; }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void {
    if (this.refuse !== null && key.startsWith(this.refuse)) throw new DOMException("full", "QuotaExceededError");
    this.data.set(key, value);
  }
  removeItem(key: string): void { this.data.delete(key); }
  clear(): void { this.data.clear(); }
}

const pane = (pane_id: string, label: string): HerdrPane => ({ pane_id, label } as HerdrPane);
const pc = (id: string, lifetime: string | undefined, panes: HerdrPane[] = [pane("w1:p1", "api")]): Machine =>
  ({ id, name: id, snapshot: { panes, ...(lifetime === undefined ? {} : { herdr_lifetime: lifetime }) } as unknown as SessionSnapshot } as Machine);
const title = (item: HerdrPane): string => item.label ?? item.pane_id;
let ids = 0;

function fakeClock() {
  let now = 0, nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const undoTimers: UndoTimers = {
    setTimeout(callback, delay) { const id = ++nextId; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout(id) { timers.delete(id as number); },
  };
  return {
    timers: undoTimers,
    pending: () => timers.size,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]); now = due[1].at; due[1].callback();
      }
      now = until;
    },
  };
}

const page = (storage: Storage, timers: UndoTimers = fakeClock().timers, now = () => 1_000): PaneLifetimes =>
  new PaneLifetimes(() => storage, now, () => `id-${++ids}`, timers);
const DRAFT = "ovis:composer-draft:w1:p1";
const unsentTexts = (l: PaneLifetimes) => l.unsent().map(({ text }) => text);
const unsentKinds = (l: PaneLifetimes) => l.unsent().map(({ kind, text }) => `${kind}:${text}`);
const withPending = (l: PaneLifetimes) => {
  const store = new PendingMessageStore(() => l.paneStorage, l);
  l.onRetire((m) => store.forget(m));
  return store;
};
const env = (timers?: UndoTimers) => {
  const storage = new MemoryStorage(), lifetimes = page(storage, timers);
  const obs = (lifetime: string | undefined, panes?: HerdrPane[]) => lifetimes.observe([pc("local", lifetime, panes)], title);
  return { storage, lifetimes, obs, reload: () => page(storage, timers) };
};

describe("pane state per herdr lifetime", () => {
  it("keeps a pane's reply comments for Recover unsent text when herdr is replaced, as the message they would have gone with (#3259)", () => {
    const { storage, lifetimes, obs } = env();
    const comments = [{ id: "c1", quote: "the retry loop", comment: "this should back off" }, { id: "c2", quote: "line 2", comment: "and this" }];
    obs("herdr-a");
    lifetimes.paneStorage.setItem(DRAFT, "please look at these");
    lifetimes.paneStorage.setItem("ovis:reply-comments:w1:p1", JSON.stringify(comments));
    obs("herdr-b");
    expect(storage.getItem("ovis:reply-comments:w1:p1")).toBeNull();
    expect(lifetimes.unsent().map(({ kind, text }) => ({ kind, text }))).toEqual(expect.arrayContaining([
      { kind: "message", text: "please look at these" },
      { kind: "message", text: messageWithComments(comments, "") },
    ]));
    expect(lifetimes.unsent()).toHaveLength(2);
  });

  it("keeps nothing for a pane with no reply comments, or a list that holds none", () => {
    const { lifetimes, obs } = env();
    obs("herdr-a");
    lifetimes.paneStorage.setItem("ovis:reply-comments:w1:p1", "[]");
    obs("herdr-b");
    expect(lifetimes.unsent()).toEqual([]);
  });

  it("keeps display-dismissed IDs on the same herdr without recovering their text, then retires only that lifetime's marks", () => {
    const { lifetimes, obs, reload } = env();
    obs("dismiss-herdr-a");
    const store = withPending(lifetimes);
    const copy = { id: "dismissed-id", request_id: 1, text: "already sent", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
    lifetimes.paneStorage.setItem(DRAFT, "keep this draft");
    store.accept("w1:p1", copy, "scope");
    expect(store.dismissCopy("w1:p1", copy.id)).toBe(true);
    const reloaded = reload(); reloaded.observe([pc("local", "dismiss-herdr-a")], title);
    const restored = new PendingMessageStore(() => reloaded.paneStorage, reloaded);
    restored.accept("w1:p1", copy, null);
    expect([restored.read("w1:p1"), reloaded.paneStorage.getItem(DRAFT)]).toEqual([[], "keep this draft"]);
    obs("dismiss-herdr-b");
    expect(unsentTexts(lifetimes)).toEqual(["keep this draft"]);
    store.accept("w1:p1", copy, null);
    expect(store.read("w1:p1")).toMatchObject([{ id: copy.id }]);
  });

  it("never offers a dismissed ID's text for recovery, also once a connection listed that row again", () => {
    const { lifetimes, obs } = env();
    obs("dismiss-live-a");
    const store = withPending(lifetimes);
    const copy = { id: "dismissed-live", request_id: 1, text: "dismissed once", state: "uncertain" as const, created_at: "2026-11-17T00:00:00Z" };
    store.accept("w1:p1", copy, "scope");
    expect(store.dismissCopy("w1:p1", copy.id)).toBe(true);
    store.publish("w1:p1", [copy, { ...copy, id: "still-queued", text: "never dismissed", state: "queued" }], [], "scope");
    expect(store.read("w1:p1").map((r) => r.id)).toEqual([copy.id, "still-queued"]);
    obs("dismiss-live-b");
    expect(unsentTexts(lifetimes)).toEqual(["never dismissed"]);
  });

  it("keeps a pane's state across server restarts on one herdr, and leaves a replaced herdr's text to recovery", () => {
    const { storage, lifetimes: first, obs, reload } = env();
    obs("herdr-a");
    first.paneStorage.setItem(DRAFT, "for the old pane");
    first.paneStorage.setItem("ovis:view:w1:p1", "chat");
    first.paneStorage.setItem("ovis:terminal-draft:w1:p1", JSON.stringify({ text: "echo ", at: 1_000 }));
    first.paneStorage.setItem(`ovis:composer-sending:${DRAFT}`, JSON.stringify({ sent: "x", at: 1_000 }));
    storage.setItem("ovis:terminal-line:remote:pc2:w1%3Ap1", "another PC's line");
    const reloaded = reload();
    reloaded.observe([pc("local", "herdr-a")], title);
    expect([reloaded.paneStorage.getItem(DRAFT), reloaded.paneStorage.getItem("ovis:view:w1:p1"), reloaded.unsent()]).toEqual(["for the old pane", "chat", []]);

    reloaded.observe([pc("local", "herdr-b", [pane("w1:p1", "a shell")])], title);
    for (const key of [DRAFT, "ovis:view:w1:p1", "ovis:terminal-draft:w1:p1", `ovis:composer-sending:${DRAFT}`]) {
      expect([reloaded.paneStorage.getItem(key), storage.getItem(key)]).toEqual([null, null]);
    }
    expect(reloaded.unsent().map(({ machine_id, pane_id, pane_title, kind, text }) => ({ machine_id, pane_id, pane_title, kind, text })).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { machine_id: "local", pane_id: "w1:p1", pane_title: "api", kind: "held", text: "echo " },
      { machine_id: "local", pane_id: "w1:p1", pane_title: "api", kind: "message", text: "for the old pane" },
    ]);
    expect(storage.getItem("ovis:terminal-line:remote:pc2:w1%3Ap1")).toBe("another PC's line");
    reloaded.paneStorage.setItem(DRAFT, "for the new pane");
    expect(reload().paneStorage.getItem(DRAFT)).toBeNull();
    const next = reload();
    next.observe([pc("local", "herdr-b")], title);
    expect(next.paneStorage.getItem(DRAFT)).toBe("for the new pane");
  });

  it("offers a replaced herdr's card text in recovery after a reload, and a tab behind another never overwrites the current herdr's", () => {
    const CARD = "ovis:card-text:w1:p1";
    const card = (text: string) => JSON.stringify({ machineId: "local", paneId: "w1:p1", session: "session-a", promptId: "q1", text });
    const { storage, lifetimes: old, obs, reload } = env();
    obs("herdr-a");
    old.paneStorage.setItem(CARD, card("my unsent card answer"));
    const reloaded = reload();
    reloaded.observe([pc("local", "herdr-b")], title);
    expect(reloaded.paneStorage.getItem(CARD)).toBeNull();
    expect(reloaded.unsent().map(({ pane_id, kind, text }) => ({ pane_id, kind, text }))).toEqual([{ pane_id: "w1:p1", kind: "message", text: "my unsent card answer" }]);
    reloaded.paneStorage.setItem(CARD, card("new runtime answer"));
    old.paneStorage.setItem(CARD, card("stale tab answer"));
    expect([storage.getItem(CARD), old.paneStorage.getItem(CARD)]).toEqual([card("new runtime answer"), card("stale tab answer")]);
  });

  it("keeps a PC whose snapshots name no lifetime in the page: never stored, kept across reconnects, recoverable once one is named", () => {
    const { storage, lifetimes, obs } = env();
    obs(undefined);
    lifetimes.paneStorage.setItem(DRAFT, "typed under an older bridge");
    lifetimes.paneStorage.setItem("ovis:view:w1:p1", "chat");
    expect([...storage.data.keys()]).toEqual([]);
    obs(undefined);
    expect(lifetimes.paneStorage.getItem(DRAFT)).toBe("typed under an older bridge");
    obs("herdr-a");
    expect(lifetimes.paneStorage.getItem(DRAFT)).toBeNull();
    expect(unsentKinds(lifetimes)).toEqual(["message:typed under an older bridge"]);
  });

  it("leaves an older bridge's pane state to recovery in the next page when the app replaces this one, never sent, taken once", () => {
    const { storage, lifetimes: leaving, reload } = env(), HELD = "ovis:terminal-draft:remote:pc2:w1%3Ap1";
    leaving.observe([pc("local", undefined), pc("pc2", undefined)], title);
    leaving.paneStorage.setItem(DRAFT, "typed under an older bridge");
    leaving.paneStorage.setItem("ovis:terminal-line:w1:p1", "git status");
    leaving.paneStorage.setItem(HELD, JSON.stringify({ text: "echo ", at: 1_000 }));
    leaving.carry();
    expect(storage.getItem(DRAFT)).toBeNull();

    const back = reload(), drafts = new ComposerDraftStore(() => back.paneStorage);
    back.onRetire((m) => drafts.forget(m));
    back.observe([pc("local", undefined)], title);
    expect([drafts.read(DRAFT), back.paneStorage.getItem("ovis:terminal-line:w1:p1")]).toEqual([{ text: "", sending: false }, null]);
    expect(back.unsent().map(({ machine_id, kind, text }) => ({ machine_id, kind, text })).sort((x, y) => x.kind.localeCompare(y.kind))).toEqual([
      { machine_id: "local", kind: "line", text: "git status" },
      { machine_id: "local", kind: "message", text: "typed under an older bridge" },
    ]);
    back.observe([pc("pc2", "herdr-a")], title);
    expect(back.paneStorage.getItem(HELD)).toBeNull();
    expect(back.unsent().filter((i) => i.machine_id === "pc2").map(({ kind, text }) => `${kind}:${text}`)).toEqual(["held:echo "]);
    expect([...storage.data.keys()].filter((k) => k.startsWith("ovis:pane-carried:"))).toEqual([]);
    const again = reload();
    again.observe([pc("local", undefined), pc("pc2", undefined)], title);
    expect(again.unsent()).toHaveLength(3);
  });

  it("says whether a replaced page's pane state reached storage: nothing to hand over is done, and a refused write leaves it with this page", () => {
    const { storage, lifetimes: leaving, obs } = env();
    storage.refuse = "ovis:pane-carried:";
    expect(leaving.carry()).toBe(true);
    obs(undefined);
    leaving.paneStorage.setItem(DRAFT, "typed under an older bridge");
    expect([leaving.carry(), leaving.paneStorage.getItem(DRAFT)]).toEqual([false, "typed under an older bridge"]);
    storage.refuse = null;
    expect(leaving.carry()).toBe(true);
  });

  it("never puts a carried draft into the pane that reuses its ID after herdr was replaced under a PC naming no herdr", () => {
    const { lifetimes: leaving, obs, reload } = env();
    obs(undefined, [pane("w1:p1", "claude on repo-a")]);
    leaving.paneStorage.setItem(DRAFT, "rm -rf build and redeploy repo-a");
    leaving.carry();
    const back = reload(), drafts = new ComposerDraftStore(() => back.paneStorage);
    back.onRetire((m) => drafts.forget(m));
    back.observe([pc("local", undefined, [pane("w1:p1", "codex on repo-b")])], title);
    expect(drafts.read(DRAFT).text).toBe("");
    expect(back.unsent().map(({ pane_id, kind, text }) => ({ pane_id, kind, text }))).toEqual([{ pane_id: "w1:p1", kind: "message", text: "rm -rf build and redeploy repo-a" }]);
  });

  it("brings a carried message an older bridge took with no receipt back once, in recovery, never in the reused pane id (#2172)", () => {
    const { lifetimes: leaving, obs, reload } = env(), pending = withPending(leaving);
    obs(undefined);
    pending.keepUnconfirmed("w1:p1", "deploy the fix");
    leaving.carry();
    const back = reload(), after = withPending(back);
    back.observe([pc("local", undefined)], title);
    expect(after.read("w1:p1")).toEqual([]);
    expect(back.unsent().map(({ pane_id, kind, text }) => ({ pane_id, kind, text }))).toEqual([{ pane_id: "w1:p1", kind: "pending", text: "deploy the fix" }]);
  });

  it("brings two carried held messages with the same words back as two recovery items (#3990)", () => {
    const { lifetimes: leaving, obs, reload } = env();
    obs(undefined);
    leaving.paneStorage.setItem("ovis:pending:w1:p1", JSON.stringify({ version: 1, messages: [{ id: "one", text: "yes" }, { id: "two", text: "yes" }] }));
    leaving.carry();
    const back = reload(), after = withPending(back);
    back.observe([pc("local", undefined)], title);
    expect([after.read("w1:p1"), unsentKinds(back)]).toEqual([[], ["pending:yes", "pending:yes"]]);
  });

  it("keeps two held messages with the same text, stored before any herdr was named, as two recovery items once one is (#3990)", () => {
    const { storage, lifetimes, obs } = env();
    obs(undefined);
    storage.setItem("ovis:pending:w1:p1", JSON.stringify({ version: 1, messages: [{ id: "one", text: "yes" }, { id: "two", text: "yes" }] }));
    storage.setItem("ovis:queue:w1:p1", "carry this too");
    obs("herdr-a");
    expect(storage.getItem("ovis:pending:w1:p1")).toBeNull();
    expect(lifetimes.unsent().filter((i) => i.kind === "pending" && i.text === "yes")).toHaveLength(2);
  });

  it("keeps the record an unconfirmed row already has, and makes one more for a second row with the same text (#3990)", () => {
    const { lifetimes, obs } = env(), pending = withPending(lifetimes);
    obs(undefined);
    pending.keepUnconfirmed("w1:p1", "yes");
    const [kept] = lifetimes.unsent();
    pending.accept("w1:p1", { id: "two", request_id: 1, text: "yes", state: "queued", created_at: "2026-10-06T00:00:00Z" }, null);
    obs("herdr-a");
    expect([pending.read("w1:p1"), unsentKinds(lifetimes)]).toEqual([[], ["pending:yes", "pending:yes"]]);
    expect(lifetimes.unsent().map(({ id }) => id)).toContain(kept!.id);
  });

  it("keeps two same-text rows storage refused as two recovery items when herdr is replaced, one of them the record kept before (#4144)", () => {
    const { storage, lifetimes, obs } = env(), pending = withPending(lifetimes);
    obs("herdr-a");
    const kept = lifetimes.keep("local", "w1:p1", "pending", "yes");
    storage.refuse = "ovis:pending:";
    pending.accept("w1:p1", { id: "one", request_id: 1, text: "yes", state: "held", created_at: "2026-11-28T00:00:00Z" }, null);
    pending.accept("w1:p1", { id: "two", request_id: 2, text: "yes", state: "held", created_at: "2026-11-28T00:00:01Z" }, null);
    expect(pending.isUnsaved("w1:p1")).toBe(true);
    obs("herdr-b");
    expect([pending.read("w1:p1"), unsentKinds(lifetimes)]).toEqual([[], ["pending:yes", "pending:yes"]]);
    expect(lifetimes.unsent().map(({ id }) => id)).toContain(kept!);
  });

  it("keeps no held input past its age in the carry, when the page leaves or when the next one takes it", () => {
    const { storage, lifetimes: leaving } = env();
    const carried = () => storage.getItem("ovis:pane-carried:") ?? "";
    leaving.observe([pc("local", undefined), pc("pc2", undefined)], title);
    leaving.paneStorage.setItem("ovis:terminal-draft:w1:p1", JSON.stringify({ text: "typed a day ago", at: 1_000 - DRAFT_TTL_MS - 1 }));
    leaving.paneStorage.setItem("ovis:terminal-draft:remote:pc2:w1%3Ap1", JSON.stringify({ text: "typed just now", at: 1_000 }));
    leaving.carry();
    expect(carried()).not.toContain("typed a day ago");
    expect(carried()).toContain("typed just now");
    const later = page(storage, undefined, () => 1_001 + DRAFT_TTL_MS);
    later.observe([pc("local", undefined)], title);
    expect([storage.getItem("ovis:pane-carried:"), later.unsent()]).toEqual([null, []]);
  });

  it("leaves the stored state alone in a page that is behind another tab, and keeps that page's own typing for recovery", () => {
    const { storage, lifetimes: ahead, reload } = env(), behind = reload();
    for (const tab of [ahead, behind]) tab.observe([pc("local", "herdr-a")], title);
    ahead.observe([pc("local", "herdr-b")], title);
    ahead.observe([pc("local", "herdr-c")], title);
    ahead.paneStorage.setItem(DRAFT, "for herdr-c's pane");
    behind.observe([pc("local", "herdr-a")], title);
    expect(behind.paneStorage.getItem(DRAFT)).toBeNull();
    behind.paneStorage.setItem(DRAFT, "typed while behind");
    behind.observe([pc("local", "herdr-b")], title);
    expect(storage.getItem(DRAFT)).toBe("for herdr-c's pane");
    behind.observe([pc("local", "herdr-c")], title);
    expect([behind.paneStorage.getItem(DRAFT), unsentTexts(behind)]).toEqual(["for herdr-c's pane", ["typed while behind"]]);
  });

  it("leaves held and unconfirmed chat messages to recovery too, one record per message", () => {
    const { storage, lifetimes, obs } = env();
    obs("herdr-a");
    storage.setItem("ovis:pending:w1:p1", JSON.stringify({ version: 1, messages: [{ id: "1", text: "deploy it" }, { id: "2", text: "and tag it" }] }));
    storage.setItem("ovis:queue:w1:p1", "an older queued line");
    obs("herdr-b");
    expect([storage.getItem("ovis:pending:w1:p1"), storage.getItem("ovis:queue:w1:p1")]).toEqual([null, null]);
    expect(unsentKinds(lifetimes).sort()).toEqual(["pending:an older queued line", "pending:and tag it", "pending:deploy it"]);
  });

  it("keeps a message an older bridge took with no receipt for recovery across a reload, never back in the reused pane id (#2172)", () => {
    const { lifetimes, obs, reload } = env(), pending = withPending(lifetimes);
    obs(undefined);
    pending.keepUnconfirmed("w1:p1", "deploy the fix");
    expect(pending.read("w1:p1")).toMatchObject([{ text: "deploy the fix", state: "uncertain" }]);
    const reloaded = reload(), after = new PendingMessageStore(() => reloaded.paneStorage, reloaded);
    reloaded.observe([pc("local", undefined)], title);
    expect(after.read("w1:p1")).toEqual([]);
    expect(reloaded.unsent().map(({ machine_id, pane_id, pane_title, kind, text }) => ({ machine_id, pane_id, pane_title, kind, text })))
      .toEqual([{ machine_id: "local", pane_id: "w1:p1", pane_title: "api", kind: "pending", text: "deploy the fix" }]);
    obs("herdr-a");
    expect([pending.read("w1:p1"), unsentTexts(lifetimes)]).toEqual([[], ["deploy the fix"]]);
  });

  it("gives each unconfirmed row its own recovery record: discarding one never takes another tab's, or an older one with the same words", () => {
    const { storage, lifetimes: a, reload } = env(), b = reload();
    const [pendingA, pendingB] = [new PendingMessageStore(() => a.paneStorage, a), new PendingMessageStore(() => b.paneStorage, b)];
    for (const tab of [a, b]) tab.observe([pc("local", undefined)], title);
    storage.setItem("ovis:unsent:older", JSON.stringify({ machine_id: "local", pane_id: "w1:p1", kind: "pending", text: "yes", at: 1 }));
    pendingA.keepUnconfirmed("w1:p1", "yes"); pendingB.keepUnconfirmed("w1:p1", "yes");
    expect(a.unsent()).toHaveLength(3);
    pendingA.removeCopy("w1:p1", pendingA.read("w1:p1")[0]!.id);
    const reloaded = reload();
    reloaded.observe([pc("local", undefined)], title);
    expect(unsentTexts(reloaded)).toEqual(["yes", "yes"]);
    expect(reloaded.unsent().some((i) => i.id === "older")).toBe(true);
  });

  it("drops the recovery copy of an unconfirmed row discarded in the same page, and makes one for a stored PC only when storage refuses the row", () => {
    const { lifetimes, obs } = env(), pending = new PendingMessageStore(() => lifetimes.paneStorage, lifetimes);
    obs(undefined, [pane("w1:p1", "api"), pane("w1:p2", "web")]);
    pending.keepUnconfirmed("w1:p1", "yes"); pending.keepUnconfirmed("w1:p1", "yes"); pending.keepUnconfirmed("w1:p2", "no");
    const pairs = () => lifetimes.unsent().map(({ pane_id, text }) => `${pane_id}=${text}`).sort();
    expect(pairs()).toEqual(["w1:p1=yes", "w1:p1=yes", "w1:p2=no"]);
    const [first, second] = pending.read("w1:p1");
    pending.removeCopy("w1:p1", first!.id); expect(pairs()).toEqual(["w1:p1=yes", "w1:p2=no"]);
    pending.removeCopy("w1:p1", second!.id); expect([pairs(), lifetimes.undoable()]).toEqual([["w1:p2=no"], []]);

    const full = env(), unsaved = new PendingMessageStore(() => full.lifetimes.paneStorage, full.lifetimes);
    full.obs("herdr-a"); full.storage.refuse = "ovis:pending:";
    unsaved.keepUnconfirmed("w1:p1", "deploy the fix");
    expect([unsaved.isUnsaved("w1:p1"), unsentKinds(full.lifetimes)]).toEqual([true, ["pending:deploy the fix"]]);

    const stored = env(), kept = new PendingMessageStore(() => stored.lifetimes.paneStorage, stored.lifetimes);
    stored.obs("herdr-a"); kept.keepUnconfirmed("w1:p1", "deploy the fix");
    expect(stored.lifetimes.unsent()).toEqual([]);
    expect(new PendingMessageStore(() => stored.lifetimes.paneStorage, stored.lifetimes).read("w1:p1")).toMatchObject([{ text: "deploy the fix", state: "uncertain" }]);
  });

  it("drops an unconfirmed row's recovery copy once storage takes the row on the same herdr, so a reload offers it once", () => {
    const { storage, lifetimes, obs, reload } = env(), pending = withPending(lifetimes);
    storage.refuse = "ovis:pane-lifetime:";
    obs("herdr-a");
    pending.keepUnconfirmed("w1:p1", "deploy the fix");
    expect(unsentTexts(lifetimes)).toEqual(["deploy the fix"]);
    storage.refuse = null;
    obs("herdr-a");
    expect(lifetimes.stored("local")).toBe(true);
    const reloaded = reload(); reloaded.observe([pc("local", "herdr-a")], title);
    expect(new PendingMessageStore(() => reloaded.paneStorage, reloaded).read("w1:p1")).toMatchObject([{ text: "deploy the fix", state: "uncertain" }]);
    expect(reloaded.unsent()).toEqual([]);
  });

  it("drops the recovery copy of a row storage refused once a later write saves it, so a reload offers it once", () => {
    const { storage, lifetimes, obs, reload } = env(), pending = withPending(lifetimes);
    obs("herdr-a");
    storage.refuse = "ovis:pending:";
    pending.keepUnconfirmed("w1:p1", "first");
    expect(unsentTexts(lifetimes)).toEqual(["first"]);
    storage.refuse = null;
    pending.keepUnconfirmed("w1:p1", "second");
    expect([lifetimes.unsent(), lifetimes.undoable()]).toEqual([[], []]);
    const reloaded = reload(); reloaded.observe([pc("local", "herdr-a")], title);
    const after = new PendingMessageStore(() => reloaded.paneStorage, reloaded);
    const [first] = after.read("w1:p1");
    expect(after.read("w1:p1").map(({ text }) => text)).toEqual(["first", "second"]);
    after.removeCopy("w1:p1", first!.id);
    expect([after.read("w1:p1").map(({ text }) => text), reloaded.unsent()]).toEqual([["second"], []]);
  });

  it("never rolls the stored state back to a herdr it outlived, and follows one that came after", () => {
    const { storage, lifetimes: ahead, obs, reload } = env();
    obs("herdr-a"); obs("herdr-b");
    ahead.paneStorage.setItem(DRAFT, "for herdr-b's pane");
    const stale = reload();
    stale.observe([pc("local", "herdr-a")], title);
    expect([storage.getItem(DRAFT), stale.paneStorage.getItem(DRAFT)]).toEqual(["for herdr-b's pane", null]);
    stale.observe([pc("local", "herdr-c")], title);
    expect([stale.stored("local"), unsentTexts(stale)]).toEqual([true, ["for herdr-b's pane"]]);
  });

  it("sends text an earlier release stored, for a herdr nothing proves, to recovery, and keeps its lenses", () => {
    const { storage, lifetimes, obs, reload } = env();
    storage.setItem(DRAFT, "typed before this release");
    storage.setItem("ovis:view:w1:p1", "chat");
    storage.setItem("ovis:terminal-draft:w1:p1", JSON.stringify({ text: "echo ", at: 1_000 }));
    storage.setItem(`ovis:composer-sending:${DRAFT}`, JSON.stringify({ sent: "x", at: 1_000 }));
    obs("herdr-a");
    expect([lifetimes.paneStorage.getItem(DRAFT), storage.getItem(`ovis:composer-sending:${DRAFT}`), lifetimes.paneStorage.getItem("ovis:view:w1:p1"), storage.getItem("ovis:pane-lifetime:local")])
      .toEqual([null, null, "chat", "herdr-a"]);
    expect(unsentKinds(lifetimes).sort()).toEqual(["held:echo ", "message:typed before this release"]);
    const reloaded = reload();
    reloaded.observe([pc("local", "herdr-a")], title);
    reloaded.paneStorage.setItem(DRAFT, "typed after");
    reload().observe([pc("local", "herdr-a")], title);
    expect([storage.getItem(DRAFT), reloaded.unsent().length]).toEqual(["typed after", 2]);
  });

  it("gives the panes of a snapshot naming no herdr none of the stored state, gives the proven state back once that herdr is named again, and leaves what was typed meanwhile to recovery", () => {
    const { storage, lifetimes, obs } = env();
    obs("herdr-a");
    lifetimes.paneStorage.setItem(DRAFT, "for herdr a's pane");
    obs(undefined);
    expect(lifetimes.paneStorage.getItem(DRAFT)).toBeNull();
    lifetimes.paneStorage.setItem("ovis:terminal-line:w1:p1", "typed meanwhile");
    expect([storage.getItem(DRAFT), storage.getItem("ovis:terminal-line:w1:p1")]).toEqual(["for herdr a's pane", null]);
    obs("herdr-a");
    expect([lifetimes.paneStorage.getItem(DRAFT), lifetimes.paneStorage.getItem("ovis:terminal-line:w1:p1"), unsentTexts(lifetimes)]).toEqual(["for herdr a's pane", null, ["typed meanwhile"]]);
    obs(undefined);
    lifetimes.paneStorage.setItem("ovis:terminal-line:w1:p2", "typed while unproven");
    obs("herdr-b");
    expect([lifetimes.paneStorage.getItem(DRAFT), lifetimes.paneStorage.getItem("ovis:terminal-line:w1:p1"), lifetimes.paneStorage.getItem("ovis:terminal-line:w1:p2")]).toEqual([null, null, null]);
    expect(unsentTexts(lifetimes).sort()).toEqual(["for herdr a's pane", "typed meanwhile", "typed while unproven"]);
    obs("herdr-a");
    expect(lifetimes.generation("local")).toBe("herdr-b");
  });

  it("settles a send begun for a pane of the herdr before nothing in the draft its pane ID holds now", () => {
    const { lifetimes, obs } = env();
    const drafts = new ComposerDraftStore(() => lifetimes.paneStorage, undefined, () => lifetimes.generation("local"));
    lifetimes.onRetire((m) => drafts.forget(m, lifetimes));
    obs("herdr-a");
    drafts.set(DRAFT, "deploy", "replace");
    expect(drafts.begin(DRAFT, "deploy")).toBe(true);
    const send = drafts.sendOf(DRAFT);
    obs("herdr-b");
    expect(drafts.read(DRAFT).sending).toBe(false);
    drafts.set(DRAFT, "deploy new target", "replace");
    expect(drafts.begin(DRAFT, "deploy new target")).toBe(true);
    const next = drafts.sendOf(DRAFT);
    expect(drafts.settle(DRAFT, "deploy", send)).toBeNull();
    drafts.end(DRAFT, send);
    expect(drafts.read(DRAFT)).toEqual({ text: "deploy new target", sending: true });
    expect(drafts.settle(DRAFT, "deploy new target", next)).toEqual({ text: "", edited: false });
    drafts.end(DRAFT, next);
    expect(drafts.read(DRAFT).sending).toBe(false);
  });

  it("keeps text in this page for recovery when storage refuses its record, or refused the edit itself", () => {
    const { storage, lifetimes, obs } = env(), drafts = new ComposerDraftStore(() => lifetimes.paneStorage);
    lifetimes.onRetire((m) => drafts.forget(m, lifetimes));
    obs("herdr-a");
    storage.setItem("ovis:terminal-line:w1:p1", "make release");
    storage.refuse = DRAFT; drafts.set(DRAFT, "an edit storage refused", "replace");
    storage.refuse = "ovis:unsent:"; obs("herdr-b");
    expect([storage.getItem("ovis:terminal-line:w1:p1"), unsentKinds(lifetimes).sort()]).toEqual([null, ["line:make release", "message:an edit storage refused"]]);
    lifetimes.discard(lifetimes.unsent()[0]!.id);
    expect(lifetimes.unsent()).toHaveLength(1);
  });

  it("stores what the page kept while storage refused its record once storage takes it on the same herdr, leaving only another tab's text to recovery", () => {
    const { storage, lifetimes, obs } = env(), panes = [pane("w1:p1", "api"), pane("w1:p2", "web")];
    storage.refuse = "ovis:pane-lifetime:";
    obs("herdr-a", panes);
    expect(lifetimes.stored("local")).toBe(false);
    lifetimes.paneStorage.setItem("ovis:terminal-draft:w1:p1", JSON.stringify({ text: "echo held", at: 1_000 }));
    lifetimes.paneStorage.setItem("ovis:view:w1:p1", "chat");
    lifetimes.paneStorage.setItem("ovis:terminal-line:w1:p2", "typed here");
    storage.refuse = null;
    storage.setItem("ovis:pane-lifetime:local", "herdr-a");
    storage.setItem("ovis:terminal-line:w1:p2", "typed in another tab");
    obs("herdr-a", panes);
    expect([lifetimes.stored("local"), storage.getItem("ovis:terminal-draft:w1:p1"), storage.getItem("ovis:view:w1:p1"), storage.getItem("ovis:terminal-line:w1:p2"), unsentKinds(lifetimes)])
      .toEqual([true, JSON.stringify({ text: "echo held", at: 1_000 }), "chat", "typed in another tab", ["line:typed here"]]);
  });

  it("follows a runtime switch back to a herdr the page left, and never shows one runtime's draft in the other's pane", () => {
    const { lifetimes, obs } = env();
    obs("herdr-tui"); lifetimes.runtimeSwitched("local"); obs("herdr-core");
    lifetimes.paneStorage.setItem(DRAFT, "typed on core p1");
    lifetimes.runtimeSwitched("local"); obs("herdr-tui");
    expect([lifetimes.generation("local"), lifetimes.stored("local"), lifetimes.paneStorage.getItem(DRAFT)]).toEqual(["herdr-tui", true, null]);
    lifetimes.paneStorage.setItem(DRAFT, "typed on herdr p1");
    lifetimes.runtimeSwitched("local"); obs("herdr-core");
    expect([lifetimes.generation("local"), lifetimes.paneStorage.getItem(DRAFT), unsentTexts(lifetimes).sort()]).toEqual(["herdr-core", null, ["typed on core p1", "typed on herdr p1"]]);
  });

  it("lets another page follow a switch back too, once storage says the switching page cleared its history", () => {
    const { lifetimes: clicked, reload } = env(), other = reload();
    for (const l of [clicked, other]) l.observe([pc("local", "herdr-tui")], title);
    for (const l of [clicked, other]) l.observe([pc("local", "herdr-core")], title);
    other.paneStorage.setItem(DRAFT, "core draft");
    clicked.runtimeSwitched("local");
    other.storageChanged("ovis:pane-lifetimes-retired:local");
    for (const l of [clicked, other]) l.observe([pc("local", "herdr-tui")], title);
    expect([other.generation("local"), other.paneStorage.getItem(DRAFT), unsentTexts(other)]).toEqual(["herdr-tui", null, ["core draft"]]);
  });

  it("lets a page on another device follow a switch back once its health names the runtime, in storage too", () => {
    const { storage, lifetimes: device, obs, reload } = env();
    obs("herdr-tui"); obs("herdr-core");
    device.paneStorage.setItem(DRAFT, "for core");
    device.runtimeChanged("local"); obs("herdr-tui");
    expect([device.generation("local"), device.stored("local"), device.paneStorage.getItem(DRAFT)]).toEqual(["herdr-tui", true, null]);
    device.paneStorage.setItem(DRAFT, "for tui");
    expect(reload().paneStorage.getItem(DRAFT) ?? storage.getItem(DRAFT)).toBe("for tui");
    expect(unsentTexts(device)).toEqual(["for core"]);
  });

  it("follows a switch back on another device when its roster comes before its health", () => {
    const { lifetimes: device, obs } = env();
    obs("herdr-tui"); obs("herdr-core");
    device.paneStorage.setItem(DRAFT, "core draft");
    obs("herdr-tui"); device.runtimeChanged("local");
    expect([device.generation("local"), device.paneStorage.getItem(DRAFT), unsentTexts(device)]).toEqual(["herdr-tui", null, ["core draft"]]);
  });

  it("takes a read from a herdr the page already moved on from as stale, not as a herdr to go back to", () => {
    const { storage, lifetimes, obs } = env();
    obs("herdr-a"); lifetimes.paneStorage.setItem(DRAFT, "for herdr a's pane");
    lifetimes.observe([pc("local", "herdr-b")]);
    lifetimes.paneStorage.setItem(DRAFT, "for herdr b's pane");
    obs("herdr-a");
    expect([lifetimes.generation("local"), lifetimes.stored("local"), storage.getItem(DRAFT)]).toEqual(["herdr-b", true, "for herdr b's pane"]);
    expect(lifetimes.unsent().map(({ text, pane_title }) => `${pane_title}:${text}`)).toEqual(["api:for herdr a's pane"]);
  });

  it("empties a draft store's copy in the render that names another herdr, and Discard removes recovered text", () => {
    const { lifetimes, obs } = env(), drafts = new ComposerDraftStore(() => lifetimes.paneStorage);
    lifetimes.onRetire((m) => drafts.forget(m, lifetimes));
    obs("herdr-a"); drafts.set(DRAFT, "half a sentence", "replace");
    expect(drafts.read(DRAFT).text).toBe("half a sentence");
    obs("herdr-b");
    expect(drafts.read(DRAFT).text).toBe("");
    const [kept] = lifetimes.unsent();
    expect(kept?.text).toBe("half a sentence");
    lifetimes.discard(kept!.id);
    expect(lifetimes.unsent()).toEqual([]);
  });
});

it("keeps the agent-only flag of a retired draft and of each retired queued message", () => {
  const { lifetimes, obs } = env();
  obs("herdr-a");
  lifetimes.paneStorage.setItem(DRAFT, "rm backup.txt");
  lifetimes.paneStorage.setItem("ovis:composer-agent-only:w1:p1", "1");
  lifetimes.paneStorage.setItem("ovis:pending:w1:p1", JSON.stringify({ version: 1, messages: [
    { id: "1", text: "queued for the agent", agent_only: true, state: "held", request_id: 1, created_at: "now" },
    { id: "2", text: "queued plainly", state: "held", request_id: 2, created_at: "now" },
  ] }));
  obs("herdr-b");
  const flag = (text: string) => lifetimes.unsent().find((i) => i.text === text)?.agent_only;
  expect([flag("rm backup.txt"), flag("queued for the agent"), flag("queued plainly")]).toEqual([true, true, undefined]);
});

it("allows restoring a discarded unsent text record so an accidental discard can be undone (G-007)", () => {
  const { lifetimes, obs } = env();
  obs("herdr-a"); lifetimes.paneStorage.setItem(DRAFT, "recover me after discard"); obs("herdr-b");
  const [item] = lifetimes.unsent();
  expect(item?.text).toBe("recover me after discard");
  expect([lifetimes.discard(item!.id)?.id, lifetimes.unsent(), lifetimes.undoable().map((u) => u.id)]).toEqual([item!.id, [], [item!.id]]);
  expect([lifetimes.restore(item!.id), lifetimes.undoable(), unsentTexts(lifetimes)]).toEqual([true, [], ["recover me after discard"]]);
});

it("keeps a discarded draft restorable in place for the undo window, then drops it for good (G-007)", () => {
  const clock = fakeClock(), { storage, lifetimes } = env(clock.timers);
  for (const n of [1, 2, 3, 4]) storage.setItem(`ovis:unsent:qa-${n}`, JSON.stringify({ machine_id: "local", pane_id: `w1:p${n}`, kind: "message", text: `draft ${n}`, at: n * 1_000 }));
  const target = lifetimes.unsent().find((i) => i.id === "qa-2")!;
  expect(target.text).toBe("draft 2");
  lifetimes.discard(target.id);
  expect([lifetimes.unsent().length, storage.getItem("ovis:unsent:qa-2"), lifetimes.undoable().map(({ id, text }) => ({ id, text }))])
    .toEqual([3, null, [{ id: "qa-2", text: "draft 2" }]]);
  clock.advance(UNSENT_UNDO_WINDOW_MS - 1);
  expect([lifetimes.undoable().length, lifetimes.restore(target.id), clock.pending(), lifetimes.undoable(), lifetimes.unsent().find((i) => i.id === "qa-2"), lifetimes.unsent().length])
    .toEqual([1, true, 0, [], target, 4]);
  lifetimes.discard(target.id);
  const changes: number[] = [];
  lifetimes.subscribe(() => changes.push(lifetimes.undoable().length));
  clock.advance(UNSENT_UNDO_WINDOW_MS - 1);
  expect(lifetimes.undoable()).toHaveLength(1);
  clock.advance(1);
  expect([changes, lifetimes.undoable(), lifetimes.restore(target.id), lifetimes.unsent().map((i) => i.id), storage.getItem("ovis:unsent:qa-2")])
    .toEqual([[0], [], false, ["qa-4", "qa-3", "qa-1"], null]);
  lifetimes.discard("qa-3", 0);
  expect([lifetimes.undoable(), clock.pending(), lifetimes.unsent().length]).toEqual([[], 0, 2]);
});
