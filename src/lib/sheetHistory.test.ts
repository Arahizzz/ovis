import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "bun:test";
import { sheetStep } from "./historyKeys.ts";
import { stubGlobals } from "./test-helpers.ts";

function fakeWindow() {
  let keys = 0, index = 0, deferred = false, pending = false, holding = false;
  const entries: Array<{ state: unknown; href: string; key: string }> = [{ state: null, href: "/?pane=a", key: "k0" }];
  const listeners: Array<(event: { state: unknown }) => void> = [];
  const held: Array<() => void> = [];
  const loads: Array<{ url: string; how: "assign" | "replace"; at: number; pending: boolean }> = [];
  const traverse = (by: number) => {
    const next = Math.max(0, Math.min(entries.length - 1, index + by));
    if (next === index) return;
    const dispatch = () => { const ev = { state: entries[index]!.state }; for (const l of listeners) l(ev); };
    const land = () => { index = Math.min(next, entries.length - 1); dispatch(); };
    if (holding) { pending = true; held.push(() => { pending = false; land(); }); return; }
    if (!deferred) { index = next; queueMicrotask(dispatch); return; }
    pending = true;
    setTimeout(() => { pending = false; land(); }, 1);
  };
  const history = {
    get state() { return entries[index]!.state; },
    pushState(state: unknown, _t: string, url?: string | null) { entries.splice(index + 1); entries.push({ state, href: url ?? entries[index]!.href, key: `k${++keys}` }); index++; },
    replaceState(state: unknown, _t: string, url?: string | null) { entries[index] = { state, href: url ?? entries[index]!.href, key: entries[index]!.key }; },
    back() { traverse(-1); },
    forward() { traverse(1); },
    go(by: number) { traverse(by); },
  };
  const window = {
    history,
    get location() {
      return {
        href: entries[index]!.href,
        assign: (url: string) => { loads.push({ url, how: "assign", at: index, pending }); },
        replace: (url: string) => { loads.push({ url, how: "replace", at: index, pending }); },
      };
    },
    addEventListener(type: string, listener: (event: { state: unknown }) => void) { if (type === "popstate") listeners.push(listener); },
  };
  const navigation = {
    get currentEntry() { return { key: entries[index]!.key, index }; },
    entries() { return entries.map((e, at) => ({ key: e.key, index: at })); },
  };
  return {
    window, entries, navigation, loads, at: () => index, defer: (on: boolean) => { deferred = on; },
    hold: () => { holding = true; }, release: () => { holding = false; for (const go of held.splice(0)) go(); },
    pending: () => pending,
    marks: () => entries.map((e) => typeof (e.state as Record<string, unknown> | null)?.["ovis:sheet"] === "string"),
  };
}

const fake = fakeWindow();
const h = fake.window.history;
const settled = async () => {
  jest.advanceTimersByTime(1);
  for (let i = 0; i < 4; i++) await new Promise((r) => queueMicrotask(() => r(undefined)));
};
const back = async () => { h.back(); await settled(); };
const fwd = async () => { h.forward(); await settled(); };

let restoreWindow: () => void;
let sheetHistory: typeof import("./sheetHistory.ts");
let settings: typeof import("./settingsHistory.ts");
const enter = (onBack: () => boolean | void = () => {}, stays = false) => {
  const id = sheetHistory.enterSheet(onBack, null, stays);
  return () => sheetHistory.leaveSheet(id);
};

async function openSettingsDevices() {
  settings.recordSettings(settings.settingsLevels(true, "devices", false));
  await settled();
  const base = fake.at() - 2;
  const reopened: boolean[] = [];
  const stop = settings.onSettingsHistory((entry, own) => { if (entry !== null && !own) reopened.push(true); });
  return { base, reopened, stop };
}

beforeAll(async () => {
  restoreWindow = stubGlobals({ window: fake.window });
  const sheetPath = "./sheetHistory.ts?sheet-history-test";
  const settingsPath = "./settingsHistory.ts?with-sheets";
  sheetHistory = await import(sheetPath);
  settings = await import(settingsPath);
});
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });
afterAll(() => { restoreWindow(); });

describe("a phone's sheet in the history", () => {
  it("is an entry Back closes, and leaves no entry behind when closed another way", async () => {
    let closed = 0;
    const leave = enter(() => { closed += 1; });
    expect([fake.entries.length, fake.marks()]).toEqual([2, [false, true]]);
    await back();
    expect([closed, fake.at()]).toEqual([1, 0]);
    leave();
    const leave2 = enter(() => { closed += 1; });
    expect(fake.at()).toBe(1);
    leave2(); await settled();
    expect([fake.at(), closed]).toEqual([0, 1]);
  });

  it("marks the entry it opens over with its id, so a navigation that takes its entry can tell that entry", async () => {
    const start = fake.at();
    const leave = enter();
    const under = (fake.entries[start]!.state as Record<string, unknown>)["ovis:sheet-under"];
    const own = fake.entries[start + 1]!.state as Record<string, unknown>;
    expect(typeof under).toBe("string");
    expect([own["ovis:sheet"], own["ovis:sheet-under"]]).toEqual([under, under]);
    leave(); await settled();
    expect(fake.at()).toBe(start);
  });

  it("gives its entry to a navigation an item makes, so Back goes to the pane before and Forward returns", async () => {
    const leave = enter();
    const length = fake.entries.length;
    leave();
    h.pushState({ nav: true }, "", "/?pane=b");
    await settled();
    expect([fake.entries.length, fake.marks(), fake.window.location.href]).toEqual([length, [false, false], "/?pane=b"]);
    await back(); expect(fake.window.location.href).toBe("/?pane=a");
    await fwd(); expect(fake.window.location.href).toBe("/?pane=b");
  });

  it("sends the page an item leaves for only once its closing sheet's step off its entry has landed, from the entry under it", async () => {
    const start = fake.at();
    const leave = enter();
    expect(fake.at()).toBe(start + 1);
    sheetHistory.leavePageFromSheet("/#add");
    fake.defer(true);
    leave();
    expect(fake.loads).toEqual([]);
    jest.advanceTimersByTime(0);
    expect([fake.pending(), fake.loads]).toEqual([true, []]);
    await settled();
    fake.defer(false);
    expect(fake.loads.splice(0)).toEqual([{ url: "/#add", how: "assign", at: start, pending: false }]);
    expect(fake.marks()[start]).toBe(false);
  });

  it("sends it at once with no sheet's entry here, and as the sheet goes when the sheet takes no step", async () => {
    const start = fake.at();
    sheetHistory.leavePageFromSheet("/#add");
    expect(fake.loads.splice(0)).toEqual([{ url: "/#add", how: "assign", at: start, pending: false }]);
    const leave = enter();
    sheetHistory.leavePageFromSheet("/#add");
    h.replaceState(h.state, "", "/?pane=b&new=tab");
    leave();
    expect(fake.loads).toEqual([]);
    jest.advanceTimersByTime(0);
    expect(fake.loads.splice(0)).toEqual([{ url: "/#add", how: "assign", at: start + 1, pending: false }]);
    await back();
    expect(fake.at()).toBe(start);
  });

  it("sends it in place of the entry of a sheet that stays up under the closing one (a terminal peek), so no entry of that sheet is left under the new page", async () => {
    const start = fake.at();
    const leavePeek = enter(() => {}, true);
    try {
      expect(fake.at()).toBe(start + 1);
      const leaveMore = enter();
      expect(fake.at()).toBe(start + 1);
      sheetHistory.leavePageFromSheet("/#add");
      leaveMore(); jest.advanceTimersByTime(0); await settled();
      expect(fake.loads.splice(0)).toEqual([{ url: "/#add", how: "replace", at: start + 1, pending: false }]);
    } finally { fake.loads.length = 0; leavePeek(); await settled(); }
    expect(fake.at()).toBe(start);
  });

  it("keeps its entry for an item that changed the address on it, instead of stepping back", async () => {
    const leave = enter();
    leave();
    h.replaceState(h.state, "", "/?pane=b&new=tab");
    await settled();
    expect([fake.window.location.href, fake.marks().at(-1)]).toEqual(["/?pane=b&new=tab", false]);
    await back();
    expect(fake.window.location.href).toBe("/?pane=b");
  });

  it("reuses the entry for a sheet opened from a sheet", async () => {
    const start = fake.at();
    const leaveFirst = enter();
    leaveFirst();
    const leaveSecond = enter();
    await settled();
    expect([fake.at(), fake.marks()[start + 1]]).toEqual([start + 1, true]);
    leaveSecond(); await settled();
    expect(fake.at()).toBe(start);
  });

  it("keeps the entry of a sheet that refuses Back while busy, and lets it go once it closes", async () => {
    const start = fake.at();
    let busy = true, asked = 0;
    const leave = enter(() => { asked += 1; if (busy) return false; });
    expect(fake.at()).toBe(start + 1);
    await back();
    expect([asked, fake.at(), fake.marks()[start + 1]]).toEqual([1, start + 1, true]);
    busy = false;
    await back();
    expect([asked, fake.at()]).toEqual([2, start]);
    leave(); await settled();
    expect(fake.at()).toBe(start);
  });

  it("goes on past the entry of a sheet that Back closed when Forward lands on it", async () => {
    const start = fake.at();
    let closed = 0;
    enter(() => { closed += 1; });
    await back();
    expect([closed, fake.at()]).toEqual([1, start]);
    await fwd();
    expect([fake.at(), fake.marks()[start + 1]]).toEqual([start + 1, false]);
  });

  it("leaves a retired entry copied from a web page's as one more of the page's, so closing the page goes past it (#3058)", async () => {
    const start = fake.at(), under = h.state;
    h.replaceState({ "ovis:web-panel": { url: "http://localhost:3000/a" }, "ovis:web-panel-below": 1 }, "");
    enter(); await back(); await fwd();
    expect(fake.at()).toBe(start + 1);
    expect(h.state).toMatchObject({ "ovis:web-panel": { url: "http://localhost:3000/a" }, "ovis:web-panel-below": 2 });
    h.replaceState(null, ""); await back(); h.replaceState(under, "");
    enter(); await back(); await fwd();
    expect(h.state).not.toHaveProperty("ovis:web-panel-below");
    h.replaceState({ "ovis:file-preview": { path: "/r/README.md", machineId: "local", paneId: "p" }, "ovis:web-panel-below": 2 }, "");
    enter(); await back(); await fwd();
    expect(h.state).toMatchObject({ "ovis:web-panel-below": 3 });
  });

  it("counts a sheet's copy of a plain file's or a diff's entry, kept over it, as one more under it, and not one Forward lands on (#3101)", async () => {
    const under = h.state, href = fake.window.location.href;
    for (const own of [
      { "ovis:file-preview": { path: "/r/README.md", machineId: "local", paneId: "p" } },
      { "ovis:repo-diff": { machineId: "local", paneId: "p", directory: "/r", scope: "workspace", base: null, head: null, comparison: null, path: "a.ts", oldPath: null } },
    ]) {
      h.replaceState(own, "");
      const leave = enter();
      h.replaceState(h.state, "", `${href}&new=1`);
      leave(); await settled();
      expect(h.state).toEqual({ ...own, "ovis:sheet-under": expect.any(String), "ovis:web-panel-below": 1 });
      await back(); enter(); await back(); await fwd();
      expect(h.state).not.toHaveProperty("ovis:web-panel-below");
      await back();
    }
    h.replaceState(under, "", href);
  });

  it("keeps a sheet that opens while the step off a closed sheet's entry is on its way", async () => {
    const start = fake.at();
    let closed = 0;
    const leaveFirst = enter();
    fake.defer(true);
    leaveFirst(); jest.advanceTimersByTime(0);
    expect(fake.pending()).toBe(true);
    const leaveSecond = enter(() => { closed += 1; });
    await settled(); fake.defer(false);
    expect([fake.pending(), closed, fake.at(), fake.marks()[start + 1]]).toEqual([false, 0, start + 1, true]);
    await back();
    expect([closed, fake.at()]).toEqual([1, start]);
    leaveSecond(); await settled();
    expect(fake.at()).toBe(start);
  });

  it.each([true, false])("keeps a sheet (stays=%s) still up under one opened over it: close or Back returns to it", async (stays) => {
    const start = fake.at();
    let underClosed = 0, topClosed = 0;
    const leaveUnder = enter(() => { underClosed += 1; }, stays);
    const leaveTop = enter(() => { topClosed += 1; });
    expect(fake.at()).toBe(start + 1);
    leaveTop(); await settled();
    expect([underClosed, fake.at(), fake.marks()[start + 1]]).toEqual([0, start + 1, true]);
    const leaveTopAgain = enter(() => { topClosed += 1; });
    await back();
    expect([topClosed, underClosed, fake.at(), fake.marks()[start + 1]]).toEqual([1, 0, start + 1, true]);
    leaveTopAgain(); await settled();
    expect(fake.at()).toBe(start + 1);
    await back();
    expect([underClosed, fake.at()]).toEqual([1, start]);
    leaveUnder(); await settled();
    expect(fake.at()).toBe(start);
  });

  it("hands the entry back to a sheet that stays when the one over it closes itself: no step, and no entry made after one", async () => {
    const start = fake.at();
    let drawerClosed = 0, pops = 0;
    fake.window.addEventListener("popstate", () => { pops += 1; });
    const leaveDrawer = enter(() => { drawerClosed += 1; }, true);
    const leaveMenu = enter();
    const entries = fake.entries.length;
    leaveMenu(); await settled();
    expect([pops, fake.entries.length, drawerClosed, fake.at(), fake.marks()[start + 1]]).toEqual([0, entries, 0, start + 1, true]);
    enter()();
    const leaveConfirm = enter();
    await settled();
    leaveConfirm(); await settled();
    expect([pops, fake.entries.length, drawerClosed, fake.at()]).toEqual([0, entries, 0, start + 1]);
    await back();
    expect([drawerClosed, fake.at()]).toEqual([1, start]);
    leaveDrawer(); await settled();
    expect(fake.at()).toBe(start);
  });

  it("keeps a sheet that stays up under a navigation, and makes its entry again when the navigation goes", async () => {
    const start = fake.at();
    let closed = 0;
    const leave = enter(() => { closed += 1; }, true);
    h.pushState({ settings: true }, "", "/?pane=b&settings=general");
    expect(fake.at()).toBe(start + 1);
    await back();
    expect([closed, fake.at(), fake.marks()[start + 1], fake.window.location.href]).toEqual([0, start + 1, true, fake.entries[start]!.href]);
    await back();
    expect([closed, fake.at()]).toEqual([1, start]);
    leave(); await settled();
  });

  it("closes a staying sheet by its own Back after the busy sheet over it refused one Back and then opened Settings", async () => {
    const start = fake.at();
    let closed = 0;
    const leave = enter(() => { closed += 1; }, true);
    const leaveBusy = enter(() => false);
    expect(fake.at()).toBe(start + 1);
    await back();
    expect([closed, fake.at()]).toEqual([0, start + 2]);
    h.pushState({ settings: 1 }, "", "/?pane=b&settings=list");
    leaveBusy(); await settled();
    expect(fake.at()).toBe(start + 2);
    await back();
    expect([closed, fake.at(), fake.marks()[start + 1]]).toEqual([0, start + 1, true]);
    await back();
    expect([closed, fake.at()]).toEqual([1, start]);
    leave(); await settled();
  });

  it("tells the app a closed sheet's own step off its entry from a Back", async () => {
    const seen: boolean[] = [];
    fake.window.addEventListener("popstate", () => { seen.push(sheetHistory.sheetSteppedOff()); });
    enter()(); await settled();
    expect(seen).toEqual([true]);
    enter(); await back();
    expect(seen).toEqual([true, false]);
  });

  it("answers whether a popstate is that step, before it handles the event and after (#2000)", async () => {
    const answers: boolean[] = [];
    fake.window.addEventListener("popstate", (ev) => { answers.push(sheetStep.lands(ev as unknown as Event)); });
    const leave = enter();
    fake.defer(true);
    leave(); jest.advanceTimersByTime(0);
    expect([fake.pending(), sheetStep.lands({} as Event)]).toEqual([true, true]);
    await settled(); fake.defer(false);
    enter(); await back();
    expect(answers).toEqual([true, false]);
  });

  it("keeps Settings opened as the palette closes over a peek that stays up (#2000)", async () => {
    const moves: boolean[] = [];
    settings.onSettingsHistory((_entry, own) => moves.push(own));
    let peekClosed = 0;
    const leavePeek = enter(() => { peekClosed += 1; }, true);
    const leavePalette = enter();
    fake.defer(true);
    leavePalette(); jest.advanceTimersByTime(0);
    expect(fake.pending()).toBe(false);
    settings.recordSettings(settings.settingsLevels(true, null, false));
    await settled(); fake.defer(false);
    expect([moves, settings.settingsEntry(h.state), peekClosed]).toEqual([[], { page: null, keyBar: false, depth: 1 }, 0]);
    settings.recordSettings([]); await settled();
    expect([settings.settingsEntry(h.state), peekClosed]).toEqual([null, 0]);
    leavePeek(); await settled();

    const leaveRoute = enter();
    settings.recordSettings(settings.settingsLevels(true, null, false));
    leaveRoute(); await settled();
    h.pushState({ ...settings.outsideSettings(h.state), "ovis:file-preview": { path: "README.md" } }, "");
    enter()(); await settled();
    expect((h.state as Record<string, unknown>)["ovis:file-preview"]).toBeDefined();
    expect(settings.settingsEntry(h.state)).toBeNull();
  });

  it.each([false, true])("closes Settings when it closes while a sheet inside it steps off (urlChanged=%s)", async (urlChanged) => {
    const { base, reopened, stop } = await openSettingsDevices();
    const leaveConnect = enter();
    if (urlChanged) h.replaceState(h.state, "", "/?pane=renamed");
    leaveConnect();
    settings.recordSettings([]);
    await settled(); await settled();
    expect([settings.settingsEntry(h.state), fake.at(), reopened]).toEqual([null, base, []]);
    stop();
  });

  it("keeps a sheet that opens as Settings closes, over the sheet that closed inside it: its entry is made where Settings lands", async () => {
    const { base, reopened, stop } = await openSettingsDevices();
    const leaveConnect = enter();
    let closed = 0;
    leaveConnect();
    const leaveAddPc = enter(() => { closed += 1; });
    settings.recordSettings([]);
    await settled(); await settled();
    expect([closed, reopened, settings.settingsEntry(h.state), fake.at(), fake.marks()[base + 1], fake.entries.length])
      .toEqual([0, [], null, base + 1, true, base + 2]);
    await back();
    expect([closed, fake.at(), reopened]).toEqual([1, base, []]);
    leaveAddPc(); await settled();
    stop();
  });

  it("keeps a sheet that opens while Settings' own step back is on its way, and makes no entry before it lands", async () => {
    const { base, reopened, stop } = await openSettingsDevices();
    fake.defer(true);
    settings.recordSettings([]);
    expect(fake.pending()).toBe(true);
    let closed = 0;
    const leaveSheet = enter(() => { closed += 1; });
    expect(fake.entries.length).toBe(base + 3);
    await settled(); fake.defer(false);
    expect([fake.pending(), closed, reopened, settings.settingsEntry(h.state), fake.at(), fake.marks()[base + 1], fake.entries.length])
      .toEqual([false, 0, [], null, base + 1, true, base + 2]);
    await back();
    expect([closed, fake.at()]).toEqual([1, base]);
    leaveSheet(); await settled();
    stop();
  });

  it("stops waiting for a step the app asked for that never lands, and ends immediately when dropped", async () => {
    const start = fake.at();
    expect(sheetStep.goingBack(h.state)).toBe(false);
    let closed = 0;
    const leave = enter(() => { closed += 1; });
    expect(fake.at()).toBe(start);
    jest.advanceTimersByTime(999);
    expect(fake.at()).toBe(start);
    jest.advanceTimersByTime(1);
    expect([fake.at(), fake.marks()[start + 1]]).toEqual([start + 1, true]);
    await back();
    expect([closed, fake.at()]).toEqual([1, start]);
    leave(); await settled();

    expect(sheetStep.goingBack(h.state)).toBe(false);
    sheetStep.dropped();
    let closed2 = 0;
    const leave2 = enter(() => { closed2 += 1; });
    expect(fake.at()).toBe(start + 1);
    await back();
    expect([closed2, fake.at()]).toEqual([1, start]);
    leave2(); await settled();
  });
});
