import { describe, expect, it } from "bun:test";
import type { SessionSnapshot } from "../../shared/protocol.ts";
import { resolveLink, type AppLink } from "./deepLink.ts";
import { linkLanding, linkTarget, machineGone, machineMissing, notificationLanding, notificationTargetFromSearch, notificationTargets, notificationViewForPane, sameLink, SELECT_PANE_EVENT, type NotificationTarget } from "./notificationTarget.ts";

function messages() {
  let receive!: (event: MessageEvent) => void;
  const subscribe = notificationTargets({ addEventListener: (_type, listener) => { receive = listener; } });
  const collect = () => { const out: NotificationTarget[] = []; const unsub = subscribe((t) => out.push(t)); return { out, unsub }; };
  return { subscribe, collect, send: (data: unknown) => receive({ data } as MessageEvent) };
}

describe("notification pane delivery", () => {
  it("retains only the newest pending target, delivers live ones, and ignores malformed messages", () => {
    const s1 = messages();
    s1.send({ type: "select-pane", pane_id: "older", machine_id: "local" });
    s1.send({ type: "select-pane", pane_id: "latest pane/?", machine_id: "remote&pc" });
    expect(s1.collect().out).toEqual([{ machine_id: "remote&pc", pane_id: "latest pane/?" }]);

    const s2 = messages();
    const { out } = s2.collect();
    s2.send({ type: "select-pane", pane_id: "pi-pane", machine_id: "local", view: "chat" });
    s2.send({ type: "select-pane", pane_id: "w1:p9", machine_id: "local", view: "chat", workspace_id: "w1" });
    s2.send({ type: "select-pane", pane_id: "w1:p9", machine_id: "local", workspace_id: "" });
    s2.send({ type: "select-pane", pane_id: "w1:p9", machine_id: "local", workspace_id: 7 });
    s2.send({ type: "select-pane", pane_id: "pane-a" });
    s2.send({ type: "select-pane", pane_id: "pane-b", machine_id: "second/pc" });
    expect(out).toEqual([
      { machine_id: "local", pane_id: "pi-pane", view: "chat" },
      { machine_id: "local", pane_id: "w1:p9", view: "chat", workspace_id: "w1" },
      { machine_id: "local", pane_id: "w1:p9" },
      { machine_id: "local", pane_id: "w1:p9" },
      { machine_id: "local", pane_id: "pane-a" },
      { machine_id: "second/pc", pane_id: "pane-b" },
    ]);

    const s3 = messages();
    s3.send({ type: "select-pane", pane_id: "pane-a", machine_id: 42 });
    for (const bad of [null, "select-pane", { type: "other", pane_id: "pane-b" }, { type: "select-pane", pane_id: null }]) s3.send(bad);
    expect(s3.collect().out).toEqual([{ machine_id: "local", pane_id: "pane-a" }]);
  });

  it("holds messages after cleanup, never replays consumed targets, and prevents stale unsubscribes", () => {
    const s = messages();
    const first = s.collect();
    s.send({ type: "select-pane", pane_id: "pane-a" });
    first.unsub();
    s.send({ type: "select-pane", pane_id: "pane-b" });
    const resumed = s.collect();
    resumed.unsub();
    const remounted = s.collect();
    expect([first.out, resumed.out, remounted.out]).toEqual([[{ machine_id: "local", pane_id: "pane-a" }], [{ machine_id: "local", pane_id: "pane-b" }], []]);

    const s2 = messages();
    const staleUnsub = s2.subscribe(() => {});
    const active = s2.collect();
    staleUnsub();
    s2.send({ type: "select-pane", pane_id: "pane-b", machine_id: "remote" });
    expect(active.out).toEqual([{ machine_id: "remote", pane_id: "pane-b" }]);
  });

  it("handles Android page events and ignores malformed ones without losing a valid pending selection", () => {
    const worker = new EventTarget(), page = new EventTarget();
    const subscribe = notificationTargets(worker, undefined, page);
    const selected: unknown[] = [];
    subscribe((t) => selected.push(t));
    const data = { type: "select-pane", pane_id: "w1:p9", machine_id: "build box", view: "chat", workspace_id: "w1" };
    worker.dispatchEvent(new MessageEvent("message", { data }));
    expect(page.dispatchEvent(new MessageEvent(SELECT_PANE_EVENT, { data, cancelable: true }))).toBe(false);
    page.dispatchEvent(new MessageEvent("message", { data }));
    expect(selected).toEqual([
      { machine_id: "build box", pane_id: "w1:p9", view: "chat", workspace_id: "w1" },
      { machine_id: "build box", pane_id: "w1:p9", view: "chat", workspace_id: "w1" },
    ]);

    const page2 = new EventTarget();
    const sub2 = notificationTargets(undefined, undefined, page2);
    page2.dispatchEvent(new MessageEvent(SELECT_PANE_EVENT, { data: { type: "select-pane", pane_id: "pane-a" } }));
    for (const bad of [null, "select-pane", { type: "other", pane_id: "pane-b" }, { type: "select-pane", pane_id: 7 }]) page2.dispatchEvent(new MessageEvent(SELECT_PANE_EVENT, { data: bad }));
    page2.dispatchEvent(new Event(SELECT_PANE_EVENT));
    const out: unknown[] = [];
    sub2((t) => out.push(t));
    expect(out).toEqual([{ machine_id: "local", pane_id: "pane-a" }]);
  });

  it.each([
    ["?machine=remote%26pc&pane=pi%2F1&view=chat", { machine_id: "remote&pc", pane_id: "pi/1", view: "chat" }],
    ["?pane=pi-pane&view=chat", { machine_id: "local", pane_id: "pi-pane", view: "chat" }],
    ["?pane=pi-pane", null],
    ["?view=chat", null],
  ] as const)("notificationTargetFromSearch(%j)", (search, expected) => {
    expect(notificationTargetFromSearch(search)).toEqual(expected);
  });

  it("forces the requested view only for that exact PC and pane", () => {
    const target = { machine_id: "remote", pane_id: "pi-pane", view: "chat" as const };
    expect([
      notificationViewForPane(target, "remote", "pi-pane"),
      notificationViewForPane(target, "local", "pi-pane"),
      notificationViewForPane(target, "remote", "another-pane"),
      notificationViewForPane({ machine_id: "remote", pane_id: "pi-pane" }, "remote", "pi-pane"),
    ]).toEqual(["chat", null, null, null]);
  });
});

describe("notification landing", () => {
  const roster = [{ id: "local", snapshot: { panes: [{ pane_id: "w1:p1" }] } }, { id: "pc2", snapshot: null }];

  it("detects missing and gone PCs from roster sequence", () => {
    expect([machineMissing([], "pc-gone"), machineMissing(roster, "pc-gone"), machineMissing(roster, "pc2")]).toEqual([false, true, false]);
    expect([
      machineGone(roster, 4, 4, "pc-new"),
      machineGone(roster, 5, 4, "pc-new"),
      machineGone([...roster, { id: "pc-new", snapshot: null }], 5, 4, "pc-new"),
      machineGone(roster, 1, 0, "pc-gone"),
      machineGone(roster, 9, null, "pc-gone"),
    ]).toEqual([false, true, false, true, false]);
  });

  it("selects listed panes, waits as a link otherwise, and preserves workspace for closed panes", () => {
    const link = (machine: string, pane: string, view: "chat" | null = "chat", stale = false) =>
      ({ kind: "link" as const, link: { machine, workspace: null, pane, view, settings: null }, stale });
    expect([
      notificationLanding(roster, { machine_id: "local", pane_id: "w1:p1", view: "chat" }),
      notificationLanding(roster, { machine_id: "pc-gone", pane_id: "w1:p1", view: "chat" }),
      notificationLanding([], { machine_id: "pc-gone", pane_id: "w1:p1", view: "chat" }),
      notificationLanding(roster, { machine_id: "pc2", pane_id: "w1:p1", view: "chat" }),
      notificationLanding(roster, { machine_id: "local", pane_id: "w1:p9", view: "chat" }),
      notificationLanding(roster, { machine_id: "local", pane_id: "w1:p9" }),
    ]).toEqual([
      { kind: "select" }, link("pc-gone", "w1:p1", "chat", true), link("pc-gone", "w1:p1"),
      link("pc2", "w1:p1"), link("local", "w1:p9"), link("local", "w1:p9", null),
    ]);

    const landing = notificationLanding(roster, { machine_id: "local", pane_id: "w1:p9", view: "chat", workspace_id: "w1" });
    expect(landing.kind).toBe("link");
    const closedLink = landing.kind === "link" ? landing.link : null;
    expect(closedLink?.workspace).toBe("w1");
    const snap = {
      workspaces: [{ workspace_id: "w1", label: "app" }, { workspace_id: "w2", label: "other" }],
      panes: [{ pane_id: "w1:p1", workspace_id: "w1" }, { pane_id: "w2:p1", workspace_id: "w2" }], layouts: [],
    } as unknown as Parameters<typeof resolveLink>[0];
    expect(resolveLink(snap, closedLink!)).toEqual({ pane: "w1:p1", workspace: "w1", note: "pane-closed" });
  });

  it("compares links by machine, pane, view, and workspace slug", () => {
    const link = { machine: "local", workspace: "w1", pane: "w1:p9", view: "chat" as const, settings: null };
    expect([
      sameLink(null, link), sameLink({ ...link }, link), sameLink({ ...link, pane: "w1:p8" }, link),
      sameLink({ ...link, machine: "pc2" }, link), sameLink({ ...link, view: null }, link),
    ]).toEqual([false, true, false, false, false]);
  });
});

describe("desktop link delivery", () => {
  const place = (fields: Partial<AppLink>): AppLink => ({ machine: "local", workspace: null, workspaceSlug: null, pane: null, view: null, settings: null, ...fields });
  const roster = [{
    id: "local", state: "connected",
    snapshot: {
      workspaces: [{ workspace_id: "3", label: "alpha", active_tab_id: "3:1" }, { workspace_id: "4", label: "beta", active_tab_id: "4:1" }],
      panes: [{ pane_id: "t1", workspace_id: "3", focused: true }, { pane_id: "t3", workspace_id: "4", focused: true }],
      layouts: [],
    } as unknown as Pick<SessionSnapshot, "workspaces" | "panes" | "layouts">,
  }];

  it("parses desktop links and buffers the newest until subscribed", () => {
    expect(linkTarget("?ws=3-my-app&pane=t3&view=terminal")).toEqual({
      machine_id: "local", pane_id: "t3", view: "terminal", link: place({ workspace: "3", workspaceSlug: "my-app", pane: "t3", view: "terminal" }),
    });
    expect(linkTarget("?machine=home%20pc&pane=p2")).toEqual({ machine_id: "home pc", pane_id: "p2", link: place({ machine: "home pc", pane: "p2" }) });
    expect([linkTarget("?pane=p2&view=files")?.link, linkTarget("?ws=3"), linkTarget("")]).toEqual([place({ pane: "p2" }), null, null]);

    let open!: (query: string) => void;
    const subscribe = notificationTargets(undefined, { onOpen: (listener) => { open = listener; } });
    open("?pane=older");
    open("?ws=3&pane=t3&view=chat");
    open("?ws=4");
    const selected: NotificationTarget[] = [];
    subscribe((t) => selected.push(t));
    open("?pane=t4&view=terminal");
    expect(selected.map((t) => t.link)).toEqual([place({ workspace: "3", pane: "t3", view: "chat" }), place({ pane: "t4", view: "terminal" })]);
  });

  it("lands only connected roster panes matching the link's workspace and distinguishes slugs", () => {
    for (const q of ["?ws=4-beta&pane=t3&view=terminal", "?ws=4&pane=t3", "?pane=t3", "?ws=3-beta&pane=t3"]) {
      expect(linkLanding(roster, linkTarget(q)!.link!)).toEqual({ kind: "select", pane: "t3" });
    }
    for (const q of ["?ws=3&pane=t3", "?ws=3-alpha&pane=t3"]) {
      expect(linkLanding(roster, linkTarget(q)!.link!)).toEqual({ kind: "wait", stale: false });
    }
    expect(resolveLink(roster[0]!.snapshot, place({ workspace: "3", pane: "t3" }))).toEqual({ pane: "t1", workspace: "3", note: "pane-closed" });

    const link = linkTarget("?ws=4-beta&pane=t3")!.link!;
    expect([linkLanding([], link), linkLanding([{ id: "local", snapshot: null }], link), linkLanding(roster, { ...link, machine: "pc-gone" })])
      .toEqual([{ kind: "wait", stale: false }, { kind: "wait", stale: false }, { kind: "wait", stale: true }]);
    for (const state of ["disconnected", "reconnecting", "connecting", undefined]) {
      expect(linkLanding([{ ...roster[0]!, state }], link)).toEqual({ kind: "wait", stale: false });
    }

    const alpha = linkTarget("?ws=3-alpha&pane=t3")!.link!;
    expect([sameLink(alpha, linkTarget("?ws=3-alpha&pane=t3")!.link!), sameLink(alpha, linkTarget("?ws=3-beta&pane=t3")!.link!), sameLink(alpha, linkTarget("?ws=3&pane=t3")!.link!)])
      .toEqual([true, false, false]);
  });
});
