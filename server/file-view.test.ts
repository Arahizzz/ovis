import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, win32 } from "node:path";

import * as fileView from "./file-view.ts";
import { crossSiteFileRead, fileInfo, fileResponse, forgetPageMedia, locateFile, locateFileInFolder, PAGE_MEDIA_LIFETIME_MS, PAGE_MEDIA_PER_RENDER, pageFileHooks, pageMediaResponse, pageMediaSource, resolveFilePath, STREAM_CHUNK_BYTES, watchPageMedia } from "./file-view.ts";
import { setFilePoolOptions } from "./file-pool.ts";
import { runFileTask } from "./file-tasks.ts";
import { clearFileCache, filesNamed } from "./files.ts";
import { tempTracker, withEnv, writeFiles } from "./server-test-helpers.ts";

// pageFileHooks reach the thread they are set on alone: the tasks here run on it, not on file threads
beforeAll(() => setFilePoolOptions({ inline: runFileTask }));
afterAll(() => setFilePoolOptions());

const BIG = 9 * 1024 * 1024;
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
const NO_DRAW = { picture: false, tokens: [] as string[], outsideBytes: false };
const NO_SCRATCH = async () => null;
const live = new Set<number>();
const closedTwice: number[] = [];
let closeWaiters: { fd: number; done: () => void }[] = [];

const closing = (fd: number): Promise<void> => new Promise((done) => (live.has(fd) ? closeWaiters.push({ fd, done }) : done()));
const clearHooks = (...keys: (keyof typeof pageFileHooks)[]) => { for (const k of keys.length ? keys : (Object.keys(pageFileHooks) as (keyof typeof pageFileHooks)[])) delete pageFileHooks[k]; };
const trackDescriptors = () => {
  clearHooks();
  pageFileHooks.opened = (fd) => { live.add(fd); };
  pageFileHooks.closed = (fd) => {
    if (!live.delete(fd)) closedTwice.push(fd);
    const ready = closeWaiters.filter((w) => w.fd === fd);
    closeWaiters = closeWaiters.filter((w) => w.fd !== fd);
    for (const w of ready) w.done();
  };
};
const descriptorsClosed = () => { expect([...live]).toEqual([]); expect(closedTwice).toEqual([]); live.clear(); closedTwice.length = 0; closeWaiters = []; clearHooks(); };
const plays = async (token: string, client: string | null, now?: number): Promise<boolean> => { const r = pageMediaResponse(token, client, null, now); await r?.body?.cancel(); return r !== null; };
const expectPlays = async (token: string, client: string | null, now?: number) => expect(await plays(token, client, now)).toBe(true);
const expectNoMedia = (token: string, client: string | null, req: Request | null = null, now?: number) => expect(pageMediaResponse(token, client, req, now)).toBeNull();
const expectBytes = async (res: Response, expected: Uint8Array) => expect(Buffer.from(await res.arrayBuffer()).equals(expected)).toBe(true);
const tokensOf = (html: string): string[] => [...html.matchAll(/page-media\/([A-Za-z0-9_-]{32})/g)].map((m) => m[1]!);
const sized = (path: string, bytes: number, mark = "") => { writeFileSync(path, mark); truncateSync(path, bytes); };
const makeBytes = (size: number, mod = 251) => Buffer.from(Array.from({ length: size }, (_, i) => i % mod));
const rangeReq = (range: string) => new Request("http://x/", { headers: { range } });
const headReq = () => new Request("http://x/", { method: "HEAD" });
const renderPage = async (page: string | NonNullable<ReturnType<typeof fileInfo>>, media?: Parameters<typeof fileResponse>[3], watch?: Parameters<typeof fileResponse>[5]) =>
  await (await fileResponse(typeof page === "string" ? fileInfo(page)! : page, false, true, media, null, watch)).text();
const withServe = async <T>(fetchFn: (req: Request) => Response | Promise<Response>, run: (url: string) => Promise<T>): Promise<T> => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: fetchFn });
  try { return await run(`http://127.0.0.1:${server.port}/`); } finally { await server.stop(true); }
};
const swapTo = (path: string, target: string, parked: string) => { renameSync(path, parked); symlinkSync(target, path); };
const restoreFrom = (path: string, parked: string) => { unlinkSync(path); renameSync(parked, path); };

describe("file view", () => {
  const temps = tempTracker("herdr-file-view-");
  beforeEach(trackDescriptors);
  afterEach(() => { descriptorsClosed(); temps.cleanup(); });

  const owner = (client: string | null, device: string | null = null) => ({ source: "https://pc.example.ts.net/api/fs/page-media/", client, device });
  const streamedPage = (root: string, name = "page.html", files = 1): string => {
    const tags = Array.from({ length: files }, (_, i) => { sized(join(root, `clip-${i}.mp4`), BIG); return `<video id="v${i}" src="clip-${i}.mp4"></video>`; });
    const path = join(root, name);
    writeFileSync(path, tags.join(""));
    return path;
  };
  const freshPage = () => fileInfo(streamedPage(temps.make()))!;
  const mintToken = async (page: string | NonNullable<ReturnType<typeof fileInfo>>, client: string | null, device: string | null = null, watch?: Parameters<typeof fileResponse>[5]) =>
    tokensOf(await renderPage(page, owner(client, device), watch))[0]!;

  it("streams relay files with a length and bounded chunks without Bun.serve sizing the body", async () => {
    const path = join(temps.make(), "relay.bin");
    writeFileSync(path, new Uint8Array(STREAM_CHUNK_BYTES * 3 + 1));
    const info = fileInfo(path)!;
    const response = await fileResponse(info, false, false, null, null, undefined, null, true);
    expect(response.headers.get("content-length")).toBe(String(info.size));
    const reader = response.body!.getReader();
    let bytes = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) { expect(next.value.byteLength).toBeLessThanOrEqual(STREAM_CHUNK_BYTES); bytes += next.value.byteLength; }
    reader.releaseLock();
    expect(bytes).toBe(info.size);
  });

  it("resolves absolute, ~ and pane-relative paths", () => {
    for (const [input, cwd, expected] of [
      ["/a/b.txt", "/work", "/a/b.txt"], ["~/x.png", null, join(homedir(), "x.png")],
      ["docs/demo.mp4", "/work/app", "/work/app/docs/demo.mp4"], ["docs/demo.mp4", null, null], ["  ", "/work", null],
    ] as const) expect(resolveFilePath(input, cwd)).toBe(expected);
  });

  it("resolves no network share on a Windows PC but the pane's own, the home folder's and WSL's", () => {
    const windows = (input: string, cwd: string | null = "C:\\work", home = "C:\\Users\\me") => resolveFilePath(input, cwd, win32, home);
    for (const share of [
      "//host/share/a.md", "\\\\host\\share\\a.md", "/\\host/share/a.md", "~///host/share/a.md", "~/\\\\host\\share\\a.md",
      "\\\\?\\UNC\\host\\share\\a.md", "\\\\.\\pipe\\x", "//host/share", "  //host/share/a.md  ",
      "\\\\wsl$evil\\share\\a.md", "\\\\wsl.localhost.example.com\\share\\a.md", "\\\\wsl$@80\\share\\a.md",
    ]) { expect(windows(share), share).toBeNull(); expect(windows(share, null), share).toBeNull(); }
    for (const [input, expected, cwd, home] of [
      ["C:\\x\\a.md", "C:\\x\\a.md"], ["docs\\a.md", "C:\\work\\docs\\a.md"], ["~/a.md", "C:\\Users\\me\\a.md"], ["~//notes/a.md", "C:\\notes\\a.md"],
      ["\\\\wsl$\\Ubuntu\\home\\u\\a.md", "\\\\wsl$\\Ubuntu\\home\\u\\a.md"], ["//wsl.localhost/Ubuntu/home/u/a.md", "\\\\wsl.localhost\\Ubuntu\\home\\u\\a.md"],
      ["\\\\WSL$\\Ubuntu\\a.md", "\\\\WSL$\\Ubuntu\\a.md"], ["a.md", "\\\\nas\\work\\proj\\a.md", "\\\\nas\\work\\proj"],
      ["\\\\NAS\\Work\\other\\a.md", "\\\\NAS\\Work\\other\\a.md", "\\\\nas\\work\\proj"], ["\\\\nas\\private\\a.md", null, "\\\\nas\\work\\proj"],
      ["\\\\nas2\\work\\a.md", null, "\\\\nas\\work\\proj"], ["~/a.md", "\\\\files\\home\\me\\a.md", "C:\\work", "\\\\files\\home\\me"],
      ["\\\\files\\other\\a.md", null, "C:\\work", "\\\\files\\home\\me"],
    ] as const) expect(windows(input, cwd, home)).toBe(expected);
    if (process.platform !== "win32") expect(resolveFilePath("//host/share/a.md", "/work")).toBe("/host/share/a.md");
  });

  it("tells media, text and binary apart, and is null for a folder or nothing", () => {
    const root = temps.make();
    writeFiles(root, { "a.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]), "run.log": "line\n", blob: Buffer.from([1, 0, 2]), notes: "plain words" });
    for (const [name, kind] of [["a.png", "image"], ["run.log", "text"], ["blob", "binary"], ["notes", "text"]] as const) expect(fileInfo(join(root, name))!.kind).toBe(kind);
    expect(fileInfo(root)).toBeNull();
    expect(fileInfo(join(root, "missing"))).toBeNull();
  });

  it("serves HTML as sandboxed plain text, and a download as an attachment", async () => {
    const root = temps.make();
    writeFiles(root, { "page.html": "<script>alert(1)</script>" });
    const response = await fileResponse(fileInfo(join(root, "page.html"))!, true);
    expect(response.headers.get("content-type")).toStartWith("text/plain");
    expect(response.headers.get("content-security-policy")).toStartWith("sandbox");
    expect(response.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''page.html");
    expect(await response.text()).toBe("<script>alert(1)</script>");
  });

  it("streams a large file from a slow disk from its descriptor, and closes it once sent", async () => {
    const path = join(temps.make(), "clip.bin");
    const bytes = makeBytes(600 * 1024, 253);
    writeFileSync(path, bytes);
    pageFileHooks.fastDiskMs = -1;
    const whole = await fileResponse(fileInfo(path)!, false);
    expect(whole.status).toBe(200);
    await expectBytes(whole, bytes);
    const part = await fileResponse(fileInfo(path)!, false, false, null, rangeReq("bytes=1000-400000"));
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 1000-400000/${bytes.length}`);
    await expectBytes(part, bytes.subarray(1000, 400001));
    await closing([...live][0] ?? -1);
  });

  it("draws an HTML page only when asked to render it, with no origin and no network", async () => {
    const root = temps.make();
    writeFiles(root, { "report.html": "<p>chart</p>", "notes.txt": "<p>not a page</p>" });
    const page = await fileResponse(fileInfo(join(root, "report.html"))!, false, true);
    expect(page.headers.get("content-type")).toStartWith("text/html");
    const policy = page.headers.get("content-security-policy")!;
    expect(policy).toStartWith("sandbox allow-scripts;");
    for (const s of ["default-src 'none'", "frame-ancestors 'self'"]) expect(policy).toContain(s);
    for (const s of ["allow-same-origin", "connect-src", "http"]) expect(policy).not.toContain(s);
    expect(policy.split("; ").filter((d) => d.includes("'self'"))).toEqual(["frame-ancestors 'self'"]);
    expect(await page.text()).toBe("<p>chart</p>");
    for (const [name, download, render, csp] of [["report.html", false, false, null], ["report.html", true, true, null], ["notes.txt", false, true, "sandbox;"]] as const) {
      const res = await fileResponse(fileInfo(join(root, name))!, download, render);
      await res.body?.cancel();
      expect(res.headers.get("content-type")).toStartWith("text/plain");
      if (csp) expect(res.headers.get("content-security-policy")).toStartWith(csp);
    }
  });

  it("puts a page's own pictures, stylesheet and script into it, and nothing from outside its folder", async () => {
    const root = temps.make();
    const site = join(root, "site");
    const blockedImgs = [["up", "../outside.png"], ["link", "linked.png"], ["hidden", ".ssh/key.png"], ["env", ".env"], ["text", "notes.txt"], ["cdn", "https://example.com/a.png"], ["rooted", "/etc/hosts"], ["unc", "%5C%5Chost%5Cshare%5Ca.png"], ["drive", "C%3A%5Ca.png"], ["slash", "%2Fetc%2Fhosts"]] as const;
    writeFiles(root, {
      "outside.png": PNG_1X1, "site/shots/a.png": PNG_1X1, "site/.ssh/key.png": PNG_1X1,
      "site/style.css": "h1 { color: teal }", "site/print.css": "body { display: none }",
      "site/chart.js": "document.title = 'drawn'; '</script>';", "site/config.js": "const token = 'secret';",
      "site/.env": "TOKEN=secret", "site/notes.txt": "private notes",
      "site/report.html": `<link rel="stylesheet" href="style.css"><link rel="stylesheet" media="print" href="print.css"><script defer src="./chart.js"></script><script type="text/plain" id="data" src="config.js"></script><img id="shot" src="shots/a.png?v=1"><script id="notjs" src="notes.txt"></script>${blockedImgs.map(([id, src]) => `<img id="${id}" src="${src}">`).join("")}`,
    });
    symlinkSync(join(root, "outside.png"), join(site, "linked.png"));
    const html = await renderPage(join(site, "report.html"));
    const data = (mime: string, text: string) => `data:${mime};base64,${Buffer.from(text).toString("base64")}`;
    for (const part of [
      `<link rel="stylesheet" href="${data("text/css", "h1 { color: teal }")}">`,
      `<link rel="stylesheet" media="print" href="${data("text/css", "body { display: none }")}">`,
      `<script defer src="${data("text/javascript", "document.title = 'drawn'; '</script>';")}"></script>`,
      `<img id="shot" src="data:image/png;base64,${PNG_1X1.toString("base64")}">`,
      `<script type="text/plain" id="data" src="config.js"></script>`, `<script id="notjs" src="notes.txt"></script>`,
      ...blockedImgs.map(([id, src]) => `<img id="${id}" src="${src}">`),
    ]) expect(html).toContain(part);
    for (const secret of ["secret", "private notes"]) expect(html).not.toContain(secret);
  });

  it("plays a page's video too large to put into it from an address only its render gives out", async () => {
    const root = temps.make();
    const site = join(root, "site");
    const big = 8 * 1024 * 1024 + 1;
    const blockedLinks = [["linked", "linked.m4a"], ["private", "private.mp4"], ["elsewhere", "elsewhere.mp4"], ["above", "../share/take.m4a"], ["abovehidden", "../share/.private/take.mp4"]] as const;
    const blockedVideos = [["hidden", ".cache/hidden.mp4"], ["up", "../outside.mp4"], ["text", "notes.mp4.txt"], ["rooted", "/etc/hosts"]] as const;
    writeFiles(root, {
      "site/small.mp4": "tiny", "site/notes.txt": "private notes",
      "site/report.html": `<video id="big" src="big.mp4" poster="huge.png"></video><video id="again" src="./big.mp4"></video><video id="small" src="small.mp4"></video><video><source id="source" src="clips/take.webm" type="video/webm"></video><audio id="linked" src="linked.m4a"></audio><video id="private" src="private.mp4"></video><video id="elsewhere" src="elsewhere.mp4"></video><audio id="above" src="../share/take.m4a"></audio><video id="abovehidden" src="../share/.private/take.mp4"></video>${blockedVideos.map(([id, src]) => `<video id="${id}" src="${src}"></video>`).join("")}<img id="img" src="huge.png">`,
    });
    for (const rel of ["site/big.mp4", "site/clips/take.webm", "site/.cache/hidden.mp4", "site/huge.png", "share/take.m4a", "share/.private/take.mp4", "outside.mp4"]) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      sized(join(root, rel), big);
    }
    for (const [target, link] of [["share/take.m4a", "linked.m4a"], ["share/.private/take.mp4", "private.mp4"], ["outside.mp4", "elsewhere.mp4"], ["site/notes.txt", "notes.mp4.txt"]] as const) symlinkSync(join(root, target), join(site, link));
    const report = join(site, "report.html");
    const source = "http://127.0.0.1:7317/api/fs/page-media/";
    const media = { source, client: "10.0.0.2", device: "phone" };
    const page = await fileResponse(fileInfo(report)!, false, true, media);
    const policy = page.headers.get("content-security-policy")!;
    expect(policy).toContain(`media-src data: blob: ${source}`);
    expect(policy.split("; ").filter((d) => d.includes("http"))).toEqual([`media-src data: blob: ${source}`]);
    const html = await page.text();
    const address = (id: string) => new RegExp(`id="${id}" src="${source}([A-Za-z0-9_-]{32})"`).exec(html)?.[1];
    const played = address("big")!;
    expect(played).toBeDefined();
    expect(address("source")).toBeDefined();
    for (const part of [
      `<video id="again" src="${source}${played}">`, `<video id="small" src="data:video/mp4;base64,${Buffer.from("tiny").toString("base64")}">`,
      `poster="huge.png"`, `<img id="img" src="huge.png">`,
      ...blockedLinks.map(([id, src]) => `id="${id}" src="${src}"`), ...blockedVideos.map(([id, src]) => `<video id="${id}" src="${src}">`),
    ]) expect(html).toContain(part);
    const served = pageMediaResponse(played, "10.0.0.2")!;
    expect(served.headers.get("content-type")).toBe("video/mp4");
    expect(served.headers.get("content-security-policy")).toStartWith("sandbox");
    expect(served.headers.get("access-control-allow-origin")).toBeNull();
    expect((await served.arrayBuffer()).byteLength).toBe(big);
    const again = await renderPage(report, media);
    expect(again).toMatch(new RegExp(`<video id="big" src="${source}[A-Za-z0-9_-]{32}"`));
    expect(again).not.toContain(played);
    expectNoMedia("A".repeat(32), "10.0.0.2");
    const swapped = address("source")!;
    await expectPlays(swapped, "10.0.0.2");
    rmSync(join(site, "clips"), { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    sized(join(root, "elsewhere", "take.webm"), big);
    symlinkSync(join(root, "elsewhere"), join(site, "clips"));
    expectNoMedia(swapped, "10.0.0.2");
    await withEnv({ OVIS_MEDIA_ROOTS: ["/nonexistent-share", join(root, "share")].join(delimiter) }, async () => {
      const shared = await renderPage(report, media);
      for (const id of ["linked", "above"]) expect(shared).toMatch(new RegExp(`<audio id="${id}" src="${source}[A-Za-z0-9_-]{32}">`));
      for (const tag of [`<video id="abovehidden" src="../share/.private/take.mp4">`, `<video id="up" src="../outside.mp4">`, `<video id="private" src="private.mp4">`, `<video id="elsewhere" src="elsewhere.mp4">`]) expect(shared).toContain(tag);
    });
    expect(await renderPage(report)).toContain(`<video id="big" src="big.mp4"`);
  });

  it("seeks a page's video by Range", async () => {
    const root = temps.make();
    writeFiles(root, { "clip.mp4": Buffer.alloc(BIG, 7), "page.html": `<video src="clip.mp4"></video>` });
    const [token] = tokensOf(await renderPage(join(root, "page.html"), { source: "http://127.0.0.1:1/api/fs/page-media/", client: null, device: null }));
    await withServe((req) => pageMediaResponse(token!, null, req) ?? new Response(null, { status: 404 }), async (url) => {
      const response = await fetch(url, { headers: { range: "bytes=100-109" } });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes 100-109/${BIG}`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(10).fill(7));
    });
  });

  it("ends a page's media address a fixed time after its render, however often it plays", async () => {
    const [rendered, token] = [Date.now(), await mintToken(freshPage(), "10.0.0.2")];
    for (const at of [1, PAGE_MEDIA_LIFETIME_MS / 2, PAGE_MEDIA_LIFETIME_MS - 60_000]) await expectPlays(token, "10.0.0.2", rendered + at);
    expectNoMedia(token, "10.0.0.2", null, rendered + PAGE_MEDIA_LIFETIME_MS + 60_000);
    expectNoMedia(token, "10.0.0.2");
  });

  it("plays a page's media only to the client that rendered it", async () => {
    const token = await mintToken(freshPage(), "10.0.0.2");
    for (const other of ["203.0.113.9", "203.0.113.9 via 127.0.0.1", null]) expectNoMedia(token, other);
    await expectPlays(token, "10.0.0.2");
  });

  it("drops a device's page media when it is revoked, and a client's when it signs out", async () => {
    const page = freshPage();
    const [phone, laptop, shared] = [await mintToken(page, "10.0.0.2", "phone"), await mintToken(page, "10.0.0.3", "laptop"), await mintToken(page, "10.0.0.4")];
    forgetPageMedia({ device: "phone" });
    expectNoMedia(phone, "10.0.0.2");
    await expectPlays(laptop, "10.0.0.3");
    forgetPageMedia({ client: "10.0.0.4" });
    expectNoMedia(shared, "10.0.0.4");
    await expectPlays(laptop, "10.0.0.3");
  });

  it("keeps no page media for a device or client forgotten while its page was being drawn", async () => {
    const page = freshPage();
    const pending = [owner("10.0.0.2", "phone"), owner("10.0.0.4"), owner("10.0.0.3", "laptop")].map((m) => fileResponse(page, false, true, m));
    forgetPageMedia({ device: "phone" });
    forgetPageMedia({ client: "10.0.0.4" });
    const [phone, shared, laptop] = await Promise.all(pending.map(async (p) => tokensOf(await (await p).text())[0]!));
    expectNoMedia(phone!, "10.0.0.2");
    expectNoMedia(shared!, "10.0.0.4");
    await expectPlays(laptop!, "10.0.0.3");
  });

  it("keeps no page media for a device revoked while its request was still finding the page", async () => {
    const [page, watch] = [freshPage(), watchPageMedia()];
    forgetPageMedia({ device: "phone" });
    try { expectNoMedia(await mintToken(page, "10.0.0.2", "phone", watch), "10.0.0.2"); } finally { watch.done(); }
    await expectPlays(await mintToken(page, "10.0.0.2", "phone"), "10.0.0.2");
  });

  it("refuses a page's media once the file is written over in place", async () => {
    const root = temps.make();
    const [page, clip, second] = [fileInfo(streamedPage(root))!, join(root, "clip-0.mp4"), Math.floor(Date.now() / 1000) - 60];
    utimesSync(clip, second, second);
    const [touched, grown] = [await mintToken(page, "10.0.0.2"), await mintToken(page, "10.0.0.2")];
    const { ino } = statSync(clip);
    appendFileSync(clip, "more");
    utimesSync(clip, second, second);
    expect(statSync(clip).ino).toBe(ino);
    expectNoMedia(grown, "10.0.0.2");
    const rewritten = await mintToken(page, "10.0.0.2");
    await expectPlays(rewritten, "10.0.0.2");
    utimesSync(clip, second + 5, second + 5);
    expectNoMedia(rewritten, "10.0.0.2");
    expectNoMedia(touched, "10.0.0.2");
  });

  it("streams at most so many files from one render", async () => {
    const html = await renderPage(streamedPage(temps.make(), "page.html", PAGE_MEDIA_PER_RENDER + 1), owner("10.0.0.2"));
    expect(tokensOf(html)).toHaveLength(PAGE_MEDIA_PER_RENDER);
    expect(html).toContain(`<video id="v${PAGE_MEDIA_PER_RENDER}" src="clip-${PAGE_MEDIA_PER_RENDER}.mp4">`);
  });

  it("allows media only from the host the browser asked by", () => {
    for (const [host, tls, fwd, expected] of [
      ["127.0.0.1:7317", false, undefined, "http://127.0.0.1:7317/api/fs/page-media/"],
      ["pc.tailnet.ts.net", true, undefined, "https://pc.tailnet.ts.net/api/fs/page-media/"],
      ["[::1]:7317", false, undefined, "http://[::1]:7317/api/fs/page-media/"],
      ["127.0.0.1:7317", true, "pc.example.ts.net", "https://pc.example.ts.net/api/fs/page-media/"],
      ["127.0.0.1:7317", true, "pc.example.ts.net, inner.proxy", "https://pc.example.ts.net/api/fs/page-media/"],
      ["127.0.0.1:7317", true, "evil; script-src *", null],
    ] as const) expect(pageMediaSource(host, tls, fwd)).toBe(expected);
    for (const host of [null, "", "a b", "evil; script-src *", "host/path", "host:7317 'unsafe-inline'", "host,other"]) expect(pageMediaSource(host, false)).toBeNull();
  });

  it("resolves a page's URLs once each, and only so many", async () => {
    const root = temps.make();
    const many = Array.from({ length: 1_000 }, (_, i) => `<img src="missing-${i}.png">`).join("");
    writeFiles(root, { "a.png": PNG_1X1, "same.html": `${"<img src=\"missing.png\">".repeat(5_000)}<img id="last" src="a.png">`, "many.html": `${many}<img id="last" src="a.png">` });
    const started = performance.now();
    expect(await renderPage(join(root, "same.html"))).toContain(`<img id="last" src="data:image/png;base64,`);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(await renderPage(join(root, "many.html"))).toContain(`<img id="last" src="a.png">`);
  });

  it("refuses another site's page loading a file, but not a navigation or this app", () => {
    for (const [headers, blocked] of [
      [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }, true],
      [{ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }, true],
      [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, false],
      [{ "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors" }, false],
      [{ "sec-fetch-site": "none", "sec-fetch-mode": "navigate" }, false], [{}, false],
    ] as [Record<string, string>, boolean][]) expect(crossSiteFileRead(new Request("http://localhost/api/fs/file?path=/x", { headers }))).toBe(blocked);
  });
});

describe("page files read through the descriptor that was validated", () => {
  const temps = tempTracker("herdr-page-fd-");
  beforeEach(trackDescriptors);
  afterEach(() => { descriptorsClosed(); delete process.env["OVIS_MEDIA_ROOTS"]; temps.cleanup(); });

  const linux = process.platform === "linux";
  const windows = process.platform === "win32";
  const owner = (device: string | null = null) => ({ source: "http://127.0.0.1:1/api/fs/page-media/", client: null, device });
  const render = (page: string, media: ReturnType<typeof owner> | null = owner()) => renderPage(page, media);
  const png = (text: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(text)]);
  const drawn = (html: string) => ({ picture: html.includes(`id="pic" src="data:image/png;base64,`), tokens: tokensOf(html), outsideBytes: html.includes(png("OUTSIDE-SECRET").toString("base64")) });
  const expectNoDraw = async (page: string, media: ReturnType<typeof owner> | null = owner()) => { const html = await render(page, media); expect(drawn(html)).toEqual(NO_DRAW); return html; };
  const expectPic = async (page: string, ok: boolean, media: ReturnType<typeof owner> | null = owner()) => expect(drawn(await render(page, media)).picture).toBe(ok);
  const mediaText = async (token: string, range: string) => Buffer.from(await pageMediaResponse(token, null, rangeReq(range))!.arrayBuffer()).toString();

  const layout = () => {
    const root = realpathSync(temps.make());
    const [site, sub, outside] = [join(root, "site"), join(root, "site/sub"), join(root, "outside")];
    writeFiles(root, { "site/sub/f.png": png("INSIDE"), "outside/f.png": png("OUTSIDE-SECRET"), "site/page.html": `<img id="pic" src="sub/f.png"><video id="clip" src="sub/clip.mp4"></video>` });
    for (const folder of [site, sub, outside]) chmodSync(folder, 0o755);
    sized(join(sub, "clip.mp4"), BIG, "INSIDE");
    sized(join(outside, "clip.mp4"), BIG, "OUTSIDE-SECRET");
    return { root, site, sub, outside, page: join(site, "page.html") };
  };
  const makeHidden = (root: string, extra: Record<string, string | Uint8Array> = {}) => {
    const dir = join(root, ".private");
    writeFiles(dir, { "sub/f.png": png("OUTSIDE-SECRET"), ...extra });
    sized(join(dir, "sub/clip.mp4"), BIG, "OUTSIDE-SECRET");
    return dir;
  };
  const mountShare = (root: string, site: string, page: string, html: string, clipSize = BIG, mark = "SHARED") => {
    const share = join(root, "share");
    mkdirSync(share);
    chmodSync(share, 0o755);
    clipSize > 0 ? sized(join(share, "take.mp4"), clipSize, mark) : writeFileSync(join(share, "take.mp4"), "");
    symlinkSync(join(share, "take.mp4"), join(site, "take.mp4"));
    writeFileSync(page, html);
    return share;
  };
  const threeSwap = (sub: string, outside: string) => {
    const parked = `${sub}.real`;
    const toOutside = () => { if (!lstatSync(sub).isSymbolicLink()) swapTo(sub, outside, parked); };
    const toInside = () => { if (lstatSync(sub).isSymbolicLink()) restoreFrom(sub, parked); };
    const seen = { schedules: 0, samplesAgreed: 0, authorized: 0 };
    let fd = -1;
    const { opened, closed } = pageFileHooks;
    pageFileHooks.opened = (next) => { opened!(next); fd = next; };
    pageFileHooks.closed = (gone) => { closed!(gone); toInside(); };
    pageFileHooks.afterResolve = toOutside;
    pageFileHooks.afterOpen = toInside;
    pageFileHooks.beforeIdentity = (file) => {
      toOutside();
      seen.schedules += 1;
      const [d, n] = [fstatSync(fd), statSync(file)];
      if (file.startsWith(sub + "/") && n.ino === d.ino && n.dev === d.dev) seen.samplesAgreed += 1;
    };
    pageFileHooks.afterAuthorize = () => { seen.authorized += 1; };
    return seen;
  };

  it.skipIf(!linux).each([
    ["rejects three-swap outside embed using Linux descriptor path", null, null, `<img id="pic" src="sub/f.png">`],
    ["does not mint a grant under three-swap path replacement", owner(), 3, `<video id="clip" src="sub/clip.mp4">`],
  ] as const)("%s", async (_name, media, exactSchedules, keptTag) => {
    const { sub, outside, page } = layout();
    const seen = threeSwap(sub, outside);
    const html = await expectNoDraw(page, media);
    exactSchedules === null ? expect(seen.schedules).toBeGreaterThan(0) : expect(seen.schedules).toBe(exactSchedules);
    expect(seen.samplesAgreed).toBe(seen.schedules);
    expect(seen.authorized).toBe(0);
    expect(html).toContain(keptTag);
  });

  it.skipIf(!linux)("rejects three-swap media reopen", async () => {
    const { sub, outside, page } = layout();
    const [token] = drawn(await render(page)).tokens;
    expect(token).toBeDefined();
    const seen = threeSwap(sub, outside);
    expectNoMedia(token!, null);
    expect(seen.schedules).toBe(1);
    expect(seen.samplesAgreed).toBe(1);
    expect(seen.authorized).toBe(0);
    clearHooks("afterResolve", "afterOpen", "beforeIdentity", "afterAuthorize");
    expect(await mediaText(token!, "bytes=0-5")).toBe("INSIDE");
  });

  it("reports the Windows single-user residual under three-swap", async () => {
    if (windows) return;
    const { sub, outside, page } = layout();
    pageFileHooks.platform = "win32";
    const seen = threeSwap(sub, outside);
    const html = await render(page, null);
    expect(seen.samplesAgreed).toBe(seen.schedules);
    expect(seen.authorized).toBe(seen.schedules);
    expect(drawn(html).outsideBytes).toBe(true);
  });

  it("fails closed on unreadable or deleted descriptor path", async () => {
    const { page } = layout();
    pageFileHooks.platform = "linux";
    const checkBlocked = async (onLink: (path: string) => string) => {
      let looks = 0;
      const asked: string[] = [];
      pageFileHooks.readlink = (p) => (++looks === 1 ? page : (asked.push(p), onLink(p)));
      expect(await expectNoDraw(page)).toContain(`<img id="pic" src="sub/f.png">`);
      expect(asked.length).toBeGreaterThan(0);
      return asked;
    };
    expect((await checkBlocked(() => { throw Object.assign(new Error("no procfs"), { code: "ENOENT" }); })).every((p) => /^\/proc\/self\/fd\/\d+$/.test(p))).toBe(true);
    let [deletedPath, authorized] = ["", 0];
    pageFileHooks.afterAuthorize = () => { authorized += 1; };
    pageFileHooks.beforeIdentity = (file) => { deletedPath = `${file} (deleted)`; };
    await checkBlocked(() => deletedPath);
    expect(authorized).toBe(0);
    clearHooks("readlink", "beforeIdentity", "afterAuthorize");
    if (linux) await expectPic(page, true);
  });

  it.skipIf(windows)("rejects macOS group-writable chain directory", async () => {
    const { site, sub, outside, page } = layout();
    pageFileHooks.platform = "darwin";
    await expectPic(page, true);
    for (const mode of [0o775, 0o757, 0o777]) for (const dir of [sub, site]) { chmodSync(dir, mode); await expectNoDraw(page); chmodSync(dir, 0o755); }
    chmodSync(sub, 0o775);
    const seen = threeSwap(sub, outside);
    await expectNoDraw(page);
    expect(seen.authorized).toBe(0);
  });

  it.skipIf(windows)("rejects macOS nonowner directory", async () => {
    const { site, sub, page } = layout();
    pageFileHooks.platform = "darwin";
    chmodSync(site, 0o700);
    chmodSync(sub, 0o700);
    await expectPic(page, true);
    expect(drawn(await render(page)).tokens).toHaveLength(1);
    for (const nextUid of [process.getuid!() + 1, undefined]) { pageFileHooks.uid = () => nextUid; await expectNoDraw(page); }
  });

  it.skipIf(windows)("follows symlinks into permitted folders under the macOS folder rule", async () => {
    const { root, site, page } = layout();
    pageFileHooks.platform = "darwin";
    symlinkSync(join(site, "sub"), join(site, "alias"));
    const share = mountShare(root, site, page, `<img id="pic" src="alias/f.png"><video id="clip" src="take.mp4"></video>`);
    expect(drawn(await render(page))).toEqual({ picture: true, tokens: [], outsideBytes: false });
    process.env["OVIS_MEDIA_ROOTS"] = share;
    const [token] = drawn(await render(page)).tokens;
    expect(token).toBeDefined();
    expect(await mediaText(token!, "bytes=0-5")).toBe("SHARED");
    chmodSync(share, 0o775);
    expectNoMedia(token!, null);
  });

  it("retains Windows post-open identity rejection", async () => {
    const { sub, page } = layout();
    pageFileHooks.platform = "win32";
    await expectPic(page, true);
    pageFileHooks.afterOpen = (file) => { if (file.endsWith("f.png")) { renameSync(file, join(sub, "old.png")); writeFileSync(file, png("REPLACED")); } };
    await expectPic(page, false);
  });

  it("answers 404 for a page gone or written over since it was found", async () => {
    const { page } = layout();
    const found = fileInfo(page)!;
    rmSync(page);
    const gone = await fileResponse(found, false, true);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: { code: "not_found", message: "no readable file at that path" } });
  });

  it("refuses a descriptor whose inode is 0", async () => {
    const { page } = layout();
    pageFileHooks.fstat = (fd) => {
      const stat = fstatSync(fd, { bigint: true });
      return new Proxy(stat, { get: (t, k) => k === "ino" ? 0n : typeof Reflect.get(t, k) === "function" ? Reflect.get(t, k).bind(t) : Reflect.get(t, k) });
    };
    await expectNoDraw(page);
  });

  it("refuses a failing fstat or stat", async () => {
    const { page } = layout();
    let looks = 0;
    pageFileHooks.fstat = (fd) => (++looks === 1 ? fstatSync(fd, { bigint: true }) : (() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); })());
    expect(await expectNoDraw(page)).toContain(`<img id="pic" src="sub/f.png">`);
    expect(looks).toBeGreaterThan(1);
    clearHooks("fstat");
    pageFileHooks.beforeIdentity = (file) => rmSync(file);
    expect(await expectNoDraw(page)).toContain(`<img id="pic" src="sub/f.png">`);
  });

  it.skipIf(windows)("sends an empty file whole, whatever range is asked", async () => {
    const { root, site, page } = layout();
    process.env["OVIS_MEDIA_ROOTS"] = mountShare(root, site, page, `<video id="clip" src="take.mp4"></video>`, 0);
    const [token] = drawn(await render(page)).tokens;
    expect(token).toBeDefined();
    for (const range of ["bytes=-1", "bytes=0-"]) {
      const res = pageMediaResponse(token!, null, rangeReq(range))!;
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe("0");
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    }
  });

  it.skipIf(windows)("refuses a leaf swapped for a link before the open, or after it", async () => {
    const { sub, outside, page } = layout();
    pageFileHooks.afterResolve = (file) => { rmSync(file); symlinkSync(join(outside, "f.png"), file); };
    await expectPic(page, false, null);
    rmSync(join(sub, "f.png"));
    writeFileSync(join(sub, "f.png"), png("INSIDE"));
    clearHooks("afterResolve");
    pageFileHooks.afterOpen = (file) => { if (lstatSync(file).isFile()) { rmSync(file); symlinkSync(join(outside, "f.png"), file); } };
    await expectNoDraw(page, null);
  });

  it.skipIf(windows)("refuses a FIFO put in place of the file", async () => {
    const { page } = layout();
    pageFileHooks.afterResolve = (file) => { if (file.endsWith("f.png")) { rmSync(file); expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0); } };
    await expectPic(page, false, null);
  });

  it.skipIf(windows)("keeps the page's folder as it was before the page was opened", async () => {
    const { root, site, page } = layout();
    const hidden = makeHidden(root);
    let swapped = false;
    pageFileHooks.fstat = (fd) => { if (!swapped) { swapped = true; swapTo(site, hidden, join(root, "parked")); } return fstatSync(fd, { bigint: true }); };
    await expectNoDraw(page);
    expect(swapped).toBe(true);
  });

  it.skipIf(windows).each([
    ["refuses a page whose folder becomes a link to another folder once it is resolved", false],
    ["refuses a page opened through a folder that was a link only while it was opened", true],
  ] as const)("%s", async (_name, restoreOnOpen) => {
    for (const platform of [undefined, "darwin"] as const) {
      const { root, site, outside, page } = layout();
      writeFileSync(join(outside, "page.html"), "<p>OUTSIDE-PAGE-SECRET</p>");
      const [found, parked] = [fileInfo(page)!, join(root, "parked")];
      if (platform) pageFileHooks.platform = platform;
      pageFileHooks.pageFolder = () => swapTo(site, outside, parked);
      if (restoreOnOpen) pageFileHooks.pageOpened = () => restoreFrom(site, parked);
      const response = await fileResponse(found, false, true, owner());
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("OUTSIDE-PAGE-SECRET");
      clearHooks("platform", "pageFolder", "pageOpened");
    }
  });

  it.skipIf(windows)("draws a page that is itself a link, taking its files from the folder it leads to", async () => {
    const { root, site } = layout();
    writeFiles(root, { "pages/real.html": `<img id="pic" src="sub/f.png">`, "pages/sub/f.png": png("BESIDE-THE-TARGET") });
    const linked = join(site, "linked.html");
    symlinkSync(join(root, "pages/real.html"), linked);
    const response = await fileResponse(fileInfo(linked)!, false, true, null);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`src="data:image/png;base64,${png("BESIDE-THE-TARGET").toString("base64")}"`);
  });

  it.skipIf(windows)("refuses a page whose folder was a link only while its path was looked up", async () => {
    const { root, site, page } = layout();
    const hidden = makeHidden(root, { "page.html": "<p>another page</p>" });
    const [found, parked] = [fileInfo(page)!, join(root, "parked")];
    swapTo(site, hidden, parked);
    let resolvedTo = "";
    pageFileHooks.pageFolder = (folder) => { resolvedTo = folder; restoreFrom(site, parked); };
    const response = await fileResponse(found, false, true, owner());
    expect(resolvedTo).toBe(hidden);
    expect(response.status).toBe(404);
    const text = await response.text();
    for (const s of ["another page", `id="clip"`]) expect(text).not.toContain(s);
    expect(drawn(text)).toEqual(NO_DRAW);
  });

  it.skipIf(windows)("reads a page's file and plays its video from the authorized descriptor after its path is swapped", async () => {
    const { root, sub, outside, page } = layout();
    const parked = join(root, "parked");
    let swapped = false;
    pageFileHooks.afterAuthorize = (req) => { if (!swapped && req.endsWith("f.png")) { swapped = true; swapTo(sub, outside, parked); } };
    const html = await render(page, null);
    expect(swapped).toBe(true);
    expect(html).toContain(`id="pic" src="data:image/png;base64,${png("INSIDE").toString("base64")}"`);
    expect(drawn(html).outsideBytes).toBe(false);
    clearHooks("afterAuthorize");
    restoreFrom(sub, parked);
    const [token] = drawn(await render(page)).tokens;
    const response = pageMediaResponse(token!, null)!;
    swapTo(sub, outside, parked);
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.length).toBe(BIG);
    expect(body.subarray(0, 6).toString()).toBe("INSIDE");
    expectNoMedia(token!, null);
  });

  it("refuses a file written over after its authorization, before minting an address or answering HEAD", async () => {
    const { sub, page } = layout();
    const clip = join(sub, "clip.mp4");
    let changes = 0;
    const change = (req: string) => { if (req === clip) { changes += 1; appendFileSync(clip, "more"); } };
    pageFileHooks.afterAuthorize = change;
    expect(drawn(await render(page)).tokens).toEqual([]);
    expect(changes).toBeGreaterThan(0);
    const minted = changes;
    clearHooks("afterAuthorize");
    const [token] = drawn(await render(page)).tokens;
    expect(token).toBeDefined();
    pageFileHooks.afterAuthorize = change;
    expectNoMedia(token!, null, headReq());
    expect(changes).toBe(minted + 1);
    expect(live.size).toBe(0);
  });

  it("ends a stream once its file is written over in place", async () => {
    const { sub, page } = layout();
    const clip = join(sub, "clip.mp4");
    for (const change of [() => appendFileSync(clip, "more"), () => { const s = Math.floor(Date.now() / 1000) + 30; utimesSync(clip, s, s); }]) {
      const [token] = drawn(await render(page)).tokens;
      const reader = pageMediaResponse(token!, null)!.body!.getReader();
      expect((await reader.read()).value!.byteLength).toBeGreaterThan(0);
      change();
      await expect(reader.read()).rejects.toThrow("the file changed while it was read");
      await reader.closed.catch(() => {});
    }
  });

  it("ends a stream whose read fails, and closes its descriptor once", async () => {
    const [token] = drawn(await render(layout().page)).tokens;
    let reads = 0;
    pageFileHooks.read = async () => { reads += 1; throw Object.assign(new Error("EIO"), { code: "EIO" }); };
    await expect(pageMediaResponse(token!, null)!.body!.getReader().read()).rejects.toThrow("EIO");
    expect(live.size).toBe(0);
    expect(reads).toBe(1);
  });

  describe("over HTTP", () => {
    const withMediaServer = async (run: (ctx: { bytes: Buffer; opened: number[]; url: string }) => Promise<void>, cancelled?: () => void) => {
      const { sub, page } = layout();
      const bytes = makeBytes(BIG);
      writeFileSync(join(sub, "clip.mp4"), bytes);
      const [token] = drawn(await render(page, owner("phone"))).tokens;
      const opened: number[] = [];
      const track = pageFileHooks.opened!;
      pageFileHooks.opened = (fd) => { track(fd); opened.push(fd); };
      await withServe((request) => {
        const res = pageMediaResponse(token!, null, request);
        if (res === null) return new Response(null, { status: 404 });
        if (cancelled === undefined || res.body === null) return res;
        const inner = res.body.getReader();
        return new Response(new ReadableStream<Uint8Array>({
          async pull(c) { const n = await inner.read(); n.done ? c.close() : c.enqueue(n.value); },
          async cancel(r) { const d = inner.cancel(r); cancelled(); await d; },
        }, { highWaterMark: 0 }), { status: res.status, headers: res.headers });
      }, (url) => run({ bytes, opened, url }));
    };

    it("answers 200, HEAD and closed, open and suffix ranges with exact bytes", () => withMediaServer(async ({ bytes, opened, url }) => {
      const full = await fetch(url);
      expect(full.status).toBe(200);
      for (const [k, v] of [["accept-ranges", "bytes"], ["content-type", "video/mp4"], ["content-security-policy", "sandbox; default-src 'none'"]] as const) expect(full.headers.get(k)).toBe(v);
      await expectBytes(full, bytes);
      await closing(opened.at(-1)!);
      const checkHead = async (headers?: Record<string, string>) => {
        const res = await fetch(url, { method: "HEAD", headers });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-length")).toBe(String(BIG));
        if (headers?.range) expect(res.headers.get("content-range")).toBeNull();
        else expect((await res.arrayBuffer()).byteLength).toBe(0);
        expect(live.size).toBe(0);
      };
      await checkHead();
      for (const [range, start, end] of [
        ["bytes=100-109", 100, 109], ["bytes=9437000-", 9437000, BIG - 1], ["bytes=-10", BIG - 10, BIG - 1],
        ["bytes=0-99999999", 0, BIG - 1], ["bytes=-99999999", 0, BIG - 1], [`bytes=0-${"9".repeat(30)}`, 0, BIG - 1],
        [`bytes=-${"9".repeat(30)}`, 0, BIG - 1], ["BYTES=0-9", 0, 9], ["bytes=262140-262150", 262140, 262150],
      ] as const) {
        const part = await fetch(url, { headers: { range } });
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe(`bytes ${start}-${end}/${BIG}`);
        if (end - start < 256 * 1024) expect(part.headers.get("content-length")).toBe(String(end - start + 1));
        await expectBytes(part, bytes.subarray(start, end + 1));
        await closing(opened.at(-1)!);
      }
      await checkHead({ range: "bytes=0-9" });
    }));

    it("answers 416 to a range that starts past the end, and closes at once", () => withMediaServer(async ({ opened, url }) => {
      for (const range of [`bytes=${BIG}-`, "bytes=-0", `bytes=${"9".repeat(30)}-`]) {
        const refused = await fetch(url, { headers: { range } });
        expect(refused.status).toBe(416);
        expect(refused.headers.get("content-range")).toBe(`bytes */${BIG}`);
        expect((await refused.arrayBuffer()).byteLength).toBe(0);
        expect(live.size).toBe(0);
      }
      expect(opened).toHaveLength(3);
    }));

    it("sends the whole file for a Range it does not serve, or one with an If-Range it cannot match", () => withMediaServer(async ({ bytes, opened, url }) => {
      for (const headers of [{ range: "items=0-1" }, { range: "bytes=0-1,4-5" }, { range: "bytes=5-1" }, { range: "bytes=x-1" }, { range: "bytes=-" }, { range: "bytes=0-9", "if-range": '"an-old-tag"' }] as Record<string, string>[]) {
        const whole = await fetch(url, { headers });
        expect(whole.status).toBe(200);
        expect(whole.headers.get("content-range")).toBeNull();
        await expectBytes(whole, bytes);
        await closing(opened.at(-1)!);
      }
      expect(live.size).toBe(0);
    }));

    it("closes once when the client goes away during a read, after that read returns", async () => {
      const signal = () => { let done!: () => void; return { promise: new Promise<void>((r) => { done = r; }), done }; };
      const [gone, reading, gate] = [signal(), signal(), signal()];
      let reads = 0;
      await withMediaServer(async ({ opened, url }) => {
        pageFileHooks.read = async (fd, buf, pos) => { if (++reads > 1) { reading.done(); await gate.promise; } return readSync(fd, buf, 0, buf.length, pos); };
        try {
          const controller = new AbortController();
          const reader = (await fetch(url, { signal: controller.signal })).body!.getReader();
          expect((await reader.read()).done).toBe(false);
          await reading.promise;
          const fd = opened.at(-1)!;
          controller.abort();
          await gone.promise;
          expect(live.has(fd)).toBe(true);
          expect(fstatSync(fd).isFile()).toBe(true);
          const closed = closing(fd);
          gate.done();
          await closed;
          expect(live.size).toBe(0);
          expect(closedTwice).toEqual([]);
        } finally { gate.done(); }
      }, () => gone.done());
    });

    it("plays nothing, and opens nothing, once its device is revoked", () => withMediaServer(async ({ opened, url }) => {
      const before = await fetch(url, { headers: { range: "bytes=0-0" } });
      expect(before.status).toBe(206);
      await before.arrayBuffer();
      await closing(opened.at(-1)!);
      const count = opened.length;
      forgetPageMedia({ device: "phone" });
      expect((await fetch(url)).status).toBe(404);
      expect(opened).toHaveLength(count);
    }));
  });
});

describe("locateFile", () => {
  const temps = tempTracker("herdr-locate-");
  afterEach(() => { clearFileCache(); temps.cleanup(); });

  const nfd = (s: string) => s.normalize("NFD");
  const find = (p: string, cwd: string | null = null, scratch: () => Promise<string | null> = NO_SCRATCH) => fileView.findFile(p, cwd, scratch);
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
  const expectFound = (found: Awaited<ReturnType<typeof locateFile>>, nameNfc: string, content: string, exactPath?: string) => {
    expect(found).not.toBeNull();
    if (found === null || !("info" in found)) throw new Error("expected one file");
    expect(found.info.name.normalize("NFC")).toBe(nameNfc);
    expect(readFileSync(found.info.path, "utf8")).toBe(content);
    if (exactPath !== undefined) expect(found.info.path).toBe(exactPath);
  };
  const bigFolder = (root: string, sub = "a-data", count = 5_100) => {
    const dir = sub ? join(root, sub) : root;
    if (sub) mkdirSync(dir);
    for (let i = 0; i < count; i += 1) writeFileSync(join(dir, `page-${i}.txt`), "");
  };

  it("(a) opens an NFD name from absolute and relative NFC paths", async () => {
    const root = temps.make();
    const path = join(root, nfd("문서.md"));
    writeFileSync(path, "# nfd");
    const distinguishes = !existsSync(join(root, "문서.md"));
    for (const found of [await locateFile(join(root, "문서.md".normalize("NFC")), null, true), await locateFile("문서.md", root, true), await find("문서.md", root)]) {
      expectFound(found, "문서.md", "# nfd", distinguishes ? path : undefined);
    }
    if (distinguishes) expect(await locateFile("문서.md", root)).toBeNull();
  });
  it("(b) opens a path whose folder and filename use different forms", async () => {
    const root = temps.make();
    const path = join(root, nfd("회의자료"), "메모.md");
    writeFiles(root, { [`${nfd("회의자료")}/메모.md`]: "mixed" });
    const requested = join(root, "회의자료", "메모.md");
    for (const found of [await locateFile(requested, null, true), await find(requested)]) expectFound(found, "메모.md", "mixed", !existsSync(requested) ? path : undefined);
  });
  it("(c) opens a decomposed accented Latin name", async () => {
    const root = temps.make();
    writeFileSync(join(root, nfd("café.txt")), "cafe");
    expectFound(await find(join(root, "café.txt")), "café.txt", "cafe");
  });
  it("(d) lists sorted candidates when several forms match without an exact hit", async () => {
    const root = temps.make();
    const [first, second] = [join(root, nfd("가") + nfd("나") + ".md"), join(root, nfd("가") + "나.md")];
    writeFileSync(first, "first");
    const distinguishes = !existsSync(second);
    if (distinguishes) writeFileSync(second, "second");
    const found = await find(join(root, "가나.md"));
    distinguishes ? expect(found).toEqual({ candidates: [first, second].sort() }) : expectFound(found, "가나.md", "first");
  });
  it("(e) keeps exact files and directories ahead of form variants", async () => {
    const root = temps.make();
    const path = join(root, "문서.md");
    writeFileSync(path, "exact");
    if (!existsSync(join(root, nfd("문서.md")))) writeFileSync(join(root, nfd("문서.md")), "variant");
    expect(await find(path)).toMatchObject({ info: { path } });
    rmSync(path);
    mkdirSync(path);
    expect(await find(path)).toBeNull();
    expect(await locateFile(path, null, true)).toBeNull();
  });
  it("(f) resolves scratch names across forms without allowing symlink escapes", async () => {
    const root = temps.make();
    const folder = join(root, "scratch");
    writeFiles(root, { "outside.txt": "outside", "scratch/.keep": "" });
    symlinkSync(join(root, "outside.txt"), join(folder, nfd("링크.txt")));
    expect(await locateFileInFolder("링크.txt", folder, true)).toBeNull();
    writeFileSync(join(folder, nfd("문서.md")), "inside");
    expectFound(await locateFileInFolder("문서.md", folder, true), "문서.md", "inside");
    if (!existsSync(join(folder, "문서.md"))) expect(await locateFileInFolder("문서.md", folder)).toBeNull();
  });
  it("(g) returns null for missing ASCII names even beneath a non-ASCII folder", async () => {
    const root = temps.make();
    mkdirSync(join(root, nfd("자료")));
    for (const path of [join(root, "missing.txt"), join(root, "자료", "missing.txt")]) { expect(await locateFile(path, null, true)).toBeNull(); expect(await find(path)).toBeNull(); }
  });
  it("(h) opens an exact suffix before a form variant at the pane root", async () => {
    const root = temps.make();
    writeFiles(root, { "docs/문서.md": "exact suffix", [nfd("문서.md")]: "variant" });
    expect(await find("문서.md", root)).toMatchObject({ info: { path: !existsSync(join(root, "문서.md")) ? join(root, "docs/문서.md") : join(root, "문서.md") } });
  });
  it("(i) keeps a unique exact suffix unambiguous while any-form suffixes include both", async () => {
    const root = temps.make();
    const variant = nfd("메모.md");
    writeFiles(root, { "a/메모.md": "exact", [`b/${variant}`]: "variant" });
    const distinguishes = !existsSync(join(root, "b/메모.md"));
    const found = await find("메모.md", root);
    if (distinguishes) { expect(found).toMatchObject({ info: { path: join(root, "a/메모.md") } }); expect(await filesNamed(root, "메모.md")).toEqual(["a/메모.md"]); }
    else expect(found).not.toBeNull();
    const matches = (await filesNamed(root, "메모.md", 10, true)).sort();
    distinguishes ? expect(matches).toEqual(["a/메모.md", `b/${variant}`].sort()) : expect(matches.map((p) => p.normalize("NFC"))).toEqual(["a/메모.md", "b/메모.md"]);
  });
  it("(j) tries exact scratch files before any-form pane files and reuses the scratch lookup", async () => {
    const root = temps.make();
    const [cwd, scratch] = [join(root, "pane"), join(root, "scratch")];
    const [panePath, scratchPath] = [join(cwd, nfd("메모.md")), join(scratch, "메모.md")];
    writeFiles(root, { [`pane/${nfd("메모.md")}`]: "pane", "scratch/메모.md": "scratch" });
    const distinguishes = !existsSync(join(cwd, "메모.md"));
    let calls = 0;
    const scratchFolder = async () => { calls += 1; return scratch; };
    expect(await find("메모.md", cwd, scratchFolder)).toMatchObject({ info: { path: distinguishes ? scratchPath : join(cwd, "메모.md") } });
    expect(calls).toBe(distinguishes ? 1 : 0);
    rmSync(scratchPath);
    clearFileCache();
    calls = 0;
    const found = await find("메모.md", cwd, scratchFolder);
    expect(found).toMatchObject({ info: { path: distinguishes ? panePath : join(cwd, "메모.md") } });
    expect(calls).toBe(distinguishes ? 1 : 0);
    expect(await find("메모.md", cwd)).toEqual(found);
  });
  it("refuses parent traversal outside the Claude scratch fallback folder", async () => {
    const root = temps.make();
    writeFiles(root, { "outside.txt": "outside", "session/.keep": "" });
    expect(await locateFileInFolder("../outside.txt", join(root, "session"))).toBeNull();
  });
  it("resolves an in-folder Claude scratch fallback link", async () => {
    const folder = temps.make();
    writeFiles(folder, { "scratchpad/notes.txt": "notes" });
    expect(await locateFileInFolder("scratchpad/notes.txt", folder)).toMatchObject({ info: { path: join(folder, "scratchpad/notes.txt") } });
  });
  it("refuses absolute paths and symlink escapes from the scratch fallback", async () => {
    const root = temps.make();
    const [folder, outside] = [join(root, "session"), join(root, "outside.txt")];
    writeFiles(root, { "outside.txt": "outside", "session/.keep": "" });
    symlinkSync(outside, join(folder, "linked.txt"));
    expect(await locateFileInFolder(outside, folder)).toBeNull();
    expect(await locateFileInFolder("linked.txt", folder)).toBeNull();
  });
  it("finds a bare name deeper in the pane's folder, and lists several of that name", async () => {
    const root = temps.make();
    writeFiles(root, { "docs/screenshots/demo.mp4": "x", "a/notes.md": "a", "b/notes.md": "b" });
    clearFileCache();
    expect(await locateFile("demo.mp4", root)).toMatchObject({ info: { path: join(root, "docs/screenshots/demo.mp4") } });
    expect(await locateFile("screenshots/demo.mp4", root)).toMatchObject({ info: { name: "demo.mp4" } });
    expect(await locateFile("notes.md", root)).toEqual({ candidates: [join(root, "a/notes.md"), join(root, "b/notes.md")] });
    expect(await locateFile("missing.txt", root)).toBeNull();
    expect(await locateFile("/nowhere/demo.mp4", root)).toBeNull();
  });
  it.each([
    ["finds a tracked file past an ignored folder too large to walk", "docs/design/11_two-version-design.md", "11_two-version-design.md", "a-data/\n"],
    ["finds an ignored file past an ignored folder too large to walk", "recordings/demo.mp4", "demo.mp4", "a-data/\nrecordings/\n"],
  ] as const)("%s", async (_name, rel, query, gitignore) => {
    const root = temps.make();
    bigFolder(root);
    writeFiles(root, { [rel]: "x", ".gitignore": gitignore });
    git("init", "-q", root);
    clearFileCache();
    expect(await locateFile(query, root)).toMatchObject({ info: { path: join(root, rel) } });
  });
  it("opens an explicitly named ignored paste", async () => {
    const root = temps.make();
    git("init", "-q", root);
    const rel = ".ovis/notes-20261021-120000-0123abcd.json";
    const path = join(root, rel);
    writeFiles(root, { ".ovis/.gitignore": "*\n", [rel]: '{"a":1}' });
    clearFileCache();
    git("-C", root, "check-ignore", "-q", path);
    for (const q of [path, rel]) expect(await locateFile(q, root)).toMatchObject({ info: { path } });
  });
  it.each([
    ["walks the subfolders of a folder holding thousands of files outside a repository", "", 1_500],
    ["finds a file past a folder too large to walk outside a repository", "a-data", 5_100],
  ] as const)("%s", async (_name, sub, count) => {
    const root = temps.make();
    bigFolder(root, sub, count);
    writeFiles(root, { "docs/notes.md": "notes" });
    clearFileCache();
    expect(await locateFile("notes.md", root)).toMatchObject({ info: { path: join(root, "docs/notes.md") } });
  });
});

describe("Claude scratch fallback served from what it opened in its folder (#2259)", () => {
  const temps = tempTracker("herdr-scratch-open-");
  beforeEach(trackDescriptors);
  afterEach(() => { descriptorsClosed(); clearFileCache(); temps.cleanup(); });

  const fixture = (name: string, inside: string | Uint8Array, outside = "OUTSIDE-SECRET") => {
    const root = temps.make();
    const [cwd, scratch] = [join(root, "pane"), join(root, "scratch")];
    mkdirSync(cwd);
    writeFiles(root, { [`scratch/${name}`]: inside, [name]: outside });
    return { cwd, scratch, swap: () => { unlinkSync(join(scratch, name)); symlinkSync(join(root, name), join(scratch, name)); } };
  };
  const fromScratch = async (name: string, cwd: string, scratch: string) => {
    const found = await fileView.findFile(name, cwd, async () => scratch);
    if (found === null || !("info" in found)) throw new Error("expected the scratch file");
    return found;
  };
  const scratchFile = async (name = "note.txt", inside: string | Uint8Array = "INSIDE", outside = "OUTSIDE-SECRET") => {
    const ctx = fixture(name, inside, outside);
    return { ...ctx, found: await fromScratch(name, ctx.cwd, ctx.scratch) };
  };
  const findInScratch = (q: string, cwd: string, scratch: string, check = (p: string) => p.startsWith(scratch)) => fileView.findFile(q, cwd, async () => scratch, check);
  const serveFound = (found: Awaited<ReturnType<typeof fromScratch>>, { download = false, render = false, req = null as Request | null } = {}) =>
    fileResponse(found.info, download, render, null, req, undefined, found.within ?? null);
  const expectBlocked = async (res: Response) => { expect(await res.text()).not.toContain("OUTSIDE-SECRET"); expect(res.status).toBe(404); };
  const bodiesCollected = async () => {
    for (let i = 0; live.size > 0; i += 1) {
      if (i === 50) throw new Error(`descriptors still open after ${i} collections: ${[...live].join(", ")}`);
      Bun.gc(true);
      await Promise.race([closing([...live][0]!), new Promise((r) => setImmediate(r))]);
    }
  };
  const withOnce = (answer: Response, run: (url: string) => Promise<void>) => {
    let slot: Response | null = answer;
    return withServe(() => { const sent = slot; slot = null; return sent ?? new Response(null, { status: 410 }); }, run);
  };
  const withBigScratch = async (name: string, content: Uint8Array, openFiles: number | undefined, run: (found: Awaited<ReturnType<typeof fromScratch>>) => Promise<void>) => {
    const { cwd, scratch } = fixture(name, content);
    pageFileHooks.fastDiskMs = 60_000;
    if (openFiles !== undefined) pageFileHooks.openFiles = openFiles;
    await (async () => { await run(await fromScratch(name, cwd, scratch)); })();
    await bodiesCollected();
  };
  const makeCell = () => { const c = new Int32Array(new SharedArrayBuffer(4)); c[0] = -1; return c; };
  const runCaptured = <T extends Parameters<typeof runFileTask>[0]>(build: (cell: Int32Array<SharedArrayBuffer>) => T) => {
    const cell = makeCell();
    let named = -1;
    pageFileHooks.afterAuthorize = () => { named = Atomics.load(cell, 0); };
    const result = runFileTask(build(cell));
    clearHooks("afterAuthorize");
    return { result, named, cell };
  };

  it.each([
    ["refuses a link swapped in after the file was found", false],
    ["refuses a link swapped in between the open's check and the open itself", true],
  ] as const)("%s", async (_name, duringOpen) => {
    const { swap, found } = await scratchFile();
    if (duringOpen) pageFileHooks.afterResolve = () => { delete pageFileHooks.afterResolve; swap(); };
    else swap();
    const swapped = await serveFound(found);
    if (duringOpen) expect(pageFileHooks.afterResolve).toBeUndefined();
    await expectBlocked(swapped);
  });

  it("describes the file only from what it opened in the folder", async () => {
    const { scratch, swap } = fixture("note.txt", "INSIDE");
    pageFileHooks.afterResolve = () => { delete pageFileHooks.afterResolve; swap(); };
    expect(await locateFileInFolder("note.txt", scratch)).toBeNull();
    expect(pageFileHooks.afterResolve).toBeUndefined();
  });

  it("renders a page only from what it opened in the folder", async () => {
    const { swap, found } = await scratchFile("page.html", "<p>INSIDE</p>", "<p>OUTSIDE-SECRET</p>");
    expect(await (await serveFound(found, { render: true })).text()).toContain("INSIDE");
    swap();
    await expectBlocked(await serveFound(found, { render: true }));
  });

  it("refuses a link swapped in before the viewer opens, by the path it was given, what it found", async () => {
    const { cwd, scratch, swap, found: stat } = await scratchFile();
    const byPath = await findInScratch(stat.info.path, cwd, scratch);
    expect(byPath).toMatchObject({ info: { path: stat.info.path }, within: realpathSync(scratch) });
    if (byPath === null || !("info" in byPath)) throw new Error("expected the scratch file");
    expect(await (await serveFound(byPath)).text()).toBe("INSIDE");
    swap();
    expect(await findInScratch(stat.info.path, cwd, scratch)).toBeNull();
    const outside = join(scratch, "..", "note.txt");
    expect(await findInScratch(outside, cwd, scratch, () => true)).toMatchObject({ info: { path: outside } });
  });

  it("finds a path in the folder only there, in any name form, never past it", async () => {
    for (const [stored, swapped] of [["NFD", "NFC"], ["NFC", "NFD"]] as const) {
      const name = "é.txt".normalize(stored);
      const { cwd, scratch } = fixture(name, "INSIDE");
      if (existsSync(join(scratch, name.normalize(swapped)))) return;
      const stat = await fromScratch(name, cwd, scratch);
      unlinkSync(join(scratch, name));
      symlinkSync(join(scratch, "..", name), join(scratch, name.normalize(swapped)));
      const byPath = await findInScratch(stat.info.path, cwd, scratch);
      if (byPath !== null && "info" in byPath) expect(await (await serveFound(byPath)).text()).not.toContain("OUTSIDE-SECRET");
      expect(byPath).toBeNull();
    }
  });

  it("finds a path given in full in the folder only where it points, never a file deeper whose path ends in it", async () => {
    const { cwd, scratch } = fixture("other.txt", "INSIDE");
    writeFiles(scratch, { "sub/a.txt": "DEEPER" });
    expect(await findInScratch(join(scratch, "a.txt"), cwd, scratch)).toBeNull();
    expect(await findInScratch("a.txt", cwd, scratch)).toMatchObject({ info: { path: join(scratch, "sub/a.txt") } });
  });

  it("keeps sending the file it opened when a link is swapped in while it is sent", async () => {
    for (const inside of ["INSIDE", "I".repeat(STREAM_CHUNK_BYTES + 1)]) {
      const { cwd, scratch, swap } = fixture("note.txt", inside);
      await (async () => {
        const found = await fromScratch("note.txt", cwd, scratch);
        const responses = await Promise.all([false, true].map((download) => serveFound(found, { download })));
        expect(responses.map((r) => r.status)).toEqual([200, 200]);
        swap();
        for (const r of responses) expect(await r.text()).toBe(inside);
      })();
    }
    await bodiesCollected();
  });

  it("sends a file larger than one read with its exact length, whole and by range", async () => {
    if (process.platform !== "linux") return;
    const [size, first, last] = [2 * STREAM_CHUNK_BYTES + 4096, 10, STREAM_CHUNK_BYTES + 5000];
    const bytes = makeBytes(size);
    await withBigScratch("big.bin", bytes, undefined, (found) =>
      withServe((req) => serveFound(found, { download: true, req }), async (url) => {
        const whole = await fetch(url);
        expect(whole.headers.get("content-length")).toBe(String(size));
        await expectBytes(whole, bytes);
        const part = await fetch(url, { headers: { range: `bytes=${first}-${last}` } });
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe(`bytes ${first}-${last}/${size}`);
        expect(part.headers.get("content-length")).toBe(String(last - first + 1));
        await expectBytes(part, bytes.subarray(first, last + 1));
      }));
  });

  it.each([
    ["keeps a large file's exact length while many answers let go of wait to be collected (#2286)", 524_288, 384, false, String(STREAM_CHUNK_BYTES + 4096)],
    ["holds no more such bodies than a quarter of this process's open files (#2286)", 1024, 256, true, null],
  ] as const)("%s", async (_name, openFiles, count, hold, expectedLength) => {
    if (process.platform !== "linux") return;
    const bytes = makeBytes(STREAM_CHUNK_BYTES + 4096);
    await withBigScratch("big.bin", bytes, openFiles, async (found) => {
      const held: Response[] = [];
      for (let at = 0; at < count; at += 1) { const res = await serveFound(found, { download: true }); if (hold) held.push(res); }
      await withOnce(await serveFound(found, { download: true }), async (url) => {
        const next = await fetch(url);
        if (hold) expect(held).toHaveLength(count);
        expect(next.headers.get("content-length")).toBe(expectedLength);
        await expectBytes(next, bytes);
      });
    });
  });

  it("answers a burst of ranges while many bodies are held without stopping the event loop for a collection (#2286)", async () => {
    if (process.platform !== "linux") return;
    const size = 4 * STREAM_CHUNK_BYTES;
    const [collect, forced] = [Bun.gc, [] as boolean[]];
    Bun.gc = (force?: boolean) => { forced.push(force === true); return collect(force); };
    try {
      await withBigScratch("video.mp4", Buffer.alloc(size, 7), 524_288, async (found) => {
        const held: Response[] = [];
        for (let at = 0; at < 384; at += 1) {
          const first = (at * STREAM_CHUNK_BYTES) % (size - STREAM_CHUNK_BYTES - 1);
          const answer = await serveFound(found, { req: rangeReq(`bytes=${first}-${first + STREAM_CHUNK_BYTES}`) });
          expect(answer.status).toBe(206);
          held.push(answer);
        }
        expect(forced.filter(Boolean)).toEqual([]);
        for (const answer of held) await answer.body?.cancel();
      });
    } finally { Bun.gc = collect; }
  });

  it("names the descriptor a file thread opens in the folder in its cell, and takes back one it refuses", async () => {
    const { swap, found } = await scratchFile();
    const kept = runCaptured((opened) => ({ op: "open", path: found.info.path, get: { range: null, ifRange: false }, opened, within: found.within }));
    expect(kept.named).toBeGreaterThanOrEqual(0);
    expect(kept.result).toMatchObject({ bytes: new TextEncoder().encode("INSIDE") });
    expect(Atomics.load(kept.cell, 0)).toBe(-1);
    const refused = makeCell();
    pageFileHooks.afterOpen = () => { delete pageFileHooks.afterOpen; swap(); };
    expect(runFileTask({ op: "open", path: found.info.path, get: { range: null, ifRange: false }, opened: refused, within: found.within })).toBeNull();
    expect(Atomics.load(refused, 0)).toBe(-1);
  });

  it("names the descriptor a file thread describes a file in the folder from in its cell, and takes it back", async () => {
    const { scratch } = fixture("note.txt", "INSIDE");
    const described = runCaptured((opened) => ({ op: "describe", path: join(scratch, "note.txt"), folder: scratch, opened }));
    expect(described.result).toMatchObject({ info: { size: 6 }, within: realpathSync(scratch) });
    expect(described.named).toBeGreaterThanOrEqual(0);
    expect(Atomics.load(described.cell, 0)).toBe(-1);
  });

  it("still serves the file in the folder whole, by range and to a HEAD", async () => {
    const { found } = await scratchFile("note.txt", "0123456789");
    const whole = await serveFound(found);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toStartWith("text/plain");
    expect(await whole.text()).toBe("0123456789");
    const range = await serveFound(found, { req: rangeReq("bytes=2-4") });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await range.text()).toBe("234");
    const head = await serveFound(found, { req: headReq() });
    expect(head.headers.get("content-length")).toBe("10");
    expect(head.body).toBeNull();
  });
});
