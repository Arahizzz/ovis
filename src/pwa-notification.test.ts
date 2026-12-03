import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Selection = { type: string; pane_id: string; machine_id: string; view?: "chat" | "terminal"; workspace_id?: string };
type SelectedPane = Omit<Selection, "view">;
type WindowClient = { url: string; focused: boolean; postMessage: (data: Selection) => void; focus: () => Promise<void> };
type AlertData = { pane_id: string | null; machine_id: string; workspace_id: string | null; alert_id?: string; prompt_id?: string };
type Delivered = { title: string; tag: string; data: AlertData; close: () => void };
type ShownNotice = { title: string; options: { body?: string; tag: string; actions?: Array<{ action: string; title: string }>; data: AlertData } };

const APP = "https://herdr.test/";
const SW_SOURCE = readFileSync(join(import.meta.dir, "..", "public", "sw.js"), "utf8");
const sel = (pane_id: string, machine_id = "local", extra: Record<string, string> = {}) => ({ type: "select-pane", pane_id, machine_id, ...extra });

function loadWorker(self: unknown): { isAppWindow: (url: string) => boolean } {
  return new Function("self", `${SW_SOURCE}\nreturn { isAppWindow };`)(self);
}

function notificationCentre(platform: "ios" | "tagged", options: { getNotifications?: (filter?: { tag?: string }) => Promise<Delivered[]>; refuseClose?: (n: Delivered) => boolean } = {}) {
  let delivered: Delivered[] = [];
  const make = (title: string, tag: string, data: AlertData): Delivered => {
    const n: Delivered = {
      title, tag, data,
      close: () => {
        if (options.refuseClose?.(n)) return;
        delivered = delivered.filter((other) => (platform === "tagged" ? other.tag !== tag : other !== n));
      },
    };
    return n;
  };
  return {
    shown: () => delivered.map((n) => ({ title: n.title, ...n.data })),
    add: (title: string, tag: string, data: AlertData) => { delivered.push(make(title, tag, data)); },
    showNotification: async (title: string, shown: { tag: string; data: AlertData }) => {
      if (platform === "tagged") delivered = delivered.filter((other) => other.tag !== shown.tag);
      delivered.push(make(title, shown.tag, shown.data));
    },
    getNotifications: options.getNotifications ?? (async (filter?: { tag?: string }) => delivered.filter((n) => !filter?.tag || n.tag === filter.tag)),
  };
}

function sw(opts: {
  windows?: WindowClient[];
  matchAll?: () => Promise<WindowClient[]>;
  openWindow?: (url: string) => Promise<WindowClient | null>;
  scope?: string;
  centre?: Partial<ReturnType<typeof notificationCentre>>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
} = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const opened: string[] = [];
  const shown: ShownNotice[] = [];
  let closed = 0;
  const windows = opts.windows ?? [];
  loadWorker({
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    clients: { matchAll: opts.matchAll ?? (async () => windows), openWindow: async (url: string) => { opened.push(url); return opts.openWindow ? opts.openWindow(url) : null; } },
    registration: {
      scope: opts.scope,
      showNotification: async (title: string, options: ShownNotice["options"]) => { shown.push({ title, options }); await opts.centre?.showNotification?.(title, options); },
      ...(opts.centre?.getNotifications ? { getNotifications: opts.centre.getNotifications } : {}),
    },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  const push = (payload: unknown) => dispatch("push", { data: { json: () => payload, text: () => JSON.stringify(payload) } });
  const click = (paneId: string | null = "pane-a", machineId = "local", workspaceId?: string) =>
    dispatch("notificationclick", { notification: { data: { pane_id: paneId, machine_id: machineId, ...(workspaceId ? { workspace_id: workspaceId } : {}) }, close: () => { closed++; } } });
  return { dispatch, push, click, shown, opened, closed: () => closed };
}

function client(focus = async () => {}, focused = false, url = APP) {
  const selected: SelectedPane[] = [];
  const views: Array<Selection["view"]> = [];
  return {
    url, focused, focus, selected, views,
    postMessage: ({ view, ...pane }: Selection) => { selected.push(pane); views.push(view); },
  };
}

describe("notification clicks", () => {
  it("counts a tapped pane alert with the server only while its counts are on and their notice was shown", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    let status: Response | Error = new Error("signed out");
    const w = sw({
      fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if ((init.method ?? "GET") !== "GET") return new Response(null, { status: 200 });
        if (status instanceof Error) throw status;
        return status.clone();
      },
    });
    const tap = async (paneId: string | null) => {
      requests.length = 0;
      await w.click(paneId);
      return requests.map((r) => [r.url, r.init.method ?? "GET", r.init.body ?? null, (r.init.headers as Record<string, string> | undefined)?.["x-herdr-update"] ?? null]);
    };
    const asked = ["/api/telemetry", "GET", null, null];
    expect(await tap("w1:p1")).toEqual([asked]);
    for (const counts of [{ enabled: false, blocked_by_env: false, notice_seen: true }, { enabled: true, blocked_by_env: true, notice_seen: true }, { enabled: true, blocked_by_env: false, notice_seen: false }]) {
      status = Response.json(counts);
      expect(await tap("w1:p1")).toEqual([asked]);
    }
    status = Response.json({ enabled: true, blocked_by_env: false, notice_seen: true });
    expect([await tap("w1:p1"), await tap(null)]).toEqual([[asked, ["/api/telemetry", "POST", JSON.stringify({ alert_opened: true }), "1"]], []]);
  });

  it("tells app windows from the reader, raw file and static tabs the app also opens", () => {
    const { isAppWindow } = loadWorker({ addEventListener: () => {} });
    for (const [url, expected] of [
      [APP, true], [`${APP}?machine=pc2&pane=w1%3Ap1&view=chat`, true], [`${APP}?settings=general`, true], [`${APP}index.html`, true],
      [`${APP}?read=docs%2Fguide.md&machine=local`, false], [`${APP}?read=%20`, true],
      [`${APP}api/fs/file?path=notes.md&pane=w1%3Ap1`, false], [`${APP}api/machines/pc2/fs/file?path=index.html&render=1`, false],
      [`${APP}icons/icon-192.png`, false], [`${APP}assets/index-abc.js`, false], [`${APP}social-preview.png`, false],
      [`${APP}THIRD_PARTY_NOTICES.md`, false], [`${APP}manifest.webmanifest`, false], [`${APP}sw.js`, false], [`${APP}favicon.ico`, false], ["not a url", false],
    ] as const) expect(isAppWindow(url)).toBe(expected);
  });

  it("never focuses a markdown reader tab: the app window takes the pane, else it opens", async () => {
    const [reader, app] = [client(undefined, false, `${APP}?read=notes.md&machine=local`), client()];
    const worker = sw({ windows: [reader, app] });
    await worker.click("pane-a");
    expect([reader.selected, app.selected.length, worker.opened]).toEqual([[], 2, []]);

    let focused = 0;
    const [lone, raw] = [client(async () => { focused++; }, true, `${APP}?read=notes.md&machine=local`), client(undefined, false, `${APP}api/fs/file?path=notes.md`)];
    const cold = sw({ windows: [lone, raw] });
    await cold.click("pane-b", "pc2");
    expect([focused, lone.selected, raw.selected, cold.opened]).toEqual([0, [], [], ["/?machine=pc2&pane=pane-b&view=chat"]]);
  });

  it("keeps a PC's pane out of the hosted shell's request: a cold start names it in the fragment, and a reader there is no app window", async () => {
    const shell = "https://app.example";
    const scope = `/s/${"ab".repeat(16)}/`;
    const reader = client(undefined, true, `${shell}${scope}#read=notes.md&machine=local`);
    const cold = sw({ windows: [reader], scope: `${shell}${scope}` });
    await cold.click("w1:p9", "pc2", "w1");
    expect([reader.selected, cold.opened]).toEqual([[], [`${scope}#machine=pc2&ws=w1&pane=w1%3Ap9&view=chat`]]);
    const { isAppWindow } = loadWorker({ addEventListener: () => {}, registration: { scope: `${shell}${scope}` } });
    expect([isAppWindow(`${shell}${scope}#read=notes.md&machine=local`), isAppWindow(`${shell}${scope}#machine=pc2&pane=w1%3Ap9`)]).toEqual([false, true]);
  });

  it("names the workspace an alert's pane was last seen in, to an open window and a cold start", async () => {
    const quiet = sw();
    await quiet.push({ pane_id: "w1:p9", workspace_id: "w1", title: "t", body: "terminal ended", tag: "x" });
    await quiet.push({ pane_id: "w1:p9", title: "t", body: "b", tag: "y" });
    expect(quiet.shown.map((s) => s.options.data)).toEqual([
      { pane_id: "w1:p9", machine_id: "local", workspace_id: "w1", alert_id: expect.any(String) },
      { pane_id: "w1:p9", machine_id: "local", workspace_id: null, alert_id: expect.any(String) },
    ]);
    const app = client();
    await sw({ windows: [app] }).click("w1:p9", "pc2", "w1");
    expect(app.selected).toEqual([sel("w1:p9", "pc2", { workspace_id: "w1" }), sel("w1:p9", "pc2", { workspace_id: "w1" })]);
    const cold = sw();
    await cold.click("w1:p9", "pc2", "w1");
    expect(cold.opened).toEqual(["/?machine=pc2&ws=w1&pane=w1%3Ap9&view=chat"]);
  });

  it("selects the pane before a delayed focus and repeats after the page resumes", async () => {
    const pending = Promise.withResolvers<void>();
    const target = client(() => pending.promise);
    const worker = sw({ windows: [target] });
    const done = worker.click("remote pane/?", "remote&pc");
    await Promise.resolve();
    const selection = sel("remote pane/?", "remote&pc");
    expect([target.selected, worker.opened]).toEqual([[selection], []]);
    pending.resolve();
    await done;
    expect([target.selected, worker.opened, worker.closed()]).toEqual([[selection, selection], [], 1]);
  });

  it("keeps selection on focus rejection and opens the exact remote pane once", async () => {
    const target = client(async () => { throw new Error("NotAllowedError"); });
    const worker = sw({ windows: [target] });
    await worker.click("remote pane/?", "remote&pc");
    expect([target.selected, worker.opened]).toEqual([[sel("remote pane/?", "remote&pc")], ["/?machine=remote%26pc&pane=remote%20pane%2F%3F&view=chat"]]);
  });

  it("chooses the focused window and does not open another after a successful focus", async () => {
    const [background, foreground] = [client(), client(undefined, true)];
    const worker = sw({ windows: [background, foreground] });
    await worker.click();
    expect([background.selected, foreground.selected.length, worker.opened]).toEqual([[], 2, []]);
  });

  it("opens a pane URL when no app window exists, and root when no pane was supplied", async () => {
    const worker = sw();
    await worker.click("pane-b", "remote");
    await worker.click(null);
    expect(worker.opened).toEqual(["/?machine=remote&pane=pane-b&view=chat", "/"]);
  });

  it("opens a pane notification in the Agent chat view in existing and cold windows", async () => {
    const existing = client();
    const openWorker = sw({ windows: [existing] });
    await openWorker.click("pi-pane", "local");
    expect([existing.views, openWorker.opened]).toEqual([["chat", "chat"], []]);
    const cold = sw();
    await cold.click("pi-pane", "local");
    expect(cold.opened).toEqual(["/?machine=local&pane=pi-pane&view=chat"]);
  });

  it("focuses a generic notification without sending an empty pane selection", async () => {
    let focused = 0;
    const target = client(async () => { focused++; });
    const worker = sw({ windows: [target] });
    await worker.click(null);
    expect([focused, target.selected, worker.opened]).toEqual([1, [], []]);
  });

  it.each([
    ["a late focus cannot switch away from a more recently tapped notification", false, ["pane-a", "pane-b", "pane-b", "pane-b"]],
    ["a superseded focus rejection cannot open a stale duplicate window", true, ["pane-a", "pane-b", "pane-b"]],
  ] as const)("%s", async (_name, rejectFirst, expected) => {
    const pending = Promise.withResolvers<void>();
    let focuses = 0;
    const target = client(() => (++focuses === 1 ? pending.promise : Promise.resolve()));
    const worker = sw({ windows: [target] });
    const first = worker.click("pane-a");
    await Promise.resolve();
    await worker.click("pane-b");
    if (rejectFirst) pending.reject(new Error("NotAllowedError")); else pending.resolve();
    await first;
    expect([target.selected.map((s) => s.pane_id), worker.opened]).toEqual([[...expected], []]);
  });

  it("a slow client lookup cannot deliver an older tap after the newer one", async () => {
    const pending = Promise.withResolvers<void>();
    let lookups = 0;
    const target = client();
    const worker = sw({ matchAll: async () => { if (++lookups === 1) await pending.promise; return [target]; } });
    const first = worker.click("pane-a");
    await worker.click("pane-b");
    pending.resolve();
    await first;
    expect([target.selected.map((s) => s.pane_id), worker.opened]).toEqual([["pane-b", "pane-b"], []]);
  });

  it("an older client foregrounded last shows the newest notification's exact PC and pane", async () => {
    const pending = Promise.withResolvers<void>();
    let foreground = "";
    let focuses = 0;
    const older = client(async () => { focuses++; await pending.promise; foreground = "older"; });
    const newer = client(async () => { focuses++; foreground = "newer"; }, true);
    let lookups = 0;
    const worker = sw({ matchAll: async () => (++lookups === 1 ? [older] : [newer, older]) });
    const first = worker.click("pane-a", "local");
    await Promise.resolve();
    const selection = sel("latest pane/?", "remote&pc");
    await worker.click(selection.pane_id, selection.machine_id);
    expect(foreground).toBe("newer");
    pending.resolve();
    await first;
    expect([foreground, older.selected.at(-1), newer.selected.at(-1), focuses, worker.opened]).toEqual(["older", selection, selection, 2, []]);
  });

  it("repairs an old focused client while the newest notification's lookup is still pending", async () => {
    const [focus, lookup] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let foreground = "";
    const older = client(async () => { await focus.promise; foreground = "older"; });
    const newer = client(async () => { foreground = "newer"; }, true);
    let lookups = 0;
    const worker = sw({ matchAll: async () => { if (++lookups === 1) return [older]; await lookup.promise; return [newer, older]; } });
    const first = worker.click("pane-a");
    await Promise.resolve();
    const selection = sel("pane-b", "second/pc");
    const second = worker.click(selection.pane_id, selection.machine_id);
    focus.resolve();
    await first;
    expect([foreground, older.selected.at(-1), newer.selected]).toEqual(["older", selection, []]);
    lookup.resolve();
    await second;
    expect([foreground, newer.selected.at(-1), worker.opened]).toEqual(["newer", selection, []]);
  });

  it("a rejected old client does not reopen its pane after another client was focused", async () => {
    const pending = Promise.withResolvers<void>();
    let foreground = "";
    const older = client(() => pending.promise);
    const newer = client(async () => { foreground = "newer"; }, true);
    let lookups = 0;
    const worker = sw({ matchAll: async () => (++lookups === 1 ? [older] : [newer, older]) });
    const first = worker.click("pane-a");
    await Promise.resolve();
    await worker.click("pane-b", "remote");
    pending.reject(new Error("NotAllowedError"));
    await first;
    expect([foreground, newer.selected.at(-1), older.selected, worker.opened]).toEqual(["newer", sel("pane-b", "remote"), [sel("pane-a", "local")], []]);
  });

  it.each([false, true])("a delayed window (fallback=%s) shows the latest tap when it opens last", async (fallback) => {
    const [opening, ready] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let foreground = "";
    let focuses = 0;
    const refused = client(async () => { focuses++; throw new Error("NotAllowedError"); });
    const newer = client(async () => { focuses++; foreground = "newer"; }, true);
    const opened = client();
    let lookups = 0;
    const worker = sw({
      matchAll: async () => (++lookups > 1 ? [newer] : fallback ? [refused] : []),
      openWindow: async () => { opening.resolve(); await ready.promise; foreground = "opened"; return opened; },
    });
    const first = worker.click("older pane/?", "first&pc");
    await opening.promise;
    const selection = sel("latest pane/?", "remote&pc");
    await worker.click(selection.pane_id, selection.machine_id);
    expect(foreground).toBe("newer");
    ready.resolve();
    await first;
    expect([foreground, opened.selected.at(-1), newer.selected.at(-1), worker.opened, focuses])
      .toEqual(["opened", selection, selection, ["/?machine=first%26pc&pane=older%20pane%2F%3F&view=chat"], fallback ? 2 : 1]);
  });

  it("repairs an opened window while the newest notification's client lookup is still pending", async () => {
    const [opening, ready, lookup] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const [opened, newer] = [client(), client()];
    let lookups = 0;
    const worker = sw({
      matchAll: async () => { if (++lookups === 1) return []; await lookup.promise; return [newer]; },
      openWindow: async () => { opening.resolve(); await ready.promise; return opened; },
    });
    const first = worker.click("pane-a");
    await opening.promise;
    const selection = sel("pane-b", "second/pc");
    const second = worker.click(selection.pane_id, selection.machine_id);
    ready.resolve();
    await first;
    expect([opened.selected.at(-1), newer.selected]).toEqual([selection, []]);
    lookup.resolve();
    await second;
    expect([newer.selected.at(-1), worker.opened]).toEqual([selection, ["/?machine=local&pane=pane-a&view=chat"]]);
  });
});

describe("one alert per pane", () => {
  const alert = (pane: string, machine = "local", workspace = "w1") => ({
    pane_id: pane, workspace_id: workspace, ...(machine === "local" ? {} : { machine_id: machine }),
    title: `${machine} ${pane}`, body: "needs input", tag: machine === "local" ? `herdr-pane-${pane}` : `herdr-remote-${machine}-${pane}`,
  });

  it("closes the pane's earlier alert on iOS, where the tag replaces nothing", async () => {
    const centre = notificationCentre("ios");
    const worker = sw({ centre });
    await worker.push(alert("w1:p1"));
    await worker.push(alert("w1:p1"));
    expect([centre.shown().map((s) => s.pane_id), centre.shown()[0]!.alert_id]).toEqual([["w1:p1"], worker.shown[1]!.options.data.alert_id]);
  });

  it("keeps the new alert where the tag already replaced the old one", async () => {
    const centre = notificationCentre("tagged");
    const worker = sw({ centre });
    await worker.push(alert("w1:p1"));
    await worker.push({ ...alert("w1:p1"), title: "newer" });
    expect(centre.shown().map((s) => s.title)).toEqual(["newer"]);
  });

  it("never lets an earlier alert's slower clean-up close a newer alert", async () => {
    for (const platform of ["ios", "tagged"] as const) {
      const centre = notificationCentre(platform);
      centre.add("old", "herdr-pane-w1:p1", { pane_id: "w1:p1", machine_id: "local", workspace_id: "w1", alert_id: "old" });
      const [held, holding] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let earlierShown = false;
      let holds = 0;
      const worker = sw({
        centre: {
          ...centre,
          showNotification: async (title, options) => { await centre.showNotification(title, options); if (title === "earlier") earlierShown = true; },
          getNotifications: async (filter) => { if (earlierShown && holds++ === 0) { holding.resolve(); await held.promise; } return centre.getNotifications(filter); },
        },
      });
      const earlier = worker.push({ ...alert("w1:p1"), title: "earlier" });
      await holding.promise;
      await worker.push({ ...alert("w1:p1"), title: "newer" });
      held.resolve();
      await earlier;
      expect(centre.shown().map((s) => s.title)).toEqual(["newer"]);
    }
  });

  it("leaves other panes' and other PCs' alerts alone", async () => {
    const centre = notificationCentre("ios");
    const worker = sw({ centre });
    for (const payload of [alert("w1:p1"), alert("w1:p2"), alert("w1:p1", "mac"), alert("w1:p1")]) await worker.push(payload);
    expect(centre.shown().map((s) => `${s.machine_id} ${s.pane_id}`)).toEqual(["local w1:p2", "mac w1:p1", "local w1:p1"]);
  });

  it("shows the new alert when the clean-up fails", async () => {
    const listing = sw({ centre: { ...notificationCentre("ios"), getNotifications: async () => { throw new Error("not supported"); } } });
    await listing.push(alert("w1:p1"));
    expect(listing.shown).toHaveLength(1);

    const centre = notificationCentre("ios", { refuseClose: (n) => n.data.workspace_id === "recent" });
    centre.add("recent", "herdr-pane-w1:p1", { pane_id: "w1:p1", machine_id: "local", workspace_id: "recent" });
    centre.add("older", "herdr-pane-w1:p1", { pane_id: "w1:p1", machine_id: "local", workspace_id: "w1" });
    await sw({ centre }).push({ ...alert("w1:p1"), title: "new" });
    expect(centre.shown().map((s) => s.title)).toEqual(["recent", "new"]);

    const bare = sw();
    await bare.push(alert("w1:p1"));
    expect(bare.shown).toHaveLength(1);
  });
});

describe("answer buttons (#2916)", () => {
  const alert = {
    pane_id: "w1:p1", workspace_id: "w1", title: "omp", body: "needs your permission", tag: "herdr-pane-w1:p1", kind: "permission",
    prompt_id: "prompt-1", actions: [{ option_index: 0, label: "Allow once" }, { option_index: 1, label: "Deny" }],
  };

  function worker(answer: () => Promise<Response> = async () => Response.json({ ok: true }), opts: { scope?: string; centre?: Partial<ReturnType<typeof notificationCentre>> } = {}) {
    const posted: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
    const w = sw({
      ...opts,
      fetch: async (url, init = {}) => {
        if ((init.method ?? "GET") === "GET") return new Response(null, { status: 401 });
        posted.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
        return answer();
      },
    });
    const click = (action = "", close: () => void = () => {}) =>
      w.dispatch("notificationclick", { action, notification: { data: w.shown.at(-1)!.options.data, close } });
    return { ...w, click, posted };
  }

  it("shows the prompt's options as the alert's buttons", async () => {
    const local = worker();
    await local.push(alert);
    expect(local.shown[0]!.options.actions).toEqual([{ action: "answer-0", title: "Allow once" }, { action: "answer-1", title: "Deny" }]);
    const hosted = worker(undefined, { scope: `https://app.ovis.test/s/${"a".repeat(32)}/` });
    await hosted.push(alert);
    expect(hosted.shown[0]!.options.actions).toBeUndefined();
    const plain = worker();
    await plain.push({ ...alert, prompt_id: undefined, actions: undefined });
    expect(plain.shown[0]!.options.actions).toBeUndefined();
  });

  it("answers through the prompt answer route with the prompt's identity, without opening the app", async () => {
    const w = worker();
    await w.push(alert);
    await w.click("answer-1");
    expect([w.posted.map(({ url, body, headers }) => [url, body, headers["x-herdr-machine"]]), w.opened, w.shown.length])
      .toEqual([[["/api/pane/prompt/answer", { pane_id: "w1:p1", prompt_id: "prompt-1", option_index: 1 }, "1"]], [], 1]);
  });

  it("says so in a new alert when the prompt changed, or the answer did not get through", async () => {
    for (const answer of [
      async () => Response.json({ error: { code: "prompt_changed" } }, { status: 409 }),
      async () => new Response(null, { status: 403 }),
      async () => { throw new TypeError("Failed to fetch"); },
    ]) {
      const w = worker(answer);
      await w.push(alert);
      await w.click("answer-0");
      expect([w.opened, w.shown.length]).toEqual([[], 2]);
      const followUp = w.shown[1]!;
      expect([followUp.options.actions, followUp.options.tag, followUp.options.data.prompt_id]).toEqual([undefined, alert.tag, undefined]);
      expect(followUp.options.data).toMatchObject({ pane_id: "w1:p1", machine_id: "local", workspace_id: "w1" });
    }
  });

  it("leaves the pane's newer alert alone when an earlier answer comes back refused", async () => {
    const [answered, posted] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const centre = notificationCentre("tagged");
    const w = worker(async () => { posted.resolve(); await answered.promise; return Response.json({ error: { code: "prompt_changed" } }, { status: 409 }); }, { centre });
    await w.push(alert);
    const tapped = w.click("answer-0", () => void centre.getNotifications().then((all) => all[0]?.close()));
    await posted.promise;
    await w.push({ ...alert, title: "newer", prompt_id: "prompt-2" });
    answered.resolve();
    await tapped;
    expect(centre.shown().map((s) => s.title)).toEqual(["newer"]);
  });

  it("leaves a newer alert alone when its push comes in while the worker looks for one", async () => {
    const [listing, listed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const centre = notificationCentre("tagged");
    let holdListing = false;
    const w = worker(async () => Response.json({ error: { code: "prompt_changed" } }, { status: 409 }), {
      centre: {
        ...centre,
        getNotifications: async (filter) => {
          const now = await centre.getNotifications(filter);
          if (holdListing) { holdListing = false; listing.resolve(); await listed.promise; }
          return now;
        },
      },
    });
    await w.push(alert);
    holdListing = true;
    const tapped = w.click("answer-0", () => void centre.getNotifications().then((all) => all[0]?.close()));
    await listing.promise;
    await w.push({ ...alert, title: "newer", prompt_id: "prompt-2" });
    listed.resolve();
    await tapped;
    expect(centre.shown().map((s) => s.title)).toEqual(["newer"]);
  });

  it("opens the pane on a tap of the alert itself, as before", async () => {
    const w = worker();
    await w.push(alert);
    await w.click();
    expect([w.posted, w.opened]).toEqual([[], ["/?machine=local&ws=w1&pane=w1%3Ap1&view=chat"]]);
  });
});
