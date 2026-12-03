import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { finalStep, HERDR_MOUSE_SCROLL_LINES, wheelSteps } from "./wheelSteps.ts";
import { layoutScroll } from "./layoutScroll.ts";
import { claimTouchStroke, TOUCH_STROKE_CLAIMED } from "./touchClaim.ts";
import { drawerSettles, EDGE_PX, FLING_SPEED, SWIPE_PX, swipeVerdict, watchDrawerSwipe as watchDrawerSwipeListener } from "./edgeSwipe.ts";
import { stubGlobals, withGlobals } from "./test-helpers.ts";

const watchDrawerSwipe = (isOpen: () => boolean, setOpen: (open: boolean) => void, canOpen = () => true) =>
  watchDrawerSwipeListener(isOpen, setOpen, canOpen);

describe("swipeVerdict", () => {
  test.each<[string, Array<[boolean, number, number, number, ReturnType<typeof swipeVerdict>]>]>([
    ["a swipe in from the left edge opens the closed drawer", [[false, 4, 20, 2, "claim"], [false, 4, SWIPE_PX, 5, "open"]]],
    ["a flat rightward stroke opens from mid-screen, including the angle boundary", [
      [false, 200, 20, 10, "pending"], [false, 200, SWIPE_PX, SWIPE_PX / 2, "open"], [false, 200, SWIPE_PX, -SWIPE_PX / 2, "open"],
      [false, 200, -SWIPE_PX, 0, "ignore"], [false, 200, 3, 2, "pending"],
    ]],
    ["diagonal strokes scroll away from the edge, which keeps its looser angle", [
      [false, EDGE_PX + 1, 56, 29, "ignore"], [false, 200, 56, -29, "ignore"], [false, EDGE_PX, 56, 40, "open"], [true, 200, -56, 40, "close"],
    ]],
    ["a vertical stroke from the edge still scrolls", [[false, 4, 12, 40, "ignore"]]],
    ["a tiny movement is not a direction yet", [[false, 4, 3, 2, "pending"]]],
    ["a swipe to the left anywhere closes the open drawer", [[true, 200, -20, 3, "claim"], [true, 200, -SWIPE_PX, 3, "close"], [true, 200, SWIPE_PX, 3, "ignore"]]],
  ])("%s", (_name, cases) => {
    for (const [open, startX, dx, dy, expected] of cases) expect(swipeVerdict(open, startX, dx, dy)).toBe(expected);
  });
});

describe("drawerSettles", () => {
  test("let go slowly, the drawer stays open when more than half of it shows", () => {
    expect([drawerSettles(170, 300, 0), drawerSettles(130, 300, 0)]).toEqual([true, false]);
  });

  test("a flick settles it the way it went, wherever it is let go", () => {
    expect([drawerSettles(40, 300, FLING_SPEED), drawerSettles(260, 300, -FLING_SPEED)]).toEqual([true, false]);
  });
});

describe("watchDrawerSwipe", () => {
  type Handler = (event: unknown) => void;
  let listeners: Map<string, Handler>;
  let restoreGlobals: () => void;
  let narrow: { matches: boolean; addEventListener(type: string, handler: Handler): void; removeEventListener(type: string): void };
  let modal: unknown, selection: { isCollapsed: boolean };
  let docObj: Record<string, unknown>, winObj: Record<string, unknown>;

  beforeEach(() => {
    listeners = new Map();
    narrow = { matches: true, addEventListener: (_t, h) => { listeners.set("media-change", h); }, removeEventListener: () => { listeners.delete("media-change"); } };
    modal = null; selection = { isCollapsed: true };
    winObj = { matchMedia: () => narrow, addEventListener: (t: string, h: Handler) => listeners.set(`window:${t}`, h), removeEventListener: (t: string) => listeners.delete(`window:${t}`) };
    docObj = {
      addEventListener: (t: string, h: Handler) => listeners.set(t, h),
      removeEventListener: (t: string) => listeners.delete(t),
      querySelector: () => modal,
      getSelection: () => selection,
    };
    restoreGlobals = stubGlobals({ window: winObj, document: docObj });
  });
  afterEach(() => { restoreGlobals(); });

  const makeDrawer = (style: Record<string, string> = {}) => ({ style, getBoundingClientRect: () => ({ width: 300 }) });
  const inlineStyle = () => {
    const values = new Map<string, { value: string; priority: string }>();
    return {
      getPropertyValue: (p: string) => values.get(p)?.value ?? "",
      getPropertyPriority: (p: string) => values.get(p)?.priority ?? "",
      setProperty: (p: string, value: string, priority = "") => { values.set(p, { value, priority }); },
      removeProperty: (p: string) => { const old = values.get(p)?.value ?? ""; values.delete(p); return old; },
    };
  };
  const scrollTarget = () => {
    const target = { scrollHeight: 500, clientHeight: 100, scrollTop: 100, scrollWidth: 200, clientWidth: 100, scrollLeft: 0, parentElement: null, style: inlineStyle(),
      dispatchEvent: (event: Event) => { listeners.get(event.type)?.({ target }); return true; } };
    return target;
  };
  const stroke = (points: [number, number][], open = false, target: unknown = null, midway?: () => void) => {
    const calls: boolean[] = [];
    const stop = watchDrawerSwipe(() => open, (next) => calls.push(next));
    let reached = 0;
    const event = (x: number, y: number) => {
      let blocked = false;
      return { touches: [{ clientX: x, clientY: y }], preventDefault: () => { blocked = true; }, stopPropagation: () => { blocked = true; }, get blocked() { return blocked; } };
    };
    const [first, ...rest] = points;
    listeners.get("touchstart")!({ ...event(first![0], first![1]), target });
    for (const [i, [x, y]] of rest.entries()) {
      if (i === 1) midway?.();
      const move = event(x, y);
      listeners.get("touchmove")!(move);
      if (!move.blocked) reached++;
    }
    listeners.get("touchend")!({ touches: [] });
    stop();
    return { reached, calls };
  };

  test("an unavailable closed drawer leaves interior and edge strokes with the page", () => {
    for (const x of [4, 200]) {
      const calls: boolean[] = [], target = scrollTarget();
      let claims = 0;
      target.dispatchEvent = () => { claims++; return true; };
      const stop = watchDrawerSwipe(() => false, (next) => calls.push(next), () => false);
      const event = (dx: number, dy: number) => ({ target, touches: [{ clientX: x + dx, clientY: 300 + dy }],
        preventDefault() { throw new Error("page scroll prevented"); }, stopPropagation() { throw new Error("page move stopped"); } });
      listeners.get("touchstart")!(event(0, 0));
      for (const [dx, dy] of [[54, 27], [70, 30], [70, 90]] as const) listeners.get("touchmove")!(event(dx, dy));
      listeners.get("touchend")!({ touches: [] });
      expect([calls, claims, target.style.getPropertyValue("overflow-y")]).toEqual([[], 0, ""]);
      stop();
    }
  });

  test("an unavailable drawer preserves the terminal remainder until lift", () => {
    const target = new EventTarget(), stepPixels = 16.5 * HERDR_MOUSE_SCROLL_LINES;
    let pixels = 0, reports = 0, lastY = 300;
    target.addEventListener(TOUCH_STROKE_CLAIMED, () => { pixels = 0; });
    const stop = watchDrawerSwipe(() => false, () => { throw new Error("drawer opened"); }, () => false);
    const event = (x: number, y: number) => {
      let blocked = false;
      return { target, touches: [{ clientX: x, clientY: y }], preventDefault() { blocked = true; }, stopPropagation() { blocked = true; }, get blocked() { return blocked; } };
    };
    listeners.get("touchstart")!(event(200, 300));
    for (const [x, y] of [[254, 327], [270, 330]] as const) {
      const move = event(x, y);
      listeners.get("touchmove")!(move);
      if (!move.blocked) { const next = wheelSteps(pixels + y - lastY, stepPixels); reports += next.steps; pixels = next.rest; lastY = y; }
    }
    listeners.get("touchend")!({ touches: [] });
    expect(reports + finalStep(pixels, stepPixels)).toBe(1);
    stop();
  });

  test("availability is rechecked before claiming a pending interior stroke", () => {
    let available = true;
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => false, (n) => calls.push(n), () => available);
    const event = (x: number) => ({ touches: [{ clientX: x, clientY: 300 }], preventDefault() { throw new Error("page scroll prevented"); }, stopPropagation() { throw new Error("page move stopped"); } });
    listeners.get("touchstart")!(event(200)); listeners.get("touchmove")!(event(230));
    available = false;
    listeners.get("touchmove")!(event(270)); listeners.get("touchend")!({ touches: [] });
    expect(calls).toEqual([]);
    stop();
  });

  test("an already open drawer can close even when opening is blocked", () => {
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => true, (n) => calls.push(n), () => false);
    const event = (x: number) => ({ touches: [{ clientX: x, clientY: 300 }], preventDefault() {}, stopPropagation() {} });
    listeners.get("touchstart")!(event(200)); listeners.get("touchmove")!(event(130)); listeners.get("touchend")!({ touches: [] });
    expect(calls).toEqual([false]);
    stop();
  });

  test.each<[string, [number, number][], boolean, { reached: number; calls: boolean[] }]>([
    ["a claimed stroke that comes back within the slop keeps every move from the page", [[4, 400], [24, 400], [6, 400], [5, 400]], false, { reached: 0, calls: [] }],
    ["a claimed stroke that comes back and goes on opens the drawer once, and keeps its moves", [[4, 400], [24, 400], [6, 400], [70, 400], [90, 460], [120, 520]], false, { reached: 0, calls: [true] }],
    ["a flat mid-screen stroke opens and retains the stroke after opening", [[200, 300], [220, 305], [260, 320], [280, 370]], false, { reached: 1, calls: [true] }],
    ["an initially flat interior stroke turns into scrolling without cancelling either move", [[200, 300], [220, 302], [220, 370]], false, { reached: 2, calls: [] }],
    ["a diagonal mid-screen stroke stays with the page even if it later flattens", [[200, 300], [220, 311], [280, 311]], false, { reached: 2, calls: [] }],
    ["a vertical stroke from mid-screen belongs to the page", [[200, 300], [200, 330], [200, 360], [200, 400]], false, { reached: 3, calls: [] }],
    ["a swipe to the left closes the open drawer", [[300, 400], [270, 400], [200, 400]], true, { reached: 0, calls: [false] }],
    ["a stroke that turns to scrolling before the drawer moved goes back to the page", [[4, 300], [15, 302], [15, 360], [15, 430]], false, { reached: 2, calls: [] }],
  ])("%s", (_name, points, open, expected) => { expect(stroke(points, open)).toEqual(expected); });

  test("a divider excludes opening, but still permits closing the open drawer", () => {
    const divider = { getAttribute: (n: string) => n === "role" ? "separator" : null, parentElement: null };
    for (const target of [divider, { parentElement: divider }]) {
      expect(stroke([[200, 300], [230, 300], [280, 300]], false, target)).toEqual({ reached: 2, calls: [] });
      expect(stroke([[200, 300], [170, 300], [120, 300]], true, target)).toEqual({ reached: 0, calls: [false] });
    }
  });

  test("only a committed interior opening cancels the origin's pending touch work, once", () => {
    const target = new EventTarget();
    let claims = 0;
    target.addEventListener(TOUCH_STROKE_CLAIMED, () => claims++);
    stroke([[200, 300], [220, 302]], false, target);
    stroke([[200, 300], [220, 302], [220, 370]], false, target);
    stroke([[4, 300], [24, 302], [70, 302]], false, target);
    expect(claims).toBe(0);
    stroke([[200, 300], [220, 310], [260, 326], [280, 330], [300, 340]], false, target);
    expect(claims).toBe(1);
    stroke([[300, 300], [240, 300], [200, 300]], true, target);
    expect(claims).toBe(1);
  });

  test.each(["touchend", "touchcancel"])("a replaced transcript row carries the pending stroke through %s", (ending) => {
    const host = scrollTarget(), row = Object.assign(new EventTarget(), { isConnected: true, parentElement: host });
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => false, (n) => calls.push(n));
    const move = (x: number) => Object.assign(new Event("touchmove", { cancelable: true }), { touches: [{ clientX: x, clientY: 300 }] });
    try {
      listeners.get("touchstart")?.({ ...move(200), target: row, composedPath: () => [row, host] });
      const pending = move(230);
      listeners.get("touchmove")?.(pending);
      expect(pending.defaultPrevented).toBe(false);
      row.isConnected = false; row.dispatchEvent(move(270));
      expect([calls, host.style.getPropertyValue("overflow-y")]).toEqual([[true], "hidden"]);
      row.dispatchEvent(new Event(ending));
      expect(host.style.getPropertyValue("overflow-y")).toBe("");
      const afterLift = move(280);
      row.dispatchEvent(afterLift);
      expect(afterLift.defaultPrevented).toBe(false);
    } finally { stop(); }
  });

  test("only the committed interior opening locks scroll axes, then restores inline values and priorities", () => {
    for (const ending of ["touchend", "touchcancel", "second-finger", "wide", "cleanup", "set-open-throws", "partial-lock-throws", "hidden", "pagehide", "blur", "detached"] as const) {
      narrow.matches = true;
      const target = scrollTarget(), originListeners = new Map<string, EventListener>();
      if (ending === "detached") Object.assign(target, { addEventListener: (t: string, h: EventListener) => originListeners.set(t, h), removeEventListener: (t: string) => originListeners.delete(t) });
      target.style.setProperty("overflow-x", "scroll", "important");
      target.style.setProperty("overflow-y", "auto");
      docObj["getElementById"] = () => makeDrawer();
      let open = false;
      const stop = watchDrawerSwipe(() => open, (n) => { if (ending === "set-open-throws" && n) throw new Error("open failed"); open = n; });
      const event = (x: number) => ({ touches: [{ clientX: x, clientY: 300 }], target, cancelable: false, stopPropagation() {}, timeStamp: x });
      listeners.get("touchstart")!(event(200)); listeners.get("touchmove")!(event(220));
      expect([target.style.getPropertyValue("overflow-x"), target.style.getPropertyValue("overflow-y")]).toEqual(["scroll", "auto"]);
      if (ending === "partial-lock-throws") {
        const set = target.style.setProperty;
        target.style.setProperty = (p, v, pr) => { if (p === "overflow-y" && v === "hidden") throw new Error("lock failed"); set(p, v, pr); };
      }
      if (ending === "set-open-throws" || ending === "partial-lock-throws") {
        expect(() => listeners.get("touchmove")!(event(270))).toThrow();
      } else {
        listeners.get("touchmove")!(event(270));
        expect([target.style.getPropertyValue("overflow-x"), target.style.getPropertyValue("overflow-y")]).toEqual(["hidden", "hidden"]);
        if (ending === "hidden") { docObj["visibilityState"] = "hidden"; listeners.get("visibilitychange")!({}); }
        else if (ending === "pagehide" || ending === "blur") listeners.get(`window:${ending}`)!({});
        else if (ending === "detached") { Object.assign(target, { isConnected: false }); originListeners.get("touchend")?.(new Event("touchend")); expect(originListeners.size).toBe(0); }
        else if (ending === "cleanup") stop();
        else if (ending === "wide") { narrow.matches = false; listeners.get("media-change")!({}); }
        else if (ending === "second-finger") listeners.get("touchstart")!({ ...event(270), touches: [{ clientX: 270, clientY: 300 }, { clientX: 290, clientY: 300 }] });
        else listeners.get(ending)!({ touches: [], timeStamp: 400 });
      }
      expect([target.style.getPropertyValue("overflow-x"), target.style.getPropertyPriority("overflow-x"), target.style.getPropertyValue("overflow-y"), target.style.getPropertyPriority("overflow-y")])
        .toEqual(["scroll", "important", "auto", ""]);
      stop();
    }
  });

  test("folded hosts lock only the scrollable axis and adopted hosts lock both", () => {
    for (const folded of [true, false]) {
      withGlobals({ getComputedStyle: () => ({ overflowX: folded ? "hidden" : "auto", overflowY: "auto" }) }, () => {
        const target = scrollTarget();
        expect(stroke([[200, 300], [260, 300], [280, 250]], false, target, () => {
          expect([target.style.getPropertyValue("overflow-x"), target.style.getPropertyValue("overflow-y")]).toEqual([folded ? "" : "hidden", "hidden"]);
        })).toEqual({ reached: 0, calls: [true] });
        expect([target.style.getPropertyValue("overflow-x"), target.style.getPropertyValue("overflow-y")]).toEqual(["", ""]);
      });
    }
  });

  test("yielding before a claim never locks, and absent inline declarations are removed after lift", () => {
    const target = scrollTarget();
    let writes = 0;
    const set = target.style.setProperty;
    target.style.setProperty = (...args) => { writes++; set(...args); };
    expect(stroke([[200, 300], [220, 310], [270, 330]], false, target, () => { target.scrollTop -= 10; })).toEqual({ reached: 2, calls: [] });
    expect(writes).toBe(0);
    target.scrollTop = 100;
    expect(stroke([[200, 300], [220, 300], [270, 300]], false, target)).toEqual({ reached: 1, calls: [true] });
    expect([writes, target.style.getPropertyValue("overflow-x"), target.style.getPropertyValue("overflow-y")]).toEqual([2, "", ""]);
  });

  test("an interior gesture that already scrolled vertically or horizontally stays with the page", () => {
    const target = scrollTarget();
    expect(stroke([[200, 300], [220, 310], [270, 330]], false, target, () => { target.scrollTop = 90; })).toEqual({ reached: 2, calls: [] });
    expect(stroke([[200, 300], [220, 310], [270, 330]], false, target, () => { target.scrollLeft = 10; })).toEqual({ reached: 2, calls: [] });
  });

  test("an unchanged scroll container still allows an interior opening", () => {
    expect(stroke([[200, 300], [220, 310], [270, 330]], false, scrollTarget())).toEqual({ reached: 1, calls: [true] });
  });

  test("a late compositor scroll yields the drawer too, instead of letting it stay open over scrolling", () => {
    const target = scrollTarget(), drawer = makeDrawer();
    docObj["getElementById"] = () => drawer;
    expect(stroke([[200, 300], [260, 310], [300, 320]], false, target, () => { target.scrollTop = 90; listeners.get("scroll")!({ target }); })).toEqual({ reached: 1, calls: [true, false] });
    expect(drawer.style["transform"]).toBe("");
  });

  test("explicit layout following keeps opening through growth, shrinkage and two-stage near-end moves", () => {
    for (const committed of [false, true]) for (const resize of [20, -20, 0]) {
      const target = scrollTarget(); target.scrollTop = 380;
      const points: [number, number][] = committed ? [[200, 300], [260, 310], [300, 320]] : [[200, 300], [220, 310], [270, 330]];
      expect(stroke(points, false, target, () => {
        layoutScroll(target as unknown as HTMLElement, () => {
          target.scrollHeight += resize; target.scrollTop += resize / 2;
          layoutScroll(target as unknown as HTMLElement, () => { target.scrollTop += resize / 2; });
        });
        layoutScroll(target as unknown as HTMLElement, () => { target.scrollTop = target.scrollHeight - target.clientHeight; });
        listeners.get("scroll")!({ target });
      })).toEqual({ reached: committed ? 0 : 1, calls: [true] });
    }
  });

  test("native movement cannot be hidden by an automatic absolute write before its scroll event arrives", () => {
    for (const committed of [false, true]) {
      const target = scrollTarget();
      const points: [number, number][] = committed ? [[200, 300], [260, 310], [300, 320]] : [[200, 300], [220, 310], [270, 330]];
      expect(stroke(points, false, target, () => {
        target.scrollTop -= 10;
        layoutScroll(target as unknown as HTMLElement, () => { target.scrollTop = 400; });
      })).toEqual({ reached: committed ? 1 : 2, calls: committed ? [true, false] : [] });
    }
  });

  test("a native scroll after an automatic write still wins", () => {
    const target = scrollTarget();
    expect(stroke([[200, 300], [260, 310], [300, 320]], false, target, () => {
      layoutScroll(target as unknown as HTMLElement, () => { target.scrollTop += 20; });
      target.scrollTop -= 10;
      listeners.get("scroll")!({ target });
    })).toEqual({ reached: 1, calls: [true, false] });
  });

  test("a browser clamp to a shorter end needs no layout notification", () => {
    const target = scrollTarget(); target.scrollTop = 380;
    expect(stroke([[200, 300], [260, 310], [300, 320]], false, target, () => {
      target.scrollHeight = 400; target.scrollTop = 300; listeners.get("scroll")!({ target });
    })).toEqual({ reached: 0, calls: [true] });
  });

  test("a native scroll at lift yields, but later receipt scrolls cannot close a settled drawer", () => {
    for (const phase of ["at-lift", "after-lift", "after-layout"] as const) {
      const target = scrollTarget();
      docObj["getElementById"] = () => makeDrawer();
      let open = false;
      const stop = watchDrawerSwipe(() => open, (n) => { open = n; });
      listeners.get("touchstart")!({ touches: [{ clientX: 200, clientY: 300 }], target, timeStamp: 0 });
      listeners.get("touchmove")!({ touches: [{ clientX: 270, clientY: 310 }], cancelable: false, stopPropagation() {}, timeStamp: 100 });
      expect(open).toBe(true);
      if (phase === "at-lift") target.scrollTop -= 10;
      listeners.get("touchend")!({ touches: [], timeStamp: 250 });
      if (phase === "after-layout") { layoutScroll(target as unknown as HTMLElement, () => { target.scrollTop += 50; }); listeners.get("scroll")!({ target }); expect(open).toBe(true); }
      if (phase !== "at-lift") { target.scrollTop -= 10; listeners.get("scroll")!({ target }); }
      expect(open).toBe(phase !== "at-lift");
      stop();
    }
  });

  test("a new interaction does not attribute scrolling to an ended opening", () => {
    const target = scrollTarget();
    docObj["getElementById"] = () => makeDrawer();
    let open = false;
    const stop = watchDrawerSwipe(() => open, (n) => { open = n; });
    listeners.get("touchstart")!({ touches: [{ clientX: 200, clientY: 300 }], target, timeStamp: 0 });
    listeners.get("touchmove")!({ touches: [{ clientX: 270, clientY: 300 }], cancelable: false, stopPropagation() {}, timeStamp: 100 });
    listeners.get("touchend")!({ touches: [], timeStamp: 250 });
    expect(open).toBe(true);
    listeners.get("touchstart")!({ touches: [{ clientX: 200, clientY: 300 }], target: null, timeStamp: 300 });
    target.scrollTop -= 10; listeners.get("scroll")!({ target });
    expect(open).toBe(true);
    stop();
  });

  test("programmatic scrolling of overflow-hidden ancestors is not a native scroll", () => {
    withGlobals({ getComputedStyle: () => ({ overflowX: "hidden", overflowY: "hidden" }) }, () => {
      const target = scrollTarget();
      expect(stroke([[200, 300], [220, 310], [270, 330]], false, target, () => { target.scrollTop = 90; })).toEqual({ reached: 1, calls: [true] });
    });
  });

  test("ownership reaches a connected ancestor after a renderer replaces the original row", () => {
    const row = Object.assign(new EventTarget(), { isConnected: false }), host = Object.assign(new EventTarget(), { isConnected: true });
    let rowClaims = 0, hostClaims = 0;
    row.addEventListener(TOUCH_STROKE_CLAIMED, () => rowClaims++);
    host.addEventListener(TOUCH_STROKE_CLAIMED, () => hostClaims++);
    claimTouchStroke([row, host]);
    expect([rowClaims, hostClaims]).toEqual([0, 1]);
  });

  test("page-level scrolling also wins an undecided interior gesture", () => {
    expect(stroke([[200, 300], [220, 310], [270, 330]], false, null, () => { winObj["scrollY"] = 10; })).toEqual({ reached: 2, calls: [] });
  });

  test("a swipe over a dialog, the palette or a sheet leaves the drawer under it alone", () => {
    modal = {};
    expect(stroke([[4, 400], [24, 400], [90, 400]])).toEqual({ reached: 2, calls: [] });
  });

  test("a sheet opened after touchdown keeps a pending stroke from opening the drawer", () => {
    expect(stroke([[200, 400], [230, 400], [280, 400]], false, scrollTarget(), () => { modal = {}; })).toEqual({ reached: 2, calls: [] });
  });

  test("a swipe on a code block scrolled sideways scrolls it back instead", () => {
    const code = { scrollLeft: 40, scrollWidth: 900, clientWidth: 350, parentElement: null }, text = { scrollLeft: 0, scrollWidth: 0, clientWidth: 0, parentElement: code };
    for (const target of [code, text]) {
      expect(stroke([[200, 400], [230, 400], [270, 400]], false, target)).toEqual({ reached: 2, calls: [] });
      expect(stroke([[200, 400], [170, 400], [130, 400]], false, target)).toEqual({ reached: 2, calls: [] });
    }
    expect(stroke([[4, 400], [24, 400], [90, 400]], false, text)).toEqual({ reached: 2, calls: [] });
    code.scrollLeft = 0;
    expect(stroke([[200, 400], [230, 400], [270, 400]], false, text)).toEqual({ reached: 1, calls: [true] });
  });

  test("a stroke that goes on after the screen turned wide leaves the drawer alone", () => {
    expect(stroke([[4, 400], [24, 400], [90, 400]], false, null, () => { narrow.matches = false; })).toEqual({ reached: 1, calls: [] });
  });

  test("a stroke on a text field edits it, the drawer open or closed", () => {
    const input = { tagName: "TEXTAREA", scrollLeft: 0, scrollWidth: 0, clientWidth: 0, parentElement: null };
    expect(stroke([[4, 400], [24, 400], [90, 400]], false, input)).toEqual({ reached: 2, calls: [] });
    expect(stroke([[300, 400], [270, 400], [200, 400]], true, input)).toEqual({ reached: 2, calls: [] });
    const block = { isContentEditable: true, tagName: "DIV", scrollLeft: 0, scrollWidth: 0, clientWidth: 0, parentElement: null };
    expect(stroke([[4, 400], [24, 400], [90, 400]], false, { tagName: "SPAN", scrollLeft: 0, scrollWidth: 0, clientWidth: 0, parentElement: block })).toEqual({ reached: 2, calls: [] });
  });

  test("a stroke while text is selected drags the selection, not the drawer", () => {
    selection = { isCollapsed: false };
    expect(stroke([[4, 400], [24, 400], [90, 400]])).toEqual({ reached: 2, calls: [] });
    expect(stroke([[300, 400], [270, 400], [200, 400]], true)).toEqual({ reached: 2, calls: [] });
  });

  test("a selection begun mid-stroke, before the drawer moved, hands the stroke back", () => {
    expect(stroke([[4, 400], [24, 400], [40, 400], [90, 400]], false, null, () => { selection = { isCollapsed: false }; })).toEqual({ reached: 2, calls: [] });
  });

  test("the drawer is under the finger while it moves, and settles where it is let go", () => {
    const style: Record<string, string> = {}, seen: string[] = [];
    const drawer = makeDrawer(new Proxy(style, { set: (t, k: string, v: string) => { t[k] = v; if (k === "transform") seen.push(v); return true; } }));
    docObj["getElementById"] = (id: string) => (id === "workspace-drawer" ? drawer : null);
    const timed = stroke([[4, 400], [24, 400], [100, 400], [100, 400], [100, 400]]);
    expect(seen).toContain("translateX(-204px)");
    expect([timed.calls, style["transform"], style["visibility"]]).toEqual([[true, false], "", ""]);
  });

  test("a stroke whose end never came lets the drawer go at the next touch", () => {
    const drawer = makeDrawer(), scrim = { style: {} as Record<string, string> };
    docObj["getElementById"] = (id: string) => (id === "workspace-drawer" ? drawer : null);
    docObj["querySelector"] = (s: string) => (s === ".scrim" ? scrim : null);
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => true, (n) => calls.push(n));
    const event = (x: number, timeStamp: number) => ({ touches: [{ clientX: x, clientY: 400 }], target: null, timeStamp, preventDefault: () => {}, stopPropagation: () => {} });
    listeners.get("touchstart")!(event(360, 0)); listeners.get("touchmove")!(event(330, 16)); listeners.get("touchmove")!(event(290, 32));
    expect([calls, drawer.style["transform"], scrim.style["transition"]]).toEqual([[false], "translateX(-70px)", "none"]);
    listeners.get("touchstart")!(event(100, 5000));
    expect([calls, drawer.style["transform"], drawer.style["transition"], drawer.style["visibility"], scrim.style["transition"], scrim.style["opacity"]])
      .toEqual([[false, true], "", "", "", "", ""]);
    stop();
  });

  test("a flick that lifts after one move settles by its speed from the touch down", () => {
    const drawer = makeDrawer();
    docObj["getElementById"] = (id: string) => (id === "workspace-drawer" ? drawer : null);
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => false, (n) => calls.push(n));
    const event = (x: number, timeStamp: number) => ({ touches: [{ clientX: x, clientY: 400 }], target: null, timeStamp, preventDefault: () => {}, stopPropagation: () => {} });
    listeners.get("touchstart")!(event(4, 0)); listeners.get("touchmove")!(event(40, 20)); listeners.get("touchend")!({ touches: [], timeStamp: 30 });
    expect(calls).toEqual([true]);
    stop();
  });

  test("a decided flat interior move can open even when the browser no longer allows cancellation", () => {
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => false, (open) => calls.push(open));
    listeners.get("touchstart")!({ touches: [{ clientX: 200, clientY: 300 }], target: null });
    listeners.get("touchmove")!({ touches: [{ clientX: 270, clientY: 300 }], cancelable: false,
      preventDefault: () => { throw new Error("must not call preventDefault on a non-cancelable event"); }, stopPropagation: () => {} });
    expect(calls).toEqual([true]);
    stop();
  });

  const timedStroke = (points: [number, number][], liftAt: number) => {
    const drawer = makeDrawer();
    docObj["getElementById"] = () => drawer;
    const calls: boolean[] = [], stop = watchDrawerSwipe(() => false, (open) => calls.push(open));
    const event = ([x, at]: [number, number]) => ({ touches: [{ clientX: x, clientY: 400 }], timeStamp: at, target: null, cancelable: true, preventDefault: () => {}, stopPropagation: () => {} });
    listeners.get("touchstart")!(event(points[0]!));
    for (const point of points.slice(1)) listeners.get("touchmove")!(event(point));
    listeners.get("touchend")!({ touches: [], timeStamp: liftAt });
    expect(drawer.style["transform"]).toBe("");
    stop();
    return calls;
  };

  test("a slow short opening from the right half stays open after a rested lift", () => {
    expect(timedStroke([[320, 0], [340, 200], [360, 400], [380, 600]], 1600)).toEqual([true]);
  });

  test("an interior opening can still be reversed or flicked closed", () => {
    expect(timedStroke([[320, 0], [380, 600], [330, 900]], 1600)).toEqual([true, false]);
    expect(timedStroke([[200, 0], [360, 400], [300, 416]], 420)).toEqual([true, false]);
  });

  test("the edge keeps its existing half-width settling for a slow short stroke", () => {
    expect(timedStroke([[4, 0], [64, 600]], 1600)).toEqual([true, false]);
  });

  test("a selection after the drawer moved leaves the stroke with it", () => {
    expect(stroke([[4, 400], [70, 400], [90, 400], [100, 400]], false, null, () => { selection = { isCollapsed: false }; })).toEqual({ reached: 0, calls: [true] });
  });
});
