import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { SETUP_ROW_KEY, USAGE_ARMED_KEY } from "./firstHints.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { FIRST_RUN, GUIDE_STORAGE_KEY, REOPENED, type GuideState } from "./setupGuideFlow.ts";
import { withProperties } from "./test-helpers.ts";
import { SETTINGS_STORAGE_KEY } from "./themeBoot.ts";
import { useOtherDevice, useSetupGuide, type SetupGuideFacts } from "./useSetupGuide.ts";

const CLOSED = JSON.stringify({ status: "closed" });

describe("the setup guide closed in another tab", () => {
  let page: Page;
  let hook: ReturnType<typeof useSetupGuide>;

  beforeEach(() => { page = openPage(); });
  afterEach(async () => { await page.close(); });

  const openGuide = () => act(async () => { page.window.dispatchEvent(new page.window.Event("ovis:open-setup-guide")); });
  const savedGuide = () => JSON.parse(page.window.localStorage.getItem(GUIDE_STORAGE_KEY)!);
  const storageClose = () => act(async () => {
    page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: GUIDE_STORAGE_KEY, newValue: CLOSED }));
  });
  const otherTabCloses = async () => { page.window.localStorage.setItem(GUIDE_STORAGE_KEY, CLOSED); await storageClose(); };

  async function resumeAt(state: GuideState): Promise<void> {
    page.window.localStorage.setItem(GUIDE_STORAGE_KEY, JSON.stringify({ status: "open", state }));
    function Probe() { hook = useSetupGuide({ enabled: true, workspaces: 0, pairingGate: "open", watching: false }); return null; }
    await page.render(createElement(Probe));
  }

  it.each([["REOPENED", REOPENED], ["FIRST_RUN", FIRST_RUN]] as const)("turns Setup: N left on when %s closes", async (_name, state) => {
    await resumeAt(state);
    await act(async () => { hook.close(); });
    expect(page.window.localStorage.getItem(SETUP_ROW_KEY)).toBe("on");
  });

  it("keeps a remembered Continue as spent once plan usage is on, and forgets it when usage goes off", async () => {
    page.window.localStorage.setItem(USAGE_ARMED_KEY, "1");
    let showUsage = false;
    function Usage() { hook = useSetupGuide({ enabled: true, workspaces: 0, pairingGate: "open", watching: false, showUsage }); return null; }
    for (const [next, want] of [[false, "1"], [true, "on"], [false, null]] as const) {
      showUsage = next;
      await page.render(createElement(Usage));
      expect(page.window.localStorage.getItem(USAGE_ARMED_KEY)).toBe(want);
    }
  });

  it("is settled once another tab closes the guide, though this one never decided", async () => {
    function Fresh() { hook = useSetupGuide({ enabled: true, workspaces: null, pairingGate: undefined, watching: false }); return null; }
    await page.render(createElement(Fresh));
    expect(hook.settled).toBe(false);
    await otherTabCloses();
    expect(hook.settled).toBe(true);
  });

  it.each([
    ["stayed on guide", "none", ["w1:p1"]],
    ["stepped aside before finish", "before", []],
    ["stepped aside in same update", "same", []],
  ] as const)("finish opens first pane only when user stayed (%s)", async (_name, aside, want) => {
    await resumeAt(REOPENED);
    const opened: string[] = [];
    if (aside === "before") await act(async () => { hook.stepAside(); });
    await act(async () => { if (aside === "same") hook.stepAside(); hook.finish(() => opened.push("w1:p1")); });
    expect([opened, hook.guide]).toEqual([[...want], null]);
  });

  it("lets only the latest tab the guide opens be selected, and none once Start was pressed, closed, or reopened", async () => {
    await resumeAt(REOPENED);
    const first = hook.ticket(), second = hook.ticket();
    expect([first(), second()]).toEqual([false, true]);
    hook.voidTickets();
    expect(second()).toBe(false);
    const third = hook.ticket();
    expect(third()).toBe(true);
    await act(async () => { hook.close(); });
    expect(third()).toBe(false);
    await openGuide();
    expect([hook.guide !== null, third()]).toEqual([true, false]);
  });

  it("closes here when the other tab closes it, and does not reopen with a pre-close step", async () => {
    await resumeAt(REOPENED);
    expect(hook.guide?.step).toBe("setup");
    await otherTabCloses();
    expect([hook.guide, savedGuide()]).toEqual([null, { status: "closed" }]);

    await page.render(null);
    await resumeAt({ ...REOPENED, at: "theme" });
    page.window.localStorage.setItem(GUIDE_STORAGE_KEY, CLOSED);
    await act(async () => { hook.dispatch({ type: "moved" }); });
    expect([hook.guide, savedGuide()]).toEqual([null, { status: "closed" }]);
  });

  it("keeps a reopen made here when an older close event arrives after it, and reopens over a close when Settings asks", async () => {
    await resumeAt({ ...REOPENED, at: "theme" });
    page.window.localStorage.setItem(GUIDE_STORAGE_KEY, CLOSED);
    await openGuide();
    expect(savedGuide().status).toBe("open");
    await storageClose();
    expect(hook.guide?.step).toBe("setup");

    await otherTabCloses();
    await openGuide();
    expect([hook.guide?.step, savedGuide().status]).toEqual(["setup", "open"]);
  });

  it("closes here when the other tab closes right after this tab's own write", async () => {
    await resumeAt({ ...REOPENED, at: "theme" });
    const storage = page.window.localStorage;
    const write = storage.setItem;
    await withProperties(storage, { setItem: (key: string, value: string) => { write(key, value); write(key, CLOSED); } }, () =>
      act(async () => { hook.dispatch({ type: "moved" }); }),
    );
    await storageClose();
    expect(hook.guide).toBeNull();
  });
});

describe("the setup guide on a watching device", () => {
  let page: Page;
  let hook: ReturnType<typeof useSetupGuide>;

  beforeEach(() => { page = openPage(); });
  afterEach(async () => { await page.close(); });

  function Probe({ watching }: { watching: boolean }) {
    hook = useSetupGuide({ enabled: true, workspaces: 0, pairingGate: "open", watching });
    return null;
  }

  async function mount(watching: boolean, saved: GuideState | null): Promise<void> {
    if (saved !== null) page.window.localStorage.setItem(GUIDE_STORAGE_KEY, JSON.stringify({ status: "open", state: saved }));
    await page.render(createElement(Probe, { watching }));
  }

  it("never resumes, opens on Settings event, or stays open when watching", async () => {
    await mount(true, REOPENED);
    expect(hook.guide).toBeNull();
    await act(async () => { page.window.dispatchEvent(new page.window.Event("ovis:open-setup-guide")); });
    expect(hook.guide).toBeNull();
    await page.render(null);
    await mount(false, REOPENED);
    expect(hook.guide?.step).toBe("setup");
    await page.render(createElement(Probe, { watching: true }));
    expect(hook.guide).toBeNull();
  });

  async function mountFacts(facts: SetupGuideFacts): Promise<(next: SetupGuideFacts) => Promise<void>> {
    let current = facts;
    function Facts() { hook = useSetupGuide(current); return null; }
    await page.render(createElement(Facts));
    return async (next) => { current = next; await page.render(createElement(Facts)); };
  }

  it.each([
    ["guide record", GUIDE_STORAGE_KEY, CLOSED, false],
    ["saved settings", SETTINGS_STORAGE_KEY, "{}", false],
    ["watching device", null, null, true],
  ] as const)("is settled at once with %s", async (_name, key, val, watching) => {
    if (key && val) page.window.localStorage.setItem(key, val);
    await mountFacts({ enabled: true, workspaces: null, pairingGate: undefined, watching });
    expect(hook.settled).toBe(true);
  });

  it("is not settled on a fresh browser until the first-run decision is made", async () => {
    const update = await mountFacts({ enabled: true, workspaces: null, pairingGate: undefined, watching: false });
    expect(hook.settled).toBe(false);
    await update({ enabled: true, workspaces: 0, pairingGate: "open", watching: false });
    await act(async () => { await Promise.resolve(); });
    expect(hook.settled).toBe(true);
  });
});

describe("useOtherDevice", () => {
  let reads = 0;
  let page: Page;
  let name: string | null = null;
  beforeEach(() => {
    reads = 0;
    page = openPage();
    page.stubGlobals({
      fetch: async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/devices")) reads += 1;
        return new Response(JSON.stringify({ devices: [{ id: "phone", label: "Pixel 9", role: "drive", created_at: "2026-11-15T00:00:00Z", last_seen_at: null, current: false }] }), { headers: { "content-type": "application/json" } });
      },
    });
  });
  afterEach(async () => { await page.close(); });

  it("with pending, is undefined until the list answers, and null after a failed read", async () => {
    let seen: (string | null | undefined)[] = [];
    function Probe() { seen.push(useOtherDevice(true, "x", true)); return null; }
    await page.render(createElement(Probe));
    expect([seen[0], seen.at(-1)]).toEqual([undefined, "Pixel 9"]);
    await page.render(null);
    page.stubGlobals({ fetch: async () => { throw new TypeError("Failed to fetch"); } });
    seen = [];
    await page.render(createElement(Probe));
    expect([seen[0], seen.at(-1)]).toEqual([undefined, null]);
  });

  it("reads the devices again when the step changes, and when it is enabled again", async () => {
    function Probe({ enabled, again }: { enabled: boolean; again: string }) { name = useOtherDevice(enabled, again); return null; }
    for (const [enabled, again, wantReads] of [[true, "phone", 1], [true, "done", 2], [false, "done", 2], [true, "done", 3]] as const) {
      await page.render(createElement(Probe, { enabled, again }));
      expect(reads).toBe(wantReads);
    }
    expect(name).toBe("Pixel 9");
  });
});
