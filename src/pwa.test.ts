import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stampServiceWorker } from "../scripts/service-worker-build.ts";

const publicDir = join(import.meta.dir, "..", "public");
const SW_SOURCE = readFileSync(join(publicDir, "sw.js"), "utf8");
const CURRENT = /const CACHE_NAME = "([^"]+)"/.exec(SW_SOURCE)![1]!;
const FILES = /const FILES = "([^"]+)"/.exec(SW_SOURCE)![1]!;

type WorkerRequest = { method: string; url: string; mode: string };
type Kept = { body: string; type: string | null };
const kept = (entry: Kept): Response => new Response(entry.body, entry.type ? { headers: { "content-type": entry.type } } : undefined);

function serviceWorker(stored: Record<string, Record<string, string | Kept>> = {}, source = SW_SOURCE) {
  const origin = "https://app.test";
  const keyOf = (req: string | WorkerRequest) => (typeof req === "string" ? req : req.url.slice(origin.length));
  const store = new Map(Object.entries(stored).map(([name, entries]) =>
    [name, new Map(Object.entries(entries).map(([k, v]) => [k, typeof v === "string" ? { body: v, type: null } : v]))]));
  const disk = { ready: Promise.resolve() as Promise<void> };
  const cacheOf = (entries: Map<string, Kept>) => ({
    keys: async () => [...entries.keys()].map((k) => ({ url: `${origin}${k}` })),
    match: async (req: string | WorkerRequest) => (entries.has(keyOf(req)) ? kept(entries.get(keyOf(req))!) : undefined),
    put: async (req: string | WorkerRequest, res: Response) => {
      await disk.ready;
      entries.set(keyOf(req), { body: await res.text(), type: res.headers.get("content-type") });
    },
  });
  const caches = {
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    open: async (name: string) => { if (!store.has(name)) store.set(name, new Map()); return cacheOf(store.get(name)!); },
    match: async (req: string | WorkerRequest) => {
      for (const entries of store.values()) if (entries.has(keyOf(req))) return kept(entries.get(keyOf(req))!);
      return undefined;
    },
  };
  const network = { online: true, shell: "shell", status: 200, fetched: [] as string[], gone: new Set<string>(), goneAs: "404" as "404" | "shell" };
  const fetch = async (req: WorkerRequest) => {
    if (!network.online) throw new TypeError("Failed to fetch");
    network.fetched.push(keyOf(req));
    const page = () => new Response(network.shell, { status: network.status, headers: { "content-type": "text/html; charset=utf-8" } });
    const res = req.mode === "navigate" ? page()
      : !network.gone.has(keyOf(req)) ? new Response(`network ${keyOf(req)}`)
      : network.goneAs === "shell" ? page() : new Response(null, { status: 404 });
    Object.defineProperty(res, "type", { value: "basic" });
    return res;
  };
  const listeners = new Map<string, (event: unknown) => void>();
  const self = { location: { origin }, clients: { claim: async () => undefined }, skipWaiting: () => undefined, addEventListener: (t: string, l: (e: unknown) => void) => listeners.set(t, l) };
  new Function("self", "caches", "fetch", source)(self, caches, fetch);
  const fire = (type: string, event: Record<string, unknown> = {}) => {
    let answer: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, respondWith: (r: Promise<Response>) => { answer = r; }, waitUntil: (w: Promise<unknown>) => { waits.push(w); } });
    const waitKept = async () => { for (let seen = -1; seen !== waits.length;) { seen = waits.length; await Promise.all(waits); } };
    return { answer, kept: waitKept };
  };
  const dispatch = async (type: string, event: Record<string, unknown> = {}) => {
    const { answer, kept: waitKept } = fire(type, event);
    const res = await answer;
    await waitKept();
    return res;
  };
  const text = async (request: WorkerRequest): Promise<string | null> => {
    const res = await dispatch("fetch", { request }).catch(() => undefined);
    const body = res === undefined || res.type === "error" ? null : await res.text();
    await new Promise((done) => setTimeout(done, 0));
    return body;
  };
  const worker = {
    network, disk,
    pauseDisk: () => { const { promise, resolve } = Promise.withResolvers<void>(); disk.ready = promise; return resolve; },
    answers: (path: string) => fire("fetch", { request: { method: "GET", url: `${origin}${path}`, mode: "no-cors" } }).answer !== undefined,
    fire: (path = "/") => fire("fetch", { request: { method: "GET", url: `${origin}${path}`, mode: "navigate" } }),
    names: () => [...store.keys()],
    entries: (name: string) => [...(store.get(name)?.keys() ?? [])],
    snapshot: () => Object.fromEntries([...store.keys()].map((n) => [n, Object.fromEntries([...(store.get(n)?.keys() ?? [])].map((k) => [k, `kept ${k}`]))])),
    update: async () => { await dispatch("install"); await dispatch("activate"); },
    navigate: (path = "/") => text({ method: "GET", url: `${origin}${path}`, mode: "navigate" }),
    get: (path: string) => text({ method: "GET", url: `${origin}${path}`, mode: "no-cors" }),
    ask: (path: string) => fire("fetch", { request: { method: "GET", url: `${origin}${path}`, mode: "no-cors" } }),
  };
  return worker;
}

async function updatedWorker(stored: Record<string, Record<string, string | Kept>> = {}, source = SW_SOURCE) {
  const w = serviceWorker(stored, source);
  await w.update();
  return w;
}

describe("installed app", () => {
  it("leaves screen orientation to rotation lock and rereads manifest while caching static assets", () => {
    const manifest = JSON.parse(readFileSync(join(publicDir, "manifest.webmanifest"), "utf8")) as Record<string, unknown>;
    expect(manifest["orientation"]).toBeUndefined();
    const w = serviceWorker();
    expect([w.answers("/manifest.webmanifest"), w.answers("/icons/icon-192.png?v=mono1"), w.answers("/assets/index-abc123.js")])
      .toEqual([false, true, true]);
  });
});

describe("a service worker under a new cache name", () => {
  const before = "herdr-web-ui-v3-ram";
  const font = "/assets/PretendardVariable.subset.91-old.woff2";
  const old = () => ({ [before]: { "/": "old shell", "/assets/index-old.js": "old bundle", [font]: "old chunk" } });

  it("starts offline from the shell and the files the worker before it kept", async () => {
    expect(CURRENT).not.toBe(before);
    const w = await updatedWorker(old());
    w.network.online = false;
    expect([await w.navigate(), await w.get("/assets/index-old.js"), await w.get(font), w.network.fetched])
      .toEqual(["old shell", "old bundle", "old chunk", []]);
    expect(w.names()).toContain(before);
  });

  it("drops that cache once its own holds a shell, and carries over only its typefaces", async () => {
    const w = await updatedWorker(old());
    w.network.shell = "new shell";
    expect(await w.navigate("/?pane=p_1")).toBe("new shell");
    expect([w.names(), w.entries(CURRENT), w.entries(FILES)]).toEqual([[CURRENT, FILES], ["/"], [font]]);
    expect(await w.get("/assets/index-new.js")).toBe("network /assets/index-new.js");
    expect(w.entries(CURRENT)).toEqual(["/", "/assets/index-new.js"]);
    w.network.online = false;
    expect([await w.navigate(), await w.get("/assets/index-new.js"), await w.get("/assets/index-old.js"), await w.get(font)])
      .toEqual(["new shell", "network /assets/index-new.js", null, "old chunk"]);
  });

  it("gives the page its shell without waiting for disk, and keeps an old-cache file answered in flight", async () => {
    const w1 = await updatedWorker(old());
    w1.network.shell = "new shell";
    const done1 = w1.pauseDisk();
    const r1 = w1.fire();
    expect(await (await r1.answer)!.text()).toBe("new shell");
    expect(w1.entries(CURRENT)).toEqual([]); expect(w1.names()).toContain(before);
    done1(); await r1.kept();
    expect([w1.entries(CURRENT), w1.names()]).toEqual([["/"], [CURRENT, FILES]]);

    const w2 = await updatedWorker(old());
    w2.network.shell = "new shell";
    const done2 = w2.pauseDisk();
    const r2 = w2.fire();
    expect(await (await r2.answer)!.text()).toBe("new shell");
    const asked = w2.ask("/assets/index-old.js");
    expect(await (await asked.answer)!.text()).toBe("old bundle");
    done2(); await r2.kept(); await asked.kept();
    expect([w2.names(), w2.entries(CURRENT)]).toEqual([[CURRENT, FILES], ["/", "/assets/index-old.js"]]);
    w2.network.online = false;
    expect(await w2.get("/assets/index-old.js")).toBe("old bundle");
  });

  it("keeps the old cache through a refused navigation and returns null when never loaded online", async () => {
    const w = await updatedWorker(old());
    w.network.shell = "sign in"; w.network.status = 401;
    expect(await w.navigate()).toBe("sign in");
    expect(w.names()).toContain(before); expect(w.entries(before)).toContain("/");
    w.network.online = false;
    expect(await w.navigate()).toBe("old shell");

    const empty = await updatedWorker({});
    empty.network.online = false;
    expect(await empty.navigate()).toBeNull();
  });
});

describe("a file the server no longer has", () => {
  it.each(["404", "shell"] as const)("is not kept when the server answers it with %s", async (goneAs) => {
    const w = await updatedWorker({});
    expect(await w.navigate()).toBe("shell");
    w.network.gone.add("/assets/katex-old.js"); w.network.goneAs = goneAs;
    await w.get("/assets/katex-old.js");
    expect(w.entries(CURRENT)).toEqual(["/"]);
    w.network.gone.clear();
    expect(await w.get("/assets/katex-old.js")).toBe("network /assets/katex-old.js");
    expect(w.entries(CURRENT)).toEqual(["/", "/assets/katex-old.js"]);
  });

  it("is not served from a shell an older worker kept under its URL", async () => {
    const w = await updatedWorker({ [CURRENT]: { "/": "shell", "/assets/katex-old.js": { body: "shell", type: "text/html; charset=utf-8" } } }, stampServiceWorker(SW_SOURCE, "0123456789ab"));
    expect(await w.get("/assets/katex-old.js")).toBe("network /assets/katex-old.js");
  });
});

describe("a service worker of a new build", () => {
  const buildA = `${CURRENT}-aaaaaaaaaaaa`, buildB = `${CURRENT}-bbbbbbbbbbbb`, buildC = `${CURRENT}-cccccccccccc`;
  const shellB = '<script type="module" crossorigin src="/assets/index-b.js"></script><link rel="stylesheet" crossorigin href="/assets/index-b.css">';
  const before = () => ({ [buildA]: { "/": "shell a", "/assets/index-b.js": "b script", "/assets/index-b.css": "b style", "/assets/index-a.js": "a script" } });

  it("drops old build files once its cache holds a shell, and retires the unstamped cache", async () => {
    const first = await updatedWorker({}, stampServiceWorker(SW_SOURCE, "aaaaaaaaaaaa"));
    expect(await first.navigate()).toBe("shell");
    await first.get("/assets/index-a.js"); await first.get("/assets/katex-a.js");
    expect(first.names()).toEqual([buildA, FILES]);

    const next = await updatedWorker(first.snapshot(), stampServiceWorker(SW_SOURCE, "bbbbbbbbbbbb"));
    next.network.online = false;
    expect(await next.navigate()).toBe("kept /");
    next.network.online = true; next.network.shell = "new shell";
    expect(await next.navigate()).toBe("new shell");
    expect(next.names().sort()).toEqual([buildB, FILES].sort());
    expect(next.entries(buildB)).toEqual(["/"]);

    const unstamped = await updatedWorker({ [CURRENT]: { "/": "old shell", "/assets/index-1.js": "1", "/assets/index-2.js": "2", "/assets/index-3.js": "3" } }, stampServiceWorker(SW_SOURCE, "cccccccccccc"));
    unstamped.network.shell = "new shell";
    expect(await unstamped.navigate()).toBe("new shell");
    expect([unstamped.names(), unstamped.entries(buildC)]).toEqual([[buildC, FILES], ["/"]]);
  });

  it("carries over shell entry files, and keeps the old cache when one cannot be obtained", async () => {
    const w1 = await updatedWorker(before(), stampServiceWorker(SW_SOURCE, "bbbbbbbbbbbb"));
    w1.network.shell = shellB;
    const r1 = w1.fire();
    expect(await (await r1.answer)!.text()).toBe(shellB);
    w1.network.online = false; await r1.kept();
    expect([w1.names().sort(), w1.entries(buildB).sort()]).toEqual([[buildB, FILES].sort(), ["/", "/assets/index-b.css", "/assets/index-b.js"]]);
    expect([await w1.navigate(), await w1.get("/assets/index-b.js"), await w1.get("/assets/index-b.css"), await w1.get("/assets/index-a.js")])
      .toEqual([shellB, "b script", "b style", null]);

    const stored = before();
    delete (stored[buildA] as Record<string, string>)["/assets/index-b.css"];
    const w2 = await updatedWorker(stored, stampServiceWorker(SW_SOURCE, "bbbbbbbbbbbb"));
    w2.network.shell = shellB;
    const r2 = w2.fire();
    expect(await (await r2.answer)!.text()).toBe(shellB);
    w2.network.online = false; await r2.kept();
    expect(w2.names()).toContain(buildA);
    expect([await w2.navigate(), await w2.get("/assets/index-a.js"), await w2.get("/assets/index-b.css")]).toEqual(["shell a", "a script", null]);
    w2.network.online = true;
    expect(await w2.navigate()).toBe(shellB);
    expect([w2.names().sort(), w2.entries(buildB).sort()]).toEqual([[buildB, FILES].sort(), ["/", "/assets/index-a.js", "/assets/index-b.css", "/assets/index-b.js"]]);
  });

  it("keeps typefaces and icons across updates and moves unstamped typefaces into the permanent cache", async () => {
    const font = "/assets/PretendardVariable.subset.40-abc.woff2";
    const first = await updatedWorker({}, stampServiceWorker(SW_SOURCE, "aaaaaaaaaaaa"));
    expect(await first.navigate()).toBe("shell");
    await first.get(font); await first.get("/icons/icon-192.png?v=mono1"); await first.get("/assets/index-a.js");
    const next = await updatedWorker(first.snapshot(), stampServiceWorker(SW_SOURCE, "bbbbbbbbbbbb"));
    next.network.shell = "new shell";
    expect(await next.navigate()).toBe("new shell");
    next.network.online = false;
    expect([await next.get(font), await next.get("/icons/icon-192.png?v=mono1"), await next.get("/assets/index-a.js")])
      .toEqual([`kept ${font}`, "kept /icons/icon-192.png?v=mono1", null]);

    const unstamped = await updatedWorker({ [CURRENT]: { "/": "old shell", "/assets/index-1.js": "1", [font]: "chunk" } }, stampServiceWorker(SW_SOURCE, "cccccccccccc"));
    unstamped.network.shell = "new shell";
    expect(await unstamped.navigate()).toBe("new shell");
    expect(unstamped.entries(FILES)).toEqual([font]);
    unstamped.network.online = false;
    expect(await unstamped.get(font)).toBe("chunk");
  });

  it("moves only its own build's files, and keeps retired shell entry files for pages started from it", async () => {
    const w1 = await updatedWorker({ [buildA]: { "/": "shell a", "/assets/katex-b.js": "b katex", "/assets/index-a.js": "a script" } },
      stampServiceWorker(SW_SOURCE, "bbbbbbbbbbbb", ["/assets/index-b.js", "/assets/katex-b.js"]));
    w1.network.shell = "new shell";
    const written = w1.pauseDisk();
    const r = w1.fire();
    expect(await (await r.answer)!.text()).toBe("new shell");
    const asked = w1.ask("/assets/index-a.js");
    expect(await (await asked.answer)!.text()).toBe("a script");
    written(); await r.kept(); await asked.kept();
    expect([w1.names().sort(), w1.entries(buildB).sort()]).toEqual([[buildB, FILES].sort(), ["/", "/assets/katex-b.js"]]);
    w1.network.online = false;
    expect([await w1.get("/assets/katex-b.js"), await w1.get("/assets/index-a.js")]).toEqual(["b katex", null]);

    const shellA = '<script type="module" crossorigin src="/assets/index-a.js"></script><link rel="stylesheet" crossorigin href="/assets/index-a.css">';
    const w2 = await updatedWorker({ [buildA]: { "/": shellA, "/assets/index-a.js": "a script", "/assets/index-a.css": "a style", "/assets/katex-a.js": "a katex" } },
      stampServiceWorker(SW_SOURCE, "bbbbbbbbbbbb", ["/assets/index-b.js"]));
    w2.network.online = false;
    expect(await w2.navigate()).toBe(shellA);
    w2.network.online = true; w2.network.shell = "new shell";
    w2.network.gone = new Set(["/assets/index-a.js", "/assets/index-a.css", "/assets/katex-a.js"]);
    expect(await w2.navigate()).toBe("new shell");
    expect(w2.names().sort()).toEqual([buildB, FILES].sort());
    expect([await w2.get("/assets/index-a.js"), await w2.get("/assets/index-a.css"), await w2.get("/assets/katex-a.js")])
      .toEqual(["a script", "a style", ""]);
  });
});

describe("a PC's worker in the hosted shell", () => {
  const ID = "0123456789abcdef0123456789abcdef", OTHER = "fedcba9876543210fedcba9876543210";
  type Window = { url: string; focused: boolean; visibilityState: string; told: unknown[]; postMessage(data: unknown): void; focus(): Promise<void> };
  const windowAt = (path: string, visibilityState = "hidden"): Window =>
    ({ url: `https://app.test${path}`, focused: false, visibilityState, told: [], postMessage(data) { this.told.push(data); }, focus: async () => undefined });

  function scoped(windows: Window[]) {
    const listeners = new Map<string, (event: unknown) => void>(), opened: string[] = [], shown: { silent: boolean }[] = [];
    const self = {
      registration: { scope: `https://app.test/s/${ID}/`, showNotification: async (_t: string, opts: { silent: boolean }) => { shown.push(opts); } },
      clients: { matchAll: async () => windows, openWindow: async (url: string) => { opened.push(url); return null; } },
      addEventListener: (t: string, l: (e: unknown) => void) => listeners.set(t, l),
    };
    new Function("self", SW_SOURCE)(self);
    const fire = async (type: string, event: Record<string, unknown>) => {
      let done: Promise<unknown> = Promise.resolve();
      listeners.get(type)!({ ...event, waitUntil: (w: Promise<unknown>) => { done = w; } });
      await done;
    };
    return {
      click: (paneId: string | null) => fire("notificationclick", { notification: { data: { pane_id: paneId, machine_id: "local" }, close: () => undefined } }),
      push: () => fire("push", { data: { json: () => ({ title: "t" }) } }),
      opened, shown,
    };
  }

  it("opens taps in its own scope, isolates other PCs' windows, and rings when only another PC is visible", async () => {
    const empty = scoped([]);
    await empty.click("w1:p1"); await empty.click(null);
    expect(empty.opened).toEqual([`/s/${ID}/#machine=local&pane=w1%3Ap1&view=chat`, `/s/${ID}/`]);

    const other = windowAt(`/s/${OTHER}/`), front = windowAt("/");
    const isolated = scoped([other, front]);
    await isolated.click("w1:p1");
    expect([other.told, front.told, isolated.opened]).toEqual([[], [], [`/s/${ID}/#machine=local&pane=w1%3Ap1&view=chat`]]);

    const own = windowAt(`/s/${ID}/`), open = scoped([other, own]);
    await open.click("w1:p1");
    expect([own.told.length, open.opened]).toEqual([2, []]);

    const watchingOther = scoped([windowAt(`/s/${OTHER}/`, "visible")]); await watchingOther.push();
    const watchingOwn = scoped([windowAt(`/s/${ID}/`, "visible")]); await watchingOwn.push();
    expect([watchingOther.shown[0]!.silent, watchingOwn.shown[0]!.silent]).toEqual([false, true]);
  });
});
