import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page, PageScreenshotOptions } from "playwright-core";
import { ensureEvidenceDir, launchBrowser, saveEvidence, withBrowserPage, type BrowserPageOptions, type BrowserPageSession } from "./browser-page.ts";
import { buildDemoApp, buildDevelopmentDemoApp } from "./demo-build.ts";
import { DEMO_PREFIX, serveDemo, type ServeDemoOptions } from "./demo-server.ts";

export interface DemoBrowserOptions {
  /** Temporary directory prefix under `os.tmpdir()`. */
  readonly tempPrefix: string;
  /** URL path prefix served by `serveDemo` (default: `DEMO_PREFIX`). */
  readonly prefix?: string;
  /** Optional HTML/script snippet injected directly before `./demo-transport.js`. */
  readonly beforeTransport?: string;
  /** Use React's development build (`buildDevelopmentDemoApp`) instead of the shared production build. */
  readonly development?: boolean;
  /** Optional callback to modify the built `index.html` after injecting `./demo-transport.js`. */
  readonly transformIndex?: (html: string) => string;
  /** Optional hook to mutate files inside `app` before serving. */
  readonly prepareApp?: (app: string) => void | Promise<void>;
  /** Extra options forwarded to `serveDemo` (e.g. `extraRoots`, `headers`, `handle`, `transform`). */
  readonly serveOptions?: Omit<ServeDemoOptions, "prefix"> | ((app: string) => Omit<ServeDemoOptions, "prefix">);
  /** Chromium launch args (default: `["--no-sandbox"]`). */
  readonly args?: string[];
}

export interface DemoBrowserSession {
  readonly app: string;
  readonly browser: Browser;
  readonly origin: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly evidence: string | null;
  openPage<T>(options: BrowserPageOptions, run: (session: BrowserPageSession) => Promise<T>): Promise<T>;
  shot(target: Page | Locator, filename: string, options?: Omit<PageScreenshotOptions, "path">): Promise<void>;
}

/**
 * Builds the disposable demo app, injects `./demo-transport.js`, serves it over loopback via
 * `serveDemo`, launches headless Chromium with `chromePath()`, and tears everything down in
 * `finally` (browser, static listener, temp dir). Creates `UI_EVIDENCE_DIR` when non-empty.
 */
export async function withDemoBrowser<T>(
  options: DemoBrowserOptions,
  run: (session: DemoBrowserSession) => Promise<T>,
): Promise<T> {
  const { tempPrefix, prefix = DEMO_PREFIX, beforeTransport = "", development = false, transformIndex, prepareApp, serveOptions, args = ["--no-sandbox"] } = options;
  const app = mkdtempSync(join(tmpdir(), tempPrefix));
  const evidence = ensureEvidenceDir();
  try {
    if (development) await buildDevelopmentDemoApp(app);
    else await buildDemoApp(app);
    const index = join(app, "index.html");
    const html = readFileSync(index, "utf8");
    assert.match(html, /<script type="module"/);
    let patched = html.replace(/<script type="module"/, () => `${beforeTransport}<script src="./demo-transport.js"></script>\n    <script type="module"`);
    if (transformIndex) patched = transformIndex(patched);
    writeFileSync(index, patched);
    if (prepareApp) await prepareApp(app);
    const extraServe = typeof serveOptions === "function" ? serveOptions(app) : (serveOptions ?? {});
    const listener = serveDemo(app, { ...extraServe, prefix });
    try {
      const browser = await launchBrowser(args);
      try {
        const port = listener.port!;
        const origin = `http://127.0.0.1:${port}`;
        const baseUrl = `${origin}${prefix}`;
        const openPage: DemoBrowserSession["openPage"] = (pageOptions, fn) =>
          withBrowserPage(browser, { url: baseUrl, ...pageOptions }, fn);
        const shot: DemoBrowserSession["shot"] = (target, filename, shotOptions) =>
          saveEvidence(target, evidence, filename, shotOptions);
        return await run({ app, browser, origin, baseUrl, port, evidence, openPage, shot });
      } finally {
        await browser.close();
      }
    } finally {
      listener.stop(true);
    }
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
}
