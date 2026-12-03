import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import type { BrowserPageOptions, BrowserPageSession } from "./browser-page.ts";
import { withDemoBrowser, type DemoBrowserOptions, type DemoBrowserSession } from "./demo-browser.ts";

export interface OpenDrawerOptions {
  /** Use `.tap()` instead of `.click()`. */
  readonly touch?: boolean;
  /** Wait for `.sidebar.is-open` to finish sliding into view (`left >= -0.5`). */
  readonly waitSlide?: boolean;
  /** Localized accessible name of the drawer toggle button (default: `"Open workspace list"`). */
  readonly buttonName?: string;
  /** Use `.drawer-toggle` selector instead of the accessible button name. */
  readonly useToggleSelector?: boolean;
}

/** Opens the mobile sidebar drawer and optionally waits for `.sidebar.is-open` / slide completion. */
export async function openSidebarDrawer(page: Page, options: OpenDrawerOptions = {}): Promise<void> {
  const { touch = false, waitSlide = false, buttonName = "Open workspace list", useToggleSelector = false } = options;
  const toggle = useToggleSelector
    ? page.locator(".drawer-toggle")
    : page.getByRole("button", { name: buttonName, exact: true });
  await pressTarget(toggle, touch);
  if (waitSlide) {
    await page.waitForFunction(() => (document.querySelector(".sidebar.is-open")?.getBoundingClientRect().left ?? -1) >= -0.5);
  }
}

/** Presses a locator with `.tap()` on touch scenarios and `.click()` on pointer scenarios. */
export async function pressTarget(locator: Locator, touch: boolean): Promise<void> {
  if (touch) await locator.tap();
  else await locator.click();
}

/** Waits `count` animation frames (default 2) so layout/styles have settled. */
export async function waitFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate((n) => new Promise<void>((resolve) => {
    const step = (remaining: number) => {
      if (remaining <= 0) resolve();
      else requestAnimationFrame(() => step(remaining - 1));
    };
    step(n);
  }), count);
}

export interface SidebarPageOptions extends Omit<BrowserPageOptions, "url"> {
  /** Override the full URL (or pass `undefined` to skip automatic `page.goto`). */
  readonly url?: string | null;
  /** Convenience query for `?pane=<pane>`. */
  readonly pane?: string;
  /** Convenience query suffix appended to `baseUrl` (e.g. `"?pane=..."`). */
  readonly query?: string;
  /** Wait for a selector to be attached after navigation (default: none). */
  readonly waitForAttached?: string;
  /** Open the mobile drawer right after navigation (when `true` or options object). */
  readonly openDrawer?: boolean | OpenDrawerOptions;
}

export interface SidebarDemoBrowserOptions extends DemoBrowserOptions {
  /**
   * Relative fixture scripts written into `app` and loaded immediately after `./demo-transport.js`.
   * Keys are filenames (e.g. `"two-pcs.js"`) and values are JS source strings.
   */
  readonly fixtureScripts?: Readonly<Record<string, string>>;
}

export interface SidebarDemoBrowserSession extends DemoBrowserSession {
  openSidebarPage<T>(
    options: SidebarPageOptions,
    run: (session: BrowserPageSession) => Promise<T>,
  ): Promise<T>;
}

export async function openSidebarDemoPage<T>(
  session: Pick<DemoBrowserSession, "baseUrl" | "openPage">,
  options: SidebarPageOptions,
  run: (pageSession: BrowserPageSession) => Promise<T>,
): Promise<T> {
  const { url, pane, query, waitForAttached, openDrawer, ...rest } = options;
  const resolvedUrl = url === null
    ? undefined
    : url !== undefined
      ? url
      : pane !== undefined
        ? `${session.baseUrl}?pane=${encodeURIComponent(pane)}`
        : query !== undefined
          ? `${session.baseUrl}${query}`
          : session.baseUrl;
  return session.openPage(
    {
      ...rest,
      url: resolvedUrl,
    },
    async (pageSession) => {
      if (waitForAttached !== undefined) {
        await pageSession.page.locator(waitForAttached).first().waitFor({ state: "attached" });
      }
      if (openDrawer) {
        await openSidebarDrawer(pageSession.page, openDrawer === true ? {} : openDrawer);
      }
      return run(pageSession);
    },
  );
}

export async function withSidebarDemoBrowser<T>(
  options: SidebarDemoBrowserOptions,
  run: (session: SidebarDemoBrowserSession) => Promise<T>,
): Promise<T> {
  const { fixtureScripts, afterTransport = "", prepareApp, ...rest } = options;
  const scriptTags = fixtureScripts
    ? Object.keys(fixtureScripts).map((name) => `\n    <script src="./${name}"></script>`).join("")
    : "";
  return withDemoBrowser(
    {
      ...rest,
      afterTransport: `${afterTransport}${scriptTags}`,
      prepareApp: async (app) => {
        if (fixtureScripts) {
          for (const [name, content] of Object.entries(fixtureScripts)) {
            writeFileSync(join(app, name), content);
          }
        }
        if (prepareApp) await prepareApp(app);
      },
    },
    (session) =>
      run({
        ...session,
        openSidebarPage: (pageOptions, fn) => openSidebarDemoPage(session, pageOptions, fn),
      }),
  );
}
