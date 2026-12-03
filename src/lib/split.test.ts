import { describe, expect, it } from "bun:test";
import { activateSlot, besideSide, closeSlots, dockPane, draggedPane, dropSide, dropZone, MAX_SPLIT_SLOTS, paneDragData, pickInSlot, resizeSplit, sideZone, slotRects, slotSide, slotsOf, splitDividers, splitShows, storedSplit, storeSplit, withoutSlots, zoneRect, type SplitChange, type SplitState } from "./split.ts";
import { memoryStorage, withGlobals } from "./test-helpers.ts";

const A = { machineId: "local", paneId: "w1:p1" };
const B = { machineId: "local", paneId: "w1:p2" };
const C = { machineId: "pc2", paneId: "w1:p1" };
const D = { machineId: "pc2", paneId: "w2:p1" };

const halves = (other: typeof A, bSide: "left" | "right", active: "a" | "b"): SplitState => ({
  root: { dir: "row", ratio: 0.5, first: { slot: bSide === "left" ? "b" : "a" }, second: { slot: bSide === "left" ? "a" : "b" } },
  panes: { [active === "a" ? "b" : "a"]: other },
  active,
});
const threePane = () => dockPane(halves(A, "right", "b"), B, C, { slot: "b", edge: "bottom" })!.split!;

describe("split view", () => {
  it("opens a dropped pane beside the single one, including slot b and self-drop, and ignores no-ops", () => {
    expect(dockPane(null, A, B, { slot: "a", edge: "right" })).toEqual({ split: halves(A, "right", "b"), solo: "b", select: B });
    expect(dockPane(null, A, B, { slot: "a", edge: "left" })).toEqual({ split: halves(A, "left", "b"), solo: "b", select: B });
    expect(slotSide(halves(A, "left", "b"), "a")).toBe("right");
    expect(dockPane(null, A, A, { slot: "a", edge: "left" })!.split).toEqual(halves(A, "left", "b"));

    const fromB = dockPane(null, A, B, { slot: "b", edge: "right" }, "b")!;
    expect([fromB.split, slotSide(fromB.split!, "a"), slotSide(fromB.split!, "b")]).toEqual([halves(A, "left", "a"), "right", "left"]);

    expect(dockPane(null, null, B, { slot: "a", edge: "left" })).toBeNull();
    expect(dockPane(halves(A, "right", "b"), B, B, { slot: "b", edge: null })).toBeNull();
  });

  it("replaces, duplicates, or activates slots without moving panes", () => {
    const split = halves(A, "right", "b");
    expect(dockPane(split, B, C, { slot: "b", edge: null })).toEqual({ split, solo: "b", select: C });
    expect(dockPane(split, B, C, { slot: "a", edge: null })).toEqual({ split: halves(B, "right", "a"), solo: "a", select: C });
    expect(dockPane(split, B, B, { slot: "a", edge: null })!.split).toEqual(halves(B, "right", "a"));
    expect(dockPane(split, B, A, { slot: "b", edge: null })!.split).toEqual(split);

    const activated = activateSlot(split, B, "a")!;
    expect([activated, slotSide(activated.split!, "a")]).toEqual([{ split: halves(B, "right", "a"), solo: "a", select: A }, "left"]);
    expect([activateSlot(split, B, "b"), activateSlot(split, B, "z")]).toEqual([null, null]);
  });

  it("maps a half of the area to its slot as the two halves took a drop", () => {
    const split = halves(A, "right", "b");
    const stacked = dockPane(null, A, B, { slot: "a", edge: "bottom" })!.split!;
    const three = threePane();
    expect([
      sideZone(null, "a", "left"),
      sideZone(split, "b", "left"),
      sideZone(split, "b", "right"),
      sideZone(stacked, "b", "left"),
      sideZone({ ...stacked, active: "a", panes: { b: B } }, "a", "right"),
      sideZone(resizeSplit(three, "", 0.3), "c", "left"),
      sideZone(resizeSplit(three, "", 0.8), "c", "right"),
    ]).toEqual([
      { slot: "a", edge: "left" }, { slot: "a", edge: null }, { slot: "b", edge: null },
      { slot: "b", edge: null }, { slot: "a", edge: null }, { slot: "a", edge: null }, { slot: "a", edge: null },
    ]);
  });

  it("reads only a pane's drag data", () => {
    expect([draggedPane(paneDragData(C)), draggedPane('{"workspace_id":"w1"}'), draggedPane("not json")]).toEqual([C, null, null]);
  });

  it.each([
    [100, 0, 400, undefined, "left"], [250, 0, 400, undefined, "right"],
    [299, 100, 400, undefined, "left"], [300, 100, 400, undefined, "right"], [301, 100, 400, null, "right"],
    [212, 0, 400, "left", "left"], [213, 0, 400, "left", "right"], [188, 0, 400, "right", "right"], [187, 0, 400, "right", "left"],
    [30, 0, 40, "left", "left"], [31, 0, 40, "left", "right"], [10, 0, 40, "right", "right"], [9, 0, 40, "right", "left"],
    [1_012, 0, 2_000, "left", "left"], [1_013, 0, 2_000, "left", "right"],
    [-301, -500, 400, undefined, "left"], [-300, -500, 400, undefined, "right"],
    [-288, -500, 400, "left", "left"], [-287, -500, 400, "left", "right"], [-312, -500, 400, "right", "right"], [-313, -500, 400, "right", "left"],
  ] as const)("dropSide(%i, %i, %i, %o) -> %s", (x, left, width, prev, want) => {
    expect(dropSide(x, left, width, prev)).toBe(want);
  });

  it("keeps the preview steady across the middle band and commits to it on release", () => {
    let previous = dropSide(199, 0, 400);
    for (const x of [201, 198, 204, 212, 190]) expect(previous = dropSide(x, 0, 400, previous)).toBe("left");
    expect(previous = dropSide(213, 0, 400, previous)).toBe("right");
    for (const x of [205, 199, 201, 188]) expect(previous = dropSide(x, 0, 400, previous)).toBe("right");

    const preview = dropSide(205, 0, 400, "left");
    expect([preview, dropSide(205, 0, 400)]).toEqual(["left", "right"]);
    const result = dockPane(null, A, B, sideZone(null, "a", dropSide(208, 0, 400, preview))!)!;
    expect([slotSide(result.split!, result.split!.active), result.select]).toEqual([preview, B]);
  });

  it("puts a pane beside another on the nearest proportional edge with hysteresis", () => {
    const pane = { left: 100, top: 50, width: 800, height: 200 };
    for (const [x, y, prev, want] of [
      [150, 150, undefined, "left"], [850, 150, undefined, "right"], [500, 70, undefined, "up"], [500, 240, undefined, "down"], [200, 90, undefined, "left"],
      [160, 66, undefined, "left"], [160, 66, "up", "up"], [160, 90, "up", "left"], [500, 150, "right", "right"], [500, 150, "down", "down"],
    ] as const) expect(besideSide(x, y, pane, prev)).toBe(want);
  });
});

describe("split rows and columns", () => {
  const box = { left: 0, top: 0, width: 1000, height: 800 };

  it("opens a pane above, below, or beside from edge bands, and in place from middle", () => {
    expect([
      dropZone(500, 100, box, null, "a"), dropZone(500, 700, box, null, "a"), dropZone(100, 400, box, null, "a"),
      dropZone(505, 400, box, null, "a", { slot: "a", edge: "left" }), dropZone(500, 900, box, null, "a"),
    ]).toEqual([
      { slot: "a", edge: "top" }, { slot: "a", edge: "bottom" }, { slot: "a", edge: "left" }, { slot: "a", edge: "left" }, null,
    ]);

    const split = halves(A, "right", "b");
    expect([dropZone(560, 400, box, split, "b"), dropZone(750, 700, box, split, "b"), dropZone(750, 400, box, split, "b")])
      .toEqual([{ slot: "b", edge: "left" }, { slot: "b", edge: "bottom" }, { slot: "b", edge: null }]);

    const below = dockPane(split, B, C, { slot: "b", edge: "bottom" })!;
    expect([below.select, below.split!.active, slotsOf(below.split!.root), below.split!.panes, slotSide(below.split!, "a")]).toEqual([C, "c", ["a", "b", "c"], { a: A, b: B }, null]);
    expect(slotRects(below.split!.root)).toEqual(new Map([["a", { x: 0, y: 0, w: 0.5, h: 1 }], ["b", { x: 0.5, y: 0, w: 0.5, h: 0.5 }], ["c", { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }]]));
    expect(zoneRect({ slot: "b", edge: "bottom" }, split, "b")).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  });

  it("takes no new slot past the limit: a full area opens a pane in a slot's place", () => {
    let state: SplitState | null = null, active = A;
    for (const [index, pane] of [B, C, D].entries()) {
      const change: SplitChange = dockPane(state, active, pane, { slot: state?.active ?? "a", edge: "right" })!;
      state = change.split; active = change.select;
      expect(slotsOf(state!.root)).toHaveLength(index + 2);
    }
    expect(slotsOf(state!.root)).toHaveLength(MAX_SPLIT_SLOTS);
    expect(dockPane(state, active, A, { slot: state!.active, edge: "left" })).toBeNull();
    const rect = slotRects(state!.root).get(state!.active)!;
    expect(dropZone((rect.x + 0.01) * 1000, (rect.y + rect.h / 2) * 800, box, state, "a")).toEqual({ slot: state!.active, edge: null });
  });

  it("closes slots into siblings, picks into another slot, and clamps resized dividers", () => {
    const three = threePane();
    expect(closeSlots(three, C, new Set(["c"]))).toEqual({ split: halves(A, "right", "b"), solo: "b", select: B });
    const left = closeSlots(three, C, new Set(["a"]))!;
    expect([left.select, left.split!.root]).toEqual([C, { dir: "column", ratio: 0.5, first: { slot: "b" }, second: { slot: "c" } }]);
    expect(withoutSlots(three, new Set(["a"]))).toEqual({ split: { ...three, root: left.split!.root, panes: { b: B } }, solo: "c" });
    expect(withoutSlots(three, new Set(["a", "b"]))).toEqual({ split: null, solo: "c" });
    expect(closeSlots(halves(A, "right", "b"), B, new Set(["b"]))).toEqual({ split: null, solo: "a", select: A });
    expect(closeSlots(halves(A, "right", "b"), B, new Set(["a"]))).toEqual({ split: null, solo: "b", select: B });

    const picked = pickInSlot(three, C, "a", D)!;
    expect([picked.select, picked.split!.active, picked.split!.panes, splitShows(picked.split, C), splitShows(picked.split, D)]).toEqual([D, "a", { b: B, c: C }, true, false]);

    expect(splitDividers(three.root).map(({ path, dir, area }) => ({ path, dir, area }))).toEqual([
      { path: "", dir: "row", area: { x: 0, y: 0, w: 1, h: 1 } },
      { path: "1", dir: "column", area: { x: 0.5, y: 0, w: 0.5, h: 1 } },
    ]);
    expect(slotRects(resizeSplit(three, "", 0.3).root).get("b")).toEqual({ x: 0.3, y: 0, w: 0.7, h: 0.5 });
    expect((resizeSplit(three, "1", 0.01).root as { second: { ratio: number } }).second.ratio).toBe(0.15);
    expect((resizeSplit(three, "1", 0.99).root as { second: { ratio: number } }).second.ratio).toBe(0.85);
    expect([resizeSplit(three, "", Number.NaN), resizeSplit(three, "", 0.5)]).toEqual([three, three]);
  });
});

describe("split storage", () => {
  const storageKey = "ovis:split";

  it("stores and restores splits in sessionStorage only, migrates legacy format, and rejects invalid payloads", () => {
    const session = memoryStorage(), local = memoryStorage();
    withGlobals({ window: { sessionStorage: session, localStorage: local } }, () => {
      const split = halves(A, "right", "b");
      storeSplit(split);
      expect([session.getItem(storageKey), local.getItem(storageKey), storedSplit()]).toEqual([JSON.stringify(split), null, split]);
      storeSplit(null);
      expect([session.getItem(storageKey), local.getItem(storageKey)]).toEqual([null, null]);

      session.setItem(storageKey, JSON.stringify({ other: A, bSide: "left", active: "a" }));
      expect(storedSplit()).toEqual(halves(A, "left", "a"));

      const resized = resizeSplit(threePane(), "", 0.35);
      storeSplit(resized);
      expect(storedSplit()).toEqual(resized);

      for (const invalid of [
        { other: A, bSide: "up", active: "a" },
        { root: { slot: "a" }, panes: {}, active: "a" },
        { root: { dir: "row", ratio: 0.5, first: { slot: "a" }, second: { slot: "a" } }, panes: {}, active: "a" },
        { root: { dir: "row", ratio: 0.01, first: { slot: "a" }, second: { slot: "b" } }, panes: { b: A }, active: "a" },
        { root: { dir: "row", ratio: 0.5, first: { slot: "a" }, second: { slot: "b" } }, panes: {}, active: "a" },
        { root: { dir: "row", ratio: 0.5, first: { slot: "A1" }, second: { slot: "b" } }, panes: { b: A }, active: "A1" },
      ]) {
        session.setItem(storageKey, JSON.stringify(invalid));
        expect(storedSplit()).toBeNull();
      }
    });
  });

  it("keeps storage access failures non-fatal", () => {
    const denied = () => { throw new Error("storage denied"); };
    withGlobals({ window: { sessionStorage: { getItem: denied, setItem: denied, removeItem: denied } } }, () => {
      expect(storedSplit()).toBeNull();
      expect(() => storeSplit(halves(A, "right", "b"))).not.toThrow();
      expect(() => storeSplit(null)).not.toThrow();
    });
  });
});
