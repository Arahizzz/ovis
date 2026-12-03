import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleManifestSource } from "../server/remote-bundle.ts";
import { REMOTE_BUNDLE_VERSION } from "../shared/machines.ts";
import { gitRun, initGitRepo, tempTracker } from "./ci-workflow.test-helpers.ts";
import {
  BUNDLE_PLATFORMS, BUNDLE_WORKFLOW, bundleInput, bunPins, bundleProblems, check, DEPLOYED_FILE, type Get,
  manifestUrl, publishedProblems, releaseCheck, WORKER_SOURCES, workerFingerprint, workerProblems,
} from "./release-guards.ts";

const tracker = tempTracker("hwc-release-");
afterEach(tracker.cleanup);
const git = (dir: string, ...args: string[]) => gitRun(dir, args);

describe("bundleProblems", () => {
  it("passes valid states and reports stale, unpublished, or lowered bundle numbers", () => {
    expect(bundleProblems({ version: 27, published: [26, 27], changed: [], publishing: false })).toEqual([]);
    expect(bundleProblems({ version: 28, published: [26, 27], changed: null, publishing: false })).toEqual([]);
    expect(bundleProblems({ version: 27, published: [26, 27], changed: [], publishing: true })).toEqual([]);
    const [stale] = bundleProblems({ version: 27, published: [27], changed: ["server/index.ts"], publishing: false });
    expect(stale).toContain("server/index.ts");
    expect(stale).toContain("from 27 to 28");
    expect(bundleProblems({ version: 28, published: [27], changed: null, publishing: true })[0]).toContain("Push the tag remote-v28");
    expect(bundleProblems({ version: 26, published: [27], changed: [], publishing: false })[0]).toContain("raise it to 28");
  });

  it("counts what the bundle runs, not its tests, docs or fixtures", () => {
    expect(["server/index.ts", "shared/machines.ts", "integrations/gjc.ts", "bun.lock", "patches/x.patch", "scripts/build-remote-bundle.ts", "scripts/server-artifact.ts", "scripts/install-gjc-integration.ts", "scripts/install-pi-integration.ts", "integrations/pi-ask.ts", "scripts/pty-sidecar.ts", "crates/pty-sidecar/src/main.rs", "crates/pty-sidecar/Cargo.lock"].every(bundleInput)).toBe(true);
    expect(["server/index.test.ts", "integrations/gjc.test.ts", "scripts/install-gjc-integration.test.ts", "scripts/install-pi-integration.test.ts", "server/AGENTS.md", "server/fixtures/a.json", "src/App.tsx", "serverless.ts", "scripts/release-notes.ts", "crates/pty-sidecar/README.md"].some(bundleInput)).toBe(false);
  });
});

describe("publishedProblems", () => {
  const github = (files: Record<string, unknown>): Get => async (url, init) => {
    if (init.method === "HEAD") return new Response(null, { status: 200 });
    if (!(url in files)) return new Response("Not Found", { status: 404 });
    const file = files[url];
    if (typeof file === "number") return new Response("x", { status: 206, headers: { "content-range": `bytes 0-0/${file}` } });
    return new Response(typeof file === "string" ? file : JSON.stringify(file), { status: 200 });
  };
  const asset = (p: string) => `https://github.com/devswha/ovis/releases/download/remote-v39/herdr-web-ui-${p}.tgz`;
  const manifest = (version: string, platforms = BUNDLE_PLATFORMS) => ({ version, assets: Object.fromEntries(platforms.map((p) => [p, { url: asset(p), sha256: "a".repeat(64) }])) });
  const archives: Record<string, number> = Object.fromEntries(BUNDLE_PLATFORMS.map((p) => [asset(p), 214_845_782]));

  it("matches the manifest URL remote PCs download and the workflow's platform count", async () => {
    const directory = tracker.temp("bundles-");
    for (const p of BUNDLE_PLATFORMS) expect(await bundleManifestSource(p, { directory, manifest: "" })).toBe(manifestUrl(Number(REMOTE_BUNDLE_VERSION)));
    const published = /assert len\(result\['assets'\]\) == (\d+)/.exec(readFileSync(join(import.meta.dir, "..", BUNDLE_WORKFLOW), "utf8"))?.[1];
    expect(BUNDLE_PLATFORMS).toHaveLength(Number(published));
  });

  it("passes complete bundles and reports missing, wrong-version, oversized, non-JSON, empty, or failing manifests/archives", async () => {
    expect(await publishedProblems(39, github({ [manifestUrl(39)]: manifest("39"), ...archives }))).toEqual([]);
    const [unpub] = await publishedProblems(39, github(archives));
    expect(unpub).toContain("remote-v39 is tagged but not published");
    expect(unpub).toContain(`${manifestUrl(39)} answered 404`);
    expect((await publishedProblems(39, async () => { throw new Error("getaddrinfo ENOTFOUND github.com"); }))[0]).toContain("ENOTFOUND");

    const { [asset("win32-x64")]: _, ...partial } = archives;
    for (const [files, needle] of [
      [{ [manifestUrl(39)]: manifest("38"), ...archives }, 'names version "38"'],
      [{ [manifestUrl(39)]: null, ...archives }, "names version null"],
      [{ [manifestUrl(39)]: manifest("39", BUNDLE_PLATFORMS.slice(1)), ...archives }, "no bundle for linux-x64"],
      [{ [manifestUrl(39)]: manifest("39"), ...partial }, `${asset("win32-x64")} answered 404`],
      [{ [manifestUrl(39)]: manifest("39"), ...archives, [asset("linux-arm64")]: 0 }, `${asset("linux-arm64")} is empty`],
      [{ [manifestUrl(39)]: JSON.stringify({ ...manifest("39"), padding: "x".repeat(1024 * 1024) }), ...archives }, "is larger than remote PCs accept"],
      [{ [manifestUrl(39)]: "<html>", ...archives }, "is not JSON"],
    ] as [Record<string, unknown>, string][]) {
      expect((await publishedProblems(39, github(files)))[0]).toContain(needle);
    }
  });

  it("checks streaming archive bytes and undeclared vs zero content-length", async () => {
    const withArchive = (respond: () => Response): Get => async (url, init) =>
      url === manifestUrl(39) ? github({ [manifestUrl(39)]: manifest("39") })(url, init) : respond();
    const range = (body: () => ReadableStream<Uint8Array> | null) => () => new Response(body(), { status: 206, headers: { "content-range": "bytes 0-0/100" } });
    expect((await publishedProblems(39, withArchive(range(() => new ReadableStream({ pull(c) { c.error(new Error("connection reset")); } })))))[0]).toContain(`${asset("linux-x64")} failed before its first byte (connection reset)`);
    expect((await publishedProblems(39, withArchive(range(() => null))))[0]).toContain(`${asset("linux-x64")} is empty`);
    expect((await publishedProblems(39, withArchive(range(() => new ReadableStream({ start(c) { c.close(); } })))))[0]).toContain(`${asset("linux-x64")} is empty`);

    const whole = (headers: Record<string, string>) => withArchive(() => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }), { status: 200, headers }));
    expect((await whole({})(asset("linux-x64"), {})).headers.get("content-length")).toBeNull();
    expect(await publishedProblems(39, whole({}))).toEqual([]);
    expect((await publishedProblems(39, whole({ "content-length": "0" })))[0]).toContain(`${asset("linux-x64")} is empty`);
  });
});

describe("workerProblems", () => {
  it("passes the recorded deploy and tells how to deploy and record any other source", () => {
    const current = workerFingerprint(["worker", "schema"]);
    expect(workerProblems(current, current)).toEqual([]);
    expect(workerFingerprint(["worker", "schema\r\n"])).toBe(workerFingerprint(["worker", "schema\n"]));
    expect(workerProblems(workerFingerprint(["worker", "schema with attachLimit"]), current)[0]).toContain("bun scripts/release-guards.ts --worker-deployed");
    expect(workerProblems(current, undefined)).toHaveLength(1);
  });
});

describe("check", () => {
  function released(edit: Record<string, string>): string {
    const worker = { "telemetry/worker.ts": "worker", "shared/telemetry.ts": "schema" };
    const repo = initGitRepo(tracker.temp(), {
      "package.json": JSON.stringify({ version: "1.0.0", dependencies: { a: "1" } }),
      "herdr-plugin.toml": 'version = "1.0.0"\n',
      "CHANGELOG.md": "## [Unreleased]\n\n## [1.0.0]\n\n- Fixed.\n",
      "release-summaries.json": JSON.stringify({ "1.0.0": Object.fromEntries(["en", "ko", "ja", "zh"].map((l) => [l, { fixed: ["Fixed."] }])) }),
      ...worker,
      "shared/machines.ts": 'export const REMOTE_BUNDLE_VERSION = "1";\n',
      "server/index.ts": "a", "src/App.tsx": "a",
      [DEPLOYED_FILE]: JSON.stringify({ sha256: workerFingerprint(WORKER_SOURCES.map((p) => worker[p as keyof typeof worker])) }),
    }, "1.0.0");
    repo.git("tag", "v1.0.0");
    repo.git("tag", "remote-v1");
    repo.commit("next", edit);
    return repo.dir;
  }

  const releasePr = (dir: string) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.1.0", dependencies: { a: "1" } }));
    writeFileSync(join(dir, "herdr-plugin.toml"), 'version = "1.1.0"\n');
    writeFileSync(join(dir, "CHANGELOG.md"), "## [Unreleased]\n\n## [1.1.0]\n\n- New.\n\n## [1.0.0]\n\n- Fixed.\n");
    const summaries = JSON.parse(readFileSync(join(dir, "release-summaries.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, "release-summaries.json"), JSON.stringify({ ...summaries, "1.1.0": summaries["1.0.0"] }));
    git(dir, "commit", "-qam", "release");
  };

  it("ignores released trees, passes client-only release PRs, and fails server/dependency/bun/worker/notes drift", () => {
    expect(check(released({ "server/index.ts": "b", "telemetry/worker.ts": "new" }), false)).toEqual({ version: null, problems: [] });

    const clientDir = released({ "src/App.tsx": "b" });
    releasePr(clientDir);
    expect(check(clientDir, false)).toEqual({ version: "1.1.0", problems: [] });

    for (const edit of [{ "server/index.ts": "b" }, { "bun.lock": "new" }]) {
      const dir = released(edit);
      releasePr(dir);
      const { problems } = check(dir, false);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(Object.keys(edit)[0]!);
    }

    const depDir = released({ "server/index.ts": "b", "package.json": JSON.stringify({ version: "1.0.0", dependencies: { a: "2" } }) });
    releasePr(depDir);
    writeFileSync(join(depDir, "package.json"), JSON.stringify({ version: "1.1.0", dependencies: { a: "2" } }));
    git(depDir, "commit", "-qam", "deps");
    expect(check(depDir, false).problems[0]).toContain("package.json dependencies");

    const pin = (v: string) => `steps:\n  - uses: oven-sh/setup-bun@v2\n    with:\n      bun-version: ${v}\n`;
    const bunDir = released({ [BUNDLE_WORKFLOW]: pin("1.4.2") });
    git(bunDir, "tag", "-f", "remote-v1");
    writeFileSync(join(bunDir, BUNDLE_WORKFLOW), pin("1.5.0"));
    git(bunDir, "commit", "-qam", "bun");
    releasePr(bunDir);
    expect(check(bunDir, false).problems[0]).toContain(`${BUNDLE_WORKFLOW} bun-version`);

    const workerDir = released({ "telemetry/worker.ts": "worker with a new field" });
    releasePr(workerDir);
    const { problems } = check(workerDir, false);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("telemetry/worker.ts or shared/telemetry.ts changed");
    writeFileSync(join(workerDir, "release-summaries.json"), "{}");
    expect(check(workerDir, false).problems[0]).toContain("release-summaries.json must tell this version in: en, ko, ja, zh.");
  });

  it("handles raised bundles, tag/download verification, post-PR merges, and workflow bun pins", async () => {
    const dir = released({ "server/index.ts": "b", "shared/machines.ts": 'export const REMOTE_BUNDLE_VERSION = "2";\n' });
    releasePr(dir);
    expect(check(dir, false).problems).toEqual([]);
    expect(check(dir, true).problems[0]).toContain("remote-v2 is not published");

    const asked: string[] = [];
    const unpublished: Get = async (url) => { asked.push(url); return new Response("Not Found", { status: 404 }); };
    const untagged = await releaseCheck(dir, unpublished);
    expect(untagged.problems).toHaveLength(1);
    expect(untagged.problems[0]).toContain("Push the tag remote-v2");
    expect(asked).toEqual([]);

    git(dir, "tag", "remote-v2");
    expect(check(dir, true).problems).toEqual([]);
    const tagged = await releaseCheck(dir, unpublished);
    expect(tagged.version).toBe("1.1.0");
    expect(tagged.problems).toEqual([expect.stringContaining("remote-v2 is tagged but not published")]);
    expect(asked).toEqual([manifestUrl(2)]);

    const archive = (p: string) => `https://github.com/devswha/ovis/releases/download/remote-v2/herdr-web-ui-${p}.tgz`;
    const published: Get = async (url) => url === manifestUrl(2)
      ? Response.json({ version: "2", assets: Object.fromEntries(BUNDLE_PLATFORMS.map((p) => [p, { url: archive(p), sha256: "b".repeat(64) }])) })
      : BUNDLE_PLATFORMS.some((p) => url === archive(p)) ? new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/1000" } }) : new Response("Not Found", { status: 404 });
    expect(await releaseCheck(dir, published)).toEqual({ version: "1.1.0", problems: [] });

    expect(check(dir, false, "HEAD^1").version).toBe("1.1.0");
    writeFileSync(join(dir, "server/other.ts"), "c");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feature");
    expect(check(dir, false, "HEAD^1")).toEqual({ version: null, problems: [] });
    expect(check(dir, false, "0000000000000000000000000000000000000000").problems[0]).toContain("server/other.ts");
    expect(check(dir, true).problems[0]).toContain("from 2 to 3");

    const workflow = readFileSync(join(import.meta.dir, "..", BUNDLE_WORKFLOW), "utf8");
    const steps = Object.values(Bun.YAML.parse(workflow).jobs as Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>)
      .flatMap((j) => j.steps ?? []).filter((s) => /^(oven-sh\/setup-bun@|\.\/\.github\/actions\/setup-ci$)/.test(s.uses ?? ""));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((s) => s.with?.["bun-version"] === undefined).map((s) => s.uses)).toEqual([]);
    expect(bunPins(workflow).split(" ")).toHaveLength(steps.length);
  });
});
