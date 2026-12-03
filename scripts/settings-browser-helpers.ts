import type { BrowserContextOptions, Page } from "playwright-core";
import { JA } from "../src/lib/i18n.ja.ts";
import { KO } from "../src/lib/i18n.ko.ts";
import { ZH } from "../src/lib/i18n.zh.ts";
import type { BrowserPageOptions, BrowserPageSession } from "./browser-page.ts";
import { withDemoBrowser, type DemoBrowserOptions, type DemoBrowserSession } from "./demo-browser.ts";
import { sheetRisen } from "./settings-page.ts";
import { PAGES, SETTINGS } from "./settings-pages-harness.ts";

export type SettingsLanguage = "en" | "ko" | "ja" | "zh";

export const SETTINGS_LANGUAGES = ["en", "ko", "ja", "zh"] as const;

export const SETTINGS_WORDS: Record<SettingsLanguage, Record<string, string>> = {
  en: {},
  ko: KO,
  ja: JA,
  zh: ZH,
};

export function settingsLabel(language: SettingsLanguage): (name: string) => string {
  const strings = SETTINGS_WORDS[language];
  return (name: string): string => strings[name] ?? name;
}

/** A touch phone lists no Shortcuts page. */
export function visibleSettingsPages(phone: boolean): string[] {
  return phone ? PAGES.filter((name) => name !== "Shortcuts") : [...PAGES];
}

/** Waits until every Settings panel loading status ("Loading…", localized) clears. */
export async function waitSettingsLoaded(page: Page, language: SettingsLanguage = "en"): Promise<void> {
  const loading = settingsLabel(language)("Loading…");
  await page.waitForFunction(
    (text) => ![...document.querySelectorAll(".settings-body [role='status']")].some((node) => node.textContent?.trim() === text),
    loading,
  );
}

/** Waits for web fonts and two animation frames so Settings layout measurements are stable. */
export const waitSettingsSettled = (page: Page): Promise<void> =>
  page.evaluate(() => document.fonts.ready.then(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))));

/** Closes the Settings dialog in any supported language and waits for its history entry to unwind. */
export async function closeSettingsLocalized(page: Page, language: SettingsLanguage = "en"): Promise<void> {
  await sheetRisen(page);
  await page.getByRole("button", { name: settingsLabel(language)("Close settings"), exact: true }).click();
  await page.locator(".settings-dialog").waitFor({ state: "detached" });
  await page.waitForFunction(() => (history.state as Record<string, unknown> | null)?.["ovis:settings"] === undefined);
}

export interface SettingsDemoPageOptions extends Omit<BrowserPageOptions, "language" | "settings"> {
  readonly language?: SettingsLanguage;
  /** Extra settings merged on top of `SETTINGS` (or `false` to skip seeding `ovis:settings`). */
  readonly settings?: Record<string, unknown> | false;
  /** Optional query suffix appended to the page URL (e.g. `"?settings=appearance"`). */
  readonly query?: string;
  /** Wait for `.settings-dialog` sheet rise right after navigation. */
  readonly waitForSheet?: boolean;
}

export interface SettingsDemoPageSession extends BrowserPageSession {
  readonly label: (name: string) => string;
}

export async function openSettingsDemoPage<T>(
  session: Pick<DemoBrowserSession, "baseUrl" | "openPage">,
  options: SettingsDemoPageOptions,
  run: (pageSession: SettingsDemoPageSession) => Promise<T>,
): Promise<T> {
  const {
    language = "en",
    settings,
    query,
    waitForSheet = false,
    contextOptions,
    url,
    ...rest
  } = options;
  const mergedContext: BrowserContextOptions = {
    locale: language,
    ...contextOptions,
  };
  const resolvedUrl = url !== undefined ? url : query !== undefined ? `${session.baseUrl}${query}` : session.baseUrl;
  return session.openPage(
    {
      ...rest,
      url: resolvedUrl,
      contextOptions: mergedContext,
      settings: settings === false ? false : { ...SETTINGS, language, ...(settings ?? {}) },
    },
    async (pageSession) => {
      if (waitForSheet) await sheetRisen(pageSession.page);
      return run({ ...pageSession, label: settingsLabel(language) });
    },
  );
}

export type SettingsDemoBrowserOptions = DemoBrowserOptions;

export interface SettingsDemoBrowserSession extends DemoBrowserSession {
  openSettingsSession<T>(
    options: SettingsDemoPageOptions,
    run: (pageSession: SettingsDemoPageSession) => Promise<T>,
  ): Promise<T>;
}

export async function withSettingsDemoBrowser<T>(
  options: SettingsDemoBrowserOptions,
  run: (session: SettingsDemoBrowserSession) => Promise<T>,
): Promise<T> {
  return withDemoBrowser(
    options,
    (session) =>
      run({
        ...session,
        openSettingsSession: (pageOptions, fn) => openSettingsDemoPage(session, pageOptions, fn),
      }),
  );
}
