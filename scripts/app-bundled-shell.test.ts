import { describe, expect, it, mock } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { appShell, carried, indexAssets, packShell, provenanceOf, releaseTag, SHELL_ASSETS, shellSource, unpackRelease } from "../app/scripts/bundled-shell.ts";
import { writeNativeOrigin } from "../app/scripts/hosted-origin.ts";
import { FILES_CACHE as CLIENT_FILES_CACHE } from "../src/lib/shellMode.ts";
import { RENDER_PATH } from "../shared/render-host.ts";
import { shellPoliciesOf } from "../shared/web-policy.ts";
import { sha256File, withTempDir, writeTarGz, writeTree } from "./install.test-helpers.ts";
import { SHELL_META, shellHeaders, shellPolicies } from "./shell-build.ts";

describe("shell source, origin files, and policies", () => {
  it("resolves OVIS_APP_SHELL defaults and writes native origin files only when non-default", () => {
    for (const [shell, origin, want] of [
      [undefined, null, "bundled"], ["", null, "bundled"],
      [undefined, "https://relay-0510.ovis-app.pages.dev", "hosted"],
      ["bundled", "https://relay-0510.ovis-app.pages.dev", "bundled"], ["hosted", null, "hosted"],
    ] as const) expect(appShell(shell, origin)).toBe(want);
    for (const bad of ["Bundled", "network", "1"]) expect(() => appShell(bad, null)).toThrow("OVIS_APP_SHELL must be bundled or hosted");

    withTempDir("app-shell-origin-", (dir) => {
      mkdirSync(join(dir, "android/app"), { recursive: true });
      mkdirSync(join(dir, "ios"), { recursive: true });
      const android = join(dir, "android/app/hosted-origin.properties"), ios = join(dir, "ios/hosted-origin.generated.xcconfig");
      writeNativeOrigin(dir, null, "hosted", "hosted");
      expect([readFileSync(android, "utf8"), readFileSync(ios, "utf8")]).toEqual(["appShell=hosted\n", "OVIS_APP_SHELL = hosted\n"]);
      writeNativeOrigin(dir, "https://relay-0510.ovis-app.pages.dev", "bundled", "hosted");
      expect(readFileSync(android, "utf8")).toBe("appOrigin=https://relay-0510.ovis-app.pages.dev\nappHome=bundled\nappShell=hosted\n");
      expect(readFileSync(ios, "utf8")).toBe("OVIS_APP_ORIGIN = https:/$()/relay-0510.ovis-app.pages.dev\nOVIS_APP_HOME = bundled\nOVIS_APP_SHELL = hosted\n");
      writeNativeOrigin(dir, null, "hosted", "bundled");
      expect([existsSync(android), existsSync(ios)]).toEqual([false, false]);
    });
  });

  it("round-trips shell policies through _headers and rejects missing rules", () => {
    expect(shellPoliciesOf(shellHeaders())).toEqual(shellPolicies());
    expect(shellPolicies().render).toContain("sandbox allow-scripts");
    expect(shellPolicies().page).not.toBe(shellPolicies().render);
    const headers = shellHeaders();
    expect(() => shellPoliciesOf(headers.replace(/^\/\*$/m, "/elsewhere"))).toThrow("no one Content-Security-Policy for /*");
    expect(() => shellPoliciesOf(headers.replace("  ! Content-Security-Policy\n", ""))).toThrow(`gives ${RENDER_PATH} no policy of its own`);
    expect(() => shellPoliciesOf("")).toThrow();
  });
});

describe("packing and unpacking a dist-shell", () => {
  const makeDist = (dir: string) => {
    const from = join(dir, "dist");
    writeTree(from, {
      "index.html": `<!doctype html><html><head>\n    ${SHELL_META}\n<script type="module" src="/assets/index-0123456789.js"></script></head></html>`,
      "render.html": "<!doctype html>", "manifest.webmanifest": "{}", "sw.js": "// worker",
      "build.json": JSON.stringify({ revision: "abc123", dirty: false }), "_headers": shellHeaders(), "_redirects": "/s/* /index.html 200\n",
      "assets/index-0123456789.js": "export {};", "assets/index-0123456789.js.gz": "gz", "assets/index-0123456789.css.br": "br",
      ".well-known/assetlinks.json": "[]", "icons/icon-192.png": "png",
    });
    return from;
  };

  it("packs app assets, excludes web-host/compressed files, writes provenance/policies, and enforces size/completeness checks", () => withTempDir("app-shell-pack-", (dir) => {
    for (const p of ["a.js.gz", "assets/b.css.br", "_headers", "_redirects", ".well-known", ".well-known/assetlinks.json"]) expect(carried(p)).toBe(false);
    for (const p of ["index.html", "assets/a.js", "assets/_headers.js", "s/_redirects", "well-known.txt"]) expect(carried(p)).toBe(true);

    const from = makeDist(dir), assets = join(dir, "assets-out");
    mkdirSync(assets);
    writeFileSync(join(assets, "stale-left-over"), "from an earlier run");
    const packed = packShell(from, assets, { source: "checkout" }, { floor: 0 });
    expect(existsSync(join(assets, "stale-left-over"))).toBe(false);
    expect(JSON.parse(readFileSync(join(assets, "shell-provenance.json"), "utf8"))).toEqual({ source: "checkout", revision: "abc123", dirty: false });
    const shell = readdirSync(join(assets, "shell"), { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(assets, "shell", f)).isFile()).map((f) => f.split(sep).join("/")).sort();
    expect(shell).toEqual(["assets/index-0123456789.js", "build.json", "icons/icon-192.png", "index.html", "manifest.webmanifest", "render.html", "sw.js"]);
    expect(packed.files).toBe(7);
    expect(JSON.parse(readFileSync(join(assets, "shell-policy.json"), "utf8"))).toEqual(shellPolicies());

    const fresh = join(dir, "bundled-shell"), checkout = { source: "checkout" } as const;
    expect(() => packShell(from, fresh, checkout, { budget: 64, floor: 0 })).toThrow(/over its 0 MB budget \(SHELL_BUDGET_BYTES; it was 31 MB on 2026-11-24\)\. Largest: /);
    expect(() => packShell(from, fresh, checkout, { floor: 1024 * 1024 })).toThrow(/under its 1 MB floor \(SHELL_FLOOR_BYTES/);
    expect(() => packShell(from, fresh, checkout)).toThrow(/under its 14 MB floor/);
    expect(existsSync(fresh)).toBe(false);
    rmSync(join(from, "assets/index-0123456789.js"));
    expect(() => packShell(from, fresh, checkout, { floor: 0 })).toThrow("is missing files its index.html starts with (assets/index-0123456789.js): a partial copy would open blank");
    writeFileSync(join(from, "index.html"), "<!doctype html><html><head></head></html>");
    expect(() => packShell(from, fresh, checkout, { floor: 0 })).toThrow(`is not the shell's: it lacks ${SHELL_META}`);
    rmSync(join(from, "_headers"));
    expect(() => packShell(from, fresh, checkout, { floor: 0 })).toThrow("is not a dist-shell: it holds no _headers");
    expect(existsSync(fresh)).toBe(false);
  }));

  it("validates shellSource, releaseTag, indexAssets, and release archive SHA-256 and symlinks", () => {
    const sum = "a".repeat(64);
    expect(shellSource({})).toEqual({ kind: "checkout" });
    expect(shellSource({ OVIS_APP_SHELL_DIR: "/x" })).toEqual({ kind: "folder", dir: "/x" });
    expect(shellSource({ OVIS_APP_SHELL_ARCHIVE: "/a.tar.gz", OVIS_APP_SHELL_SHA256: sum.toUpperCase(), OVIS_APP_SHELL_TAG: "v0.5.10" })).toEqual({ kind: "release", archive: "/a.tar.gz", sha256: sum, tag: "v0.5.10" });
    for (const [env, err] of [
      [{ OVIS_APP_SHELL_ARCHIVE: "/a.tar.gz", OVIS_APP_SHELL_DIR: "/x", OVIS_APP_SHELL_SHA256: sum, OVIS_APP_SHELL_TAG: "v1.0.0" }, "name two shells"],
      [{ OVIS_APP_SHELL_ARCHIVE: "/a.tar.gz", OVIS_APP_SHELL_TAG: "v1.0.0" }, "together"],
      [{ OVIS_APP_SHELL_SHA256: sum }, "together"],
      [{ OVIS_APP_SHELL_ARCHIVE: "/a.tar.gz", OVIS_APP_SHELL_SHA256: sum }, "OVIS_APP_SHELL_TAG must be the release's tag"],
    ] as const) expect(() => shellSource(env)).toThrow(err);
    expect(provenanceOf({ kind: "release", archive: "/a", sha256: sum, tag: "v1.2.3" })).toEqual({ source: "release", tag: "v1.2.3", sha256: sum });
    expect(provenanceOf({ kind: "folder", dir: "/x" })).toEqual({ source: "folder" });
    for (const tag of ["v0.5.10", "v0.6.0-beta.2"]) expect(releaseTag(tag)).toBe(tag);
    for (const tag of [undefined, "0.5.10", "main", "v1", "v1.2.3 ; x"]) expect(() => releaseTag(tag)).toThrow();
    expect(indexAssets('<script type="module" crossorigin src="/assets/index-a.js"></script><link rel="modulepreload" href="/assets/b.js"><link rel="stylesheet" href="/assets/c.css"><link rel="icon" href="/favicon.png"><script src="/assets/index-a.js"></script>')).toEqual(["assets/index-a.js", "assets/b.js", "assets/c.css"]);

    withTempDir("app-shell-release-", (dir) => {
      const content = join(dir, "content"), archive = join(dir, "dist-shell.tar.gz");
      writeTree(content, { "index.html": "shell", "assets/a.js": "1" });
      writeTarGz(archive, content);
      expect(() => unpackRelease(archive, "0".repeat(64), join(dir, "wrong"))).toThrow(`not the release's ${"0".repeat(64)}`);
      expect(existsSync(join(dir, "wrong"))).toBe(false);
      expect(() => unpackRelease(archive, "short", join(dir, "short"))).toThrow("must be the archive's SHA-256");
      unpackRelease(archive, sha256File(archive), join(dir, "out"));
      expect(readFileSync(join(dir, "out", "assets", "a.js"), "utf8")).toBe("1");
      expect(Bun.spawnSync(["ln", "-s", "/etc/hostname", join(content, "assets", "link.js")]).exitCode).toBe(0);
      const linked = join(dir, "linked.tar.gz");
      writeTarGz(linked, content);
      expect(() => unpackRelease(linked, sha256File(linked), join(dir, "linked"))).toThrow("holds something other than files and folders");
    });
  });
});

const app = join(import.meta.dir, "../app");
const java = readFileSync(join(app, "android/app/src/main/java/sh/ovis/app/BundledShell.java"), "utf8");
const gradle = readFileSync(join(app, "android/app/build.gradle"), "utf8");

function javaString(name: string, known: Record<string, string> = {}): string {
  const start = java.indexOf(`static final String ${name} =`);
  if (start < 0) throw new Error(`BundledShell.java declares no ${name}`);
  let at = java.indexOf("=", start) + 1, value = "";
  for (;;) {
    while (/\s|\+/.test(java[at]!)) at++;
    if (java[at] === ";") return value;
    if (java[at] === '"') {
      let end = at + 1;
      while (java[end] !== '"') end += java[end] === "\\" ? 2 : 1;
      value += JSON.parse(java.slice(at, end + 1));
      at = end + 1;
      continue;
    }
    const id = /^[A-Z_]+/.exec(java.slice(at))?.[0];
    if (!id || !(id in known)) throw new Error(`${name} joins something this test does not know at: ${java.slice(at, at + 40)}`);
    value += known[id];
    at += id.length;
  }
}

const BOOT_PATH = javaString("BOOT_PATH");
const FILES_CACHE = javaString("FILES_CACHE");
const BOOT_JS = javaString("BOOT_JS", { BOOT_PATH, FILES_CACHE });
const RETIRING_WORKER = javaString("RETIRING_WORKER", { FILES_CACHE });

describe("Android build, boot page, and retiring worker", () => {
  it("keeps Android Gradle bundling, provenance checks, and Java constants aligned", () => {
    for (const needle of [
      'getProperty("appShell", "bundled") != "hosted"', 'buildConfigField "boolean", "SHELL_BUNDLED", "${shellBundled}"',
      `main.assets.srcDirs += ['../../${SHELL_ASSETS}']`, '(task.name ==~ /(assemble|bundle|install|package|sign)Release(Bundle)?/ && android.defaultConfig.applicationId == "sh.ovis.app")',
      'new File(shellAssets, "shell-provenance.json")', 'provenance.source != "release"', 'provenance.sha256 ==~ /[0-9a-f]{64}/',
      "lacks files its index.html starts with", 'render.startsWith("sandbox allow-scripts")',
    ]) expect(gradle).toContain(needle);
    const bundles = /task\.name ==~ \/(.+?)\/ \|\|/.exec(gradle)?.[1];
    expect(bundles).toBe("bundle([A-Z][a-z]*)?|(package|sign)[A-Z][a-z]*Bundle");
    const appBundle = new RegExp(`^(?:${bundles})$`);
    for (const t of ["bundle", "bundleDebug", "bundleRelease", "bundlePreview", "packageDebugBundle", "signDebugBundle", "packageReleaseBundle", "signReleaseBundle"]) expect(appBundle.test(t)).toBe(true);
    for (const t of ["assembleDebug", "installDebug", "packageDebug", "bundleDebugResources", "bundleDebugClassesToRuntimeJar", "bundleReleaseClassesToCompileJar", "testDebugUnitTest"]) expect(appBundle.test(t)).toBe(false);
    expect([javaString("DIR"), javaString("POLICY"), BOOT_PATH, BOOT_PATH.startsWith("/s/"), FILES_CACHE]).toEqual(["shell", "shell-policy.json", "/_ovis/boot", false, CLIENT_FILES_CACHE]);
    expect(readFileSync(join(import.meta.dir, "../public/sw.js"), "utf8")).toContain(`const FILES = "${CLIENT_FILES_CACHE}";`);
  });

  async function boot(hash: string, { workers = [true, true], names = ["ovis-v4-sheep-abc", FILES_CACHE], hang = false, fail = false, failFirst = 0 } = {}) {
    const replaced: string[] = [], posted: string[] = [], deleted: string[] = [], unregistered: number[] = [];
    const location = { hash, origin: "https://app.ovis.sh", replace: (to: string) => replaced.push(to) };
    const navigator = { serviceWorker: { getRegistrations: () => hang ? new Promise(() => {}) : fail || failFirst-- > 0 ? Promise.reject(new Error("no")) : Promise.resolve(workers.map((r, i) => ({ unregister: async () => { unregistered.push(i); return r; } }))) } };
    const caches = { keys: async () => names, delete: async (n: string) => { deleted.push(n); return true; } };
    const OvisBoot = { postMessage: (m: string) => posted.push(m) };
    new Function("location", "navigator", "caches", "window", "OvisBoot", "setTimeout", BOOT_JS)(location, navigator, caches, { OvisBoot }, OvisBoot, (done: () => void) => { if (hang) done(); });
    for (let turn = 0; turn < 200 && replaced.length === 0; turn++) await Promise.resolve();
    return { replaced, posted, deleted, unregistered };
  }
  const enc = (s: string) => `#${encodeURIComponent(s)}`;

  it("cleans workers and caches, keeps navigation on its own origin, retries once, and refuses PC routes after double failure", async () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(await boot(enc(`/s/${id}/#offer=x`))).toEqual({ unregistered: [0, 1], deleted: ["ovis-v4-sheep-abc"], posted: ["cleaned"], replaced: [`https://app.ovis.sh/s/${id}/#offer=x`] });
    expect((await boot(enc("/#pcs"))).replaced).toEqual(["https://app.ovis.sh/#pcs"]);
    expect((await boot("")).replaced).toEqual(["https://app.ovis.sh/"]);
    for (const target of ["https://evil.example/", "//evil.example/x", "/\\evil.example/", "javascript:alert(1)", "http://app.ovis.sh/"]) expect((await boot(enc(target))).replaced).toEqual(["https://app.ovis.sh/"]);
    expect((await boot("#%E0%A4%A")).replaced).toEqual(["https://app.ovis.sh/"]);
    for (const target of ["https://app.ovis.sh//evil.example/x", "/.//evil.example/x", "/s/..//evil.example/x"]) {
      const [went] = (await boot(enc(target))).replaced;
      expect([new URL(went ?? "").origin, went]).toEqual(["https://app.ovis.sh", "https://app.ovis.sh//evil.example/x"]);
    }
    expect(await boot(enc("/s/abc/"), { failFirst: 1 })).toMatchObject({ posted: ["cleaned"], replaced: ["https://app.ovis.sh/s/abc/"] });
    for (const opts of [{ workers: [true, false] }, { fail: true }, { hang: true }]) {
      expect(await boot(enc("/s/abc/#pane=x"), opts)).toMatchObject({ posted: [], deleted: [], replaced: ["https://app.ovis.sh/"] });
      expect((await boot(enc("/#pcs"), opts)).replaced).toEqual(["https://app.ovis.sh/#pcs"]);
    }
  });

  it("retiring worker skips waiting, unregisters itself, and deletes non-file caches", async () => {
    const listeners: Record<string, (e: unknown) => void> = {}, skipWaiting = mock(() => Promise.resolve()), unregister = mock(() => Promise.resolve(true)), deleted: string[] = [];
    const self = { addEventListener: (t: string, l: (e: unknown) => void) => { listeners[t] = l; }, skipWaiting, registration: { unregister } };
    const caches = { keys: async () => ["ovis-v4-sheep-abc", FILES_CACHE, "ovis-v3"], delete: async (n: string) => { deleted.push(n); return true; } };
    new Function("self", "caches", RETIRING_WORKER)(self, caches);
    expect(Object.keys(listeners).sort()).toEqual(["activate", "install"]);
    listeners["install"]!({});
    expect(skipWaiting).toHaveBeenCalledTimes(1);
    let done: Promise<unknown> = Promise.resolve();
    listeners["activate"]!({ waitUntil: (w: Promise<unknown>) => { done = w; } });
    await done;
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deleted).toEqual(["ovis-v4-sheep-abc", "ovis-v3"]);
  });
});
