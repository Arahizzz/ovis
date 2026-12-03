import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { sheetStep } from "./historyKeys.ts";
import { stubGlobals, withGlobals, withProperties } from "./test-helpers.ts";

function fakeWindow() {
  const stack: unknown[] = [null];
  const urls = ["https://ovis.test/"];
  let index = 0;
  const listeners: Array<(event: { state: unknown }) => void> = [];
  // an entry keeps its address unless the write names one, as the browser's history does
  const resolve = (url: string | undefined) => url === undefined ? urls[index]! : new URL(url, urls[index]).href;
  const history = {
    get state() { return stack[index]; },
    pushState(state: unknown, _unused?: string, url?: string) { const next = resolve(url); stack.splice(index + 1); urls.splice(index + 1); stack.push(state); urls.push(next); index += 1; },
    replaceState(state: unknown, _unused?: string, url?: string) { stack[index] = state; urls[index] = resolve(url); },
    go(by: number) { index = Math.max(0, Math.min(stack.length - 1, index + by)); queueMicrotask(() => { for (const l of listeners) l({ state: stack[index] }); }); },
  };
  const window = { history, addEventListener(type: string, l: (e: { state: unknown }) => void) { if (type === "popstate") listeners.push(l); } };
  const held = () => stack.slice(0, index + 1).map((s) => (s as Record<string, unknown> | null)?.["ovis:settings"] ?? null);
  const here = () => new URL(urls[index]!);
  const location = { get href() { return here().href; }, get pathname() { return here().pathname; }, get search() { return here().search; }, get hash() { return here().hash; } };
  const addresses = () => urls.slice(0, index + 1).map((url) => { const { pathname, search, hash } = new URL(url); return `${pathname}${search}${hash}`; });
  const visit = (url: string) => { urls[index] = new URL(url, urls[index]).href; };
  return { window, held, location, addresses, visit };
}

const fake = fakeWindow();
const h = fake.window.history;
const restoreInitial = stubGlobals({ window: fake.window });
// a copy of its own: the module listens on the window it loads with, and another file may have loaded it first
const modulePath = "./settingsHistory.ts?settings-history-test";
const { outsideSettings, recordSettings, settingsEntry, settingsLevels, settingsSteppedOff }: typeof import("./settingsHistory.ts") = await import(modulePath);
const settled = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => queueMicrotask(() => resolve(undefined))); };
const apply = async (levels: Parameters<typeof recordSettings>[0]) => { recordSettings(levels); await settled(); };
const go = async (by: number) => { h.go(by); await settled(); };
const resetStack = () => go(-(fake.held().length - 1));

describe("settingsLevels", () => {
  it("makes a phone's list a step of its own, under the page and the key bar editor", () => {
    expect(settingsLevels(true, null, false)).toEqual([{ page: null, keyBar: false }]);
    expect(settingsLevels(true, "chat", false)).toEqual([{ page: null, keyBar: false }, { page: "chat", keyBar: false }]);
    expect(settingsLevels(true, "terminal", true)).toEqual([{ page: null, keyBar: false }, { page: "terminal", keyBar: false }, { page: "terminal", keyBar: true }]);
  });

  it("opens a wider dialog on its page: one step, and the key bar editor a second", () => {
    expect(settingsLevels(false, "appearance", false)).toEqual([{ page: "appearance", keyBar: false }]);
    expect(settingsLevels(false, "terminal", true)).toEqual([{ page: "terminal", keyBar: false }, { page: "terminal", keyBar: true }]);
  });

  it("has no key bar step without a page under it", () => {
    expect(settingsLevels(true, null, true)).toEqual([{ page: null, keyBar: false }]);
  });
});

describe("settingsEntry", () => {
  const state = (entry: unknown) => ({ "ovis:settings": entry });

  it("reads the entry beside whatever else the state holds", () => {
    expect(settingsEntry({ ...state({ page: "chat", keyBar: false, depth: 2 }), "ovis:file-preview": { path: "a" } })).toEqual({ page: "chat", keyBar: false, depth: 2 });
    expect(settingsEntry(state({ page: null, keyBar: false, depth: 1 }))).toEqual({ page: null, keyBar: false, depth: 1 });
  });

  it("is null for a state without one, or one it did not write", () => {
    for (const other of [null, undefined, "settings", 1, {}, state(null), state("chat"), state({ page: 3, keyBar: false, depth: 1 }), state({ page: "chat", keyBar: "no", depth: 1 }),
      state({ page: "chat", keyBar: false }), state({ page: "chat", keyBar: false, depth: 0 }), state({ page: "chat", keyBar: false, depth: 1.5 }), state({ page: "chat", keyBar: false, depth: 9 })]) {
      expect(settingsEntry(other)).toBeNull();
    }
  });
});

function openSheet(id: string): void {
  const fields = h.state !== null && typeof h.state === "object" ? h.state : {};
  h.replaceState({ ...fields, "ovis:sheet-under": id });
  h.pushState({ ...fields, "ovis:sheet-under": id, "ovis:sheet": id });
}
const withoutSheet = (state: unknown): unknown => {
  if (state === null || typeof state !== "object") return state;
  const { ["ovis:sheet"]: _sheet, ...rest } = state as Record<string, unknown>;
  return rest;
};
const takeOverSheet = (id: string): void => {
  openSheet(id);
  const push = h.pushState;
  h.pushState = (state: unknown) => { h.pushState = push; h.replaceState(withoutSheet(state)); };
};
const watchStepped = (): boolean[] => {
  const seen: boolean[] = [];
  fake.window.addEventListener("popstate", () => seen.push(settingsSteppedOff()));
  return seen;
};

describe("recordSettings", () => {
  it("keeps the confirmation and Devices over a resize, then rebuilds after the confirmation goes", async () => {
    await apply(settingsLevels(true, "devices", false));
    openSheet("revoke");
    await apply(settingsLevels(false, "devices", false));
    expect(h.state).toMatchObject({ "ovis:sheet": "revoke", "ovis:settings": { page: "devices" } });
    await go(-1);
    expect(fake.held()).toEqual([null, { page: "devices", keyBar: false, depth: 1 }]);
    await apply([]);
    expect(fake.held()).toEqual([null]);
  });

  it("rebuilds the earlier steps when the width changes: the list goes under a page a wider dialog opened, and away again", async () => {
    await apply([{ page: "terminal", keyBar: false }]);
    expect(fake.held()).toEqual([null, { page: "terminal", keyBar: false, depth: 1 }]);
    await apply([{ page: null, keyBar: false }, { page: "terminal", keyBar: false }]);
    expect(fake.held()).toEqual([null, { page: null, keyBar: false, depth: 1 }, { page: "terminal", keyBar: false, depth: 2 }]);
    await apply([{ page: null, keyBar: false }, { page: "terminal", keyBar: false }, { page: "terminal", keyBar: true }]);
    await apply([{ page: "terminal", keyBar: false }, { page: "terminal", keyBar: true }]);
    expect(fake.held()).toEqual([null, { page: "terminal", keyBar: false, depth: 1 }, { page: "terminal", keyBar: true, depth: 2 }]);
    await apply([]);
    expect(fake.held()).toEqual([null]);
  });

  it("tells the app's Back that closing Settings stepped off its entries, and that a Back between panes did not", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": true });
    await apply([{ page: "remote", keyBar: false }]);
    await apply([]);
    expect(seen).toEqual([true]);
    await go(-1);
    expect(seen).toEqual([true, false]);
  });

  it("counts Settings closing when it opened from a phone sheet whose entry it took over", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": true });
    takeOverSheet("palette");
    await apply([{ page: null, keyBar: false }, { page: "remote", keyBar: false }]);
    expect(Object.keys((h.state ?? {}) as object)).not.toContain("ovis:sheet");
    await go(-1);
    expect(Object.keys((h.state ?? {}) as object)).not.toContain("ovis:sheet");
    await go(-1);
    expect(seen).toEqual([false, true]);
    await apply([]);
    takeOverSheet("palette-2");
    await apply([{ page: null, keyBar: false }, { page: "remote", keyBar: false }]);
    await apply([]);
    expect(seen).toEqual([false, true, true]);
    await go(-1);
  });

  it("does not take a jump past the entry a phone sheet opened over for Settings closing", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": "a" }); h.pushState({ "ovis:nav": "b" });
    takeOverSheet("palette-3");
    await apply([{ page: null, keyBar: false }, { page: "remote", keyBar: false }]);
    await go(-3);
    expect(seen).toEqual([false]);
    await apply([]);
    await resetStack();
  });

  it("keeps the entry a phone sheet opened over as its anchor when another sheet opens inside Settings", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": "a" }); h.pushState({ "ovis:nav": "b" });
    takeOverSheet("palette-4");
    await apply([{ page: null, keyBar: false }, { page: "devices", keyBar: false }]);
    openSheet("sign-out");
    await go(-1);
    await apply([{ page: null, keyBar: false }, { page: "remote", keyBar: false }]);
    await go(-2);
    expect(seen).toEqual([false, true]);
    await apply([]);
    await resetStack();
  });

  it("does not carry an earlier opening's anchor into Settings opened again over the same entries", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": "a" }); h.pushState({ "ovis:nav": "b" });
    takeOverSheet("palette-5");
    await apply([{ page: null, keyBar: false }, { page: "remote", keyBar: false }]);
    h.pushState(outsideSettings(h.state));
    await apply([]);
    await apply([{ page: null, keyBar: false }, { page: "devices", keyBar: false }]);
    openSheet("sign-out-2");
    await go(-1); await go(-5);
    expect([settingsEntry(h.state), (h.state as Record<string, unknown>)["ovis:nav"], seen]).toEqual([null, "b", [false, false]]);
    await apply([]);
    await resetStack();
  });

  it("does not take a jump from Settings past the entry it opened over for Settings closing", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": "a" }); h.pushState({ "ovis:nav": "b" });
    await apply([{ page: "remote", keyBar: false }]);
    await go(-2);
    expect(seen).toEqual([false]);
    await apply([]);
    await resetStack();
  });

  it("does not take Forward onto a preview opened over Settings for Settings closing", async () => {
    const seen = watchStepped();
    h.pushState({ "ovis:nav": true });
    await apply([{ page: "remote", keyBar: false }]);
    h.pushState(outsideSettings(h.state));
    await go(-1); await go(1);
    expect(seen).toEqual([false, false]);
    await go(-1);
    await apply([]);
    expect(seen).toEqual([false, false, false, true]);
    await go(-1);
  });

  it("does not take a step it cannot see on trust: entries of an earlier opening a Forward landed on are rebuilt", async () => {
    h.pushState({ "ovis:settings": { page: "terminal", keyBar: false, depth: 1 } });
    h.pushState({ "ovis:settings": { page: "terminal", keyBar: true, depth: 2 } });
    await apply([{ page: null, keyBar: false }, { page: "terminal", keyBar: false }, { page: "terminal", keyBar: true }]);
    expect(fake.held()).toEqual([null, { page: null, keyBar: false, depth: 1 }, { page: "terminal", keyBar: false, depth: 2 }, { page: "terminal", keyBar: true, depth: 3 }]);
    await apply([]);
    expect(fake.held()).toEqual([null]);
  });

  // Settings opened by a link: the address bar has not yet rewritten the link's address when the entries are made
  describe("from a link", () => {
    const relayDocument = { querySelector: (selector: string) => selector === 'meta[name="ovis-shell"]' ? { getAttribute: () => "relay" } : null };
    const opened = async (address: string, relay: boolean): Promise<string[]> => {
      fake.visit(address);
      return withGlobals(relay ? { location: fake.location, document: relayDocument } : { location: fake.location }, async () => {
        try {
          await apply(settingsLevels(true, "about", false));
          expect(fake.held()).toEqual([null, { page: null, keyBar: false, depth: 1 }, { page: "about", keyBar: false, depth: 2 }]);
          return fake.addresses();
        } finally {
          await apply([]);
        }
      });
    };

    it("leaves the entry Settings closes onto without the link's settings and section, and the Settings entries on the link", async () => {
      const link = "/?ws=1-a&pane=p1&settings=about&section=updates&foo=1#frag";
      expect(await opened(link, false)).toEqual(["/?ws=1-a&pane=p1&foo=1#frag", link, link]);
      expect(fake.addresses()).toEqual(["/?ws=1-a&pane=p1&foo=1#frag"]);
    });

    it("does the same in the relay shell, whose page state is in the fragment", async () => {
      const link = "/s/abc/#ws=1-a&settings=about&section=updates";
      expect(await opened(link, true)).toEqual(["/s/abc/#ws=1-a", link, link]);
      expect(await opened("/s/abc/#settings=about", true)).toEqual(["/s/abc/", "/s/abc/#settings=about", "/s/abc/#settings=about"]);
    });

    it("leaves every address alone when the page was not opened on a Settings link", async () => {
      expect(await opened("/?ws=1-a&pane=p1", false)).toEqual(["/?ws=1-a&pane=p1", "/?ws=1-a&pane=p1", "/?ws=1-a&pane=p1"]);
    });
  });
});

let restoreDelayed: (() => void) | null = null;
afterEach(() => { restoreDelayed?.(); restoreDelayed = null; });
afterAll(() => { restoreInitial(); });

let loadId = 0;
async function delayedHistory(initial: unknown[] = [null]) {
  const stack = [...initial];
  let index = stack.length - 1, now = 0, timerId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const listeners: Array<(event: { state: unknown }) => void> = [];
  const requests: number[] = [];
  const history = {
    get state() { return stack[index]; },
    pushState(state: unknown) { stack.splice(index + 1); stack.push(state); index++; },
    replaceState(state: unknown) { stack[index] = state; },
    go(by: number) { requests.push(index + by); },
  };
  restoreDelayed?.();
  restoreDelayed = stubGlobals({
    window: { history, addEventListener(type: string, l: (e: { state: unknown }) => void) { if (type === "popstate") listeners.push(l); } },
    setTimeout: (run: () => void, ms: number) => { timers.set(++timerId, { at: now + ms, run }); return timerId; },
    clearTimeout: (id: number) => timers.delete(id),
  });
  const module: typeof import("./settingsHistory.ts") = await import(`./settingsHistory.ts?delayed=${++loadId}`);
  const dispatch = () => new Promise<void>((resolve) => queueMicrotask(() => { for (const l of listeners) l({ state: history.state }); resolve(); }));
  return {
    ...module, history, requests,
    get index() { return index; },
    ownMoves() { const moves: boolean[] = []; module.onSettingsHistory((_e, own) => moves.push(own)); return moves; },
    entryMoves() { const moves: Array<[ReturnType<typeof module.settingsEntry>, boolean]> = []; module.onSettingsHistory((e, own) => moves.push([e, own])); return moves; },
    async land() {
      const target = requests.shift();
      if (target === undefined) throw new Error("no requested traversal to land");
      if (target >= 0 && target < stack.length && target !== index) { index = target; await dispatch(); }
    },
    async move(by: number) { index += by; await dispatch(); },
    dispatch,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        now = next[1].at; timers.delete(next[0]); next[1].run();
      }
      now = end;
    },
  };
}

describe("history traversal races", () => {
  it("keeps a late width-change traversal its own after the landing deadline", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    const moves = b.ownMoves();
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    b.advance(500); b.recordSettings(b.settingsLevels(true, "terminal", true)); b.advance(501);
    await b.land();
    expect([moves, b.settingsEntry(b.history.state)]).toEqual([[true], { page: "terminal", keyBar: true, depth: 3 }]);
  });

  it("does not retry a traversal every second when no landing arrives", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    b.recordSettings([]); b.advance(10_000);
    expect(b.requests).toHaveLength(1);
  });

  it("waits for the same pending destination across updates after the deadline", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    b.advance(1001); b.recordSettings(b.settingsLevels(true, "terminal", true));
    expect(b.requests).toHaveLength(1);
    await b.land();
    expect(b.settingsEntry(b.history.state)).toEqual({ page: "terminal", keyBar: true, depth: 3 });
  });

  it("reconciles the latest levels after a delayed traversal lands", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    b.advance(1001); b.recordSettings(b.settingsLevels(false, "appearance", false));
    expect(b.requests).toHaveLength(1); await b.land();
    expect(b.requests).toHaveLength(1); await b.land();
    expect([b.settingsEntry(b.history.state), b.requests]).toEqual([{ page: "appearance", keyBar: false, depth: 1 }, []]);
  });

  it("completes an unmount reset after a pending width traversal lands late", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    const moves = b.ownMoves();
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    b.advance(1001); b.recordSettings([]);
    expect(b.requests).toHaveLength(1); await b.land();
    expect([moves, b.requests.length]).toEqual([[true], 1]);
    await b.land();
    expect([b.settingsEntry(b.history.state), b.requests]).toEqual([null, []]);
  });

  it("does not notify an unsubscribed listener when a traversal lands", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    const moves: boolean[] = [];
    const unsubscribe = b.onSettingsHistory((_e, own) => moves.push(own));
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    unsubscribe();
    await b.land();
    expect(moves).toEqual([]);
  });

  it("steps Back over Settings entries a markerless entry buried, instead of opening them again", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    const moves = b.entryMoves();
    b.history.pushState({ route: "markerless" }); b.history.pushState({ route: "after-markerless" });
    await b.move(-1); expect(moves).toEqual([[null, false]]);
    b.recordSettings([]); expect(b.requests).toEqual([]);
    await b.move(-1); expect(moves).toEqual([[null, false]]);
    await b.land();
    expect([moves, b.index, b.settingsEntry(b.history.state)]).toEqual([[[null, false], [null, true]], 0, null]);
    await b.move(1);
    expect(moves[2]).toEqual([{ page: null, keyBar: false, depth: 1 }, false]);
  });

  it("does not take the step over buried Settings entries for Settings closing: the app's Back still goes back", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(false, "about", false));
    const stepped: boolean[] = [];
    b.onSettingsHistory(() => stepped.push(b.settingsSteppedOff()));
    b.history.pushState({ route: "markerless" }); b.history.pushState({ route: "after-markerless" });
    await b.move(-1); b.recordSettings([]); await b.move(-1); await b.land();
    expect([b.index, stepped]).toEqual([0, [false, false]]);
  });

  it("steps over every opening a markerless entry buried, not only the latest", async () => {
    const b = await delayedHistory(), moves = b.entryMoves();
    for (const label of ["first", "second"]) {
      b.recordSettings(b.settingsLevels(false, "appearance", false));
      b.history.pushState({ route: label }); b.history.pushState({ route: `after-${label}` });
      await b.move(-1); b.recordSettings([]);
    }
    expect(b.requests).toEqual([]);
    await b.move(-1); await b.land(); await b.move(-1); await b.land();
    expect([b.index, b.settingsEntry(b.history.state), b.requests, moves.at(-1)]).toEqual([0, null, [], [null, true]]);
  });

  it("steps over the entries a foreign pushState buried when Settings closed by itself", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    const moves = b.ownMoves();
    b.history.pushState({ route: "other" }); b.recordSettings([]);
    expect(b.requests).toEqual([]);
    await b.move(-1); await b.land();
    expect([moves, b.index]).toEqual([[true], 0]);
  });

  it("keeps a preview opened over Settings on a reload, and steps Back over the Settings under it", async () => {
    const base = { "ovis:settings-base": "a" }, settings = { ...base, "ovis:settings": { page: "about", keyBar: false, depth: 1 } };
    const preview = { ...outsideSettings(settings), "ovis:file-preview": { path: "README.md", paneId: null, machineId: "local" } };
    expect(settingsEntry(preview)).toBeNull();
    const b = await delayedHistory([base, settings, preview]), moves = b.entryMoves();
    expect([b.loadedOnSettingsEntry(), b.requests]).toEqual([true, []]);
    await b.move(-1); await b.land();
    expect([moves, b.index]).toEqual([[[null, true]], 0]);
  });

  it("records a deeper reopening after an unanswered close traversal", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, null, false)); b.recordSettings([]); b.advance(1001);
    b.recordSettings(b.settingsLevels(true, "terminal", false));
    expect([b.settingsEntry(b.history.state), b.requests.length]).toEqual([{ page: "terminal", keyBar: false, depth: 2 }, 1]);
  });

  it("does not replace an unanswered traversal with another rewind", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true)); b.recordSettings([]); b.advance(1001);
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    expect(b.requests).toHaveLength(1);
  });

  it("keeps its step back through the address written as Settings closes, and opens again once it lands (#2000)", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    const moves = b.ownMoves();
    b.recordSettings([]); b.history.replaceState({ ...b.history.state as object });
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    await b.land();
    expect([moves, b.settingsEntry(b.history.state)]).toEqual([[true], { page: "appearance", keyBar: false, depth: 1 }]);
  });

  it("stays open when a closed sheet's step off the entry it opened over lands under it (#2000)", async () => {
    for (const step of [true, false]) {
      const b = await delayedHistory([{ "ovis:sheet-under": "palette" }, { "ovis:sheet-under": "palette", "ovis:sheet": "palette" }]);
      const moves = b.ownMoves();
      b.recordSettings(b.settingsLevels(true, null, false));
      await withProperties(sheetStep, { lands: () => step }, () => b.move(-2));
      expect([moves, b.settingsEntry(b.history.state), b.index]).toEqual([step ? [] : [false], step ? { page: null, keyBar: false, depth: 1 } : null, step ? 1 : 0]);
    }
  });

  it("leaves Settings as it is for a Back that a phone sheet with no entry refused, and for its way back", async () => {
    const b = await delayedHistory([{ "ovis:nav": true }]);
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    expect(b.index).toBe(1);
    const moves: Array<[string | null, boolean]> = [];
    b.onSettingsHistory((e, own) => moves.push([e?.page ?? null, own]));
    await withProperties(sheetStep, { holds: () => true }, async () => { await b.move(-1); await b.move(1); });
    expect([moves, b.settingsEntry(b.history.state), b.settingsSteppedOff()]).toEqual([[], { page: "appearance", keyBar: false, depth: 1 }, false]);
    await b.move(-1);
    expect([moves, b.settingsSteppedOff()]).toEqual([[[null, false]], true]);
  });

  it("does not open again on an entry it left, when a phone sheet goes onto that entry to take it", async () => {
    const b = await delayedHistory([{ "ovis:nav": true }]);
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    const moves: Array<[string | null, boolean]> = [];
    b.onSettingsHistory((e, own) => moves.push([e?.page ?? null, own]));
    await b.move(-1); b.recordSettings([]);
    expect(moves).toEqual([[null, false]]);
    await withProperties(sheetStep, { taking: () => true }, () => b.move(1));
    expect(moves).toEqual([[null, false]]);
    await b.move(-1); await b.move(1);
    expect(moves.at(-1)).toEqual(["appearance", false]);
  });

  it("lets go of its step back when a write on the same entry changes the Settings it holds", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(false, "appearance", false));
    const moves = b.ownMoves();
    b.recordSettings([]);
    b.history.replaceState({ ...(b.history.state as Record<string, unknown>), "ovis:settings": { page: "terminal", keyBar: false, depth: 1 } });
    await b.land();
    expect(moves).toEqual([false]);
  });

  it.each<[string, number, number]>([
    ["does not consume Back after a timed-out close and reopening", 1001, 0],
    ["does not consume Back when reopening precedes the timeout", 500, 501],
  ])("%s", async (_name, firstAdvance, secondAdvance) => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, null, false));
    const moves = b.ownMoves();
    b.recordSettings([]); b.advance(firstAdvance);
    b.recordSettings(b.settingsLevels(true, null, false));
    if (secondAdvance > 0) b.advance(secondAdvance);
    await b.move(-1);
    expect([moves, b.settingsEntry(b.history.state)]).toEqual([[false], null]);
  });

  it("steps out of reload entries even when the traversal lands late", async () => {
    const b = await delayedHistory([null, { "ovis:settings": { page: "terminal", keyBar: false, depth: 1 } }, { "ovis:settings": { page: "terminal", keyBar: true, depth: 2 } }]);
    const moves = b.ownMoves();
    b.advance(1001); await b.land();
    expect([moves, b.index, b.requests]).toEqual([[true], 0, []]);
  });

  it("expires pending ownership when an unrelated landing wins", async () => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    const moves = b.ownMoves();
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    await b.move(-2); await b.land();
    expect(moves).toEqual([false, false]);
  });

  it.each(["pushState", "replaceState"] as const)("releases pending ownership after foreign %s", async (method) => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, null, false)); b.recordSettings([]); b.advance(1001);
    b.history[method]({ route: "other" });
    b.recordSettings(b.settingsLevels(true, null, false));
    expect(b.settingsEntry(b.history.state)).toEqual({ page: null, keyBar: false, depth: 1 });
    const beforeClose = b.requests.length;
    b.recordSettings([]);
    expect(b.requests).toHaveLength(beforeClose + 1);
  });

  it.each(["pushState", "replaceState"] as const)("does not claim Back after silent foreign %s", async (method) => {
    const b = await delayedHistory();
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    const moves = b.ownMoves();
    b.recordSettings(b.settingsLevels(false, "terminal", true));
    b.recordSettings(b.settingsLevels(true, "terminal", true));
    b.advance(1001);
    b.history[method]({ route: "other" });
    await b.move(method === "pushState" ? -2 : -1);
    expect(moves).toEqual([false]);
  });
});
