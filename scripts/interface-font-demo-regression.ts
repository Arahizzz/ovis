import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import panes from "../site/demo/fixtures/panes.json";
import { withDemoBrowser } from "./demo-browser.ts";

// All files and HTTP traffic stay in this disposable, loopback-only app; no herdr session is opened.
const repo = join(import.meta.dir, "..");
const BUILT_IN = readFileSync(join(repo, "src/styles.css"), "utf8").match(/--font-ui:\s*([^;]+);/)![1]!.trim();

const token = (page: Page): Promise<string> => page.evaluate(() => document.documentElement.style.getPropertyValue("--font-ui"));
const fontOf = (page: Page, selector: string): Promise<string> => page.locator(selector).first().evaluate((node) => getComputedStyle(node).fontFamily);
const stored = (page: Page): Promise<unknown> => page.evaluate(() => {
  const raw = localStorage.getItem("ovis:ui-font");
  return { own: raw === null ? null : JSON.parse(raw), inMain: "uiFontFamily" in JSON.parse(localStorage.getItem("ovis:settings") ?? "{}") };
});

await withDemoBrowser({ tempPrefix: "herdr-interface-font-demo-" }, async ({ baseUrl, openPage, shot }) => {
  const open = <T>(width: number, settings: Record<string, unknown>, query: string, run: (page: Page) => Promise<T>, uiFont = ""): Promise<T> =>
    openPage({
      width,
      language: "en",
      settings,
      preserveSettings: true,
      beforeGoto: uiFont ? async (_page, context) => {
        await context.addInitScript((font) => {
          if (localStorage.getItem("ovis:ui-font") === null) localStorage.setItem("ovis:ui-font", JSON.stringify(font));
        }, uiFont);
      } : undefined,
      url: `${baseUrl}?pane=${encodeURIComponent(panes.web)}${query}`,
      checkErrors: true,
    }, async ({ page }) => {
      await page.locator(".conn-live").waitFor({ state: "attached" });
      return run(page);
    });

  for (const width of [390, 1440]) {
    await open(width, {}, "&settings=appearance&section=typography", async (page) => {
      const dialog = page.locator(".settings-dialog");
      const select = dialog.getByLabel("Interface font", { exact: true });
      await select.waitFor();
      assert.equal(await select.inputValue(), "default", "nothing is chosen until the user picks");
      assert.equal(await token(page), "", "Default leaves --font-ui to the stylesheet");
      const monoBefore = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim());

      await select.selectOption("system");
      assert.equal(await token(page), "system-ui, sans-serif", "System is the device's own stack, with no Pretendard behind it");
      assert.equal(await fontOf(page, "body"), "system-ui, sans-serif", "the interface is set in it");
      assert.equal(await fontOf(page, ".settings-label"), "system-ui, sans-serif", "and so is Settings itself");
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim()), monoBefore, "code keeps its own stack");
      assert.deepEqual(await stored(page), { own: "system-ui", inMain: false }, "kept in its own key, out of ovis:settings");
      await shot(page, `interface-font-system-${width}.png`);

      await select.selectOption("custom");
      const field = dialog.getByRole("textbox", { name: "Custom interface font", exact: true });
      await field.fill("Fixture UI Font, Hiragino Sans");
      await field.press("Enter");
      await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--font-ui").startsWith('"Fixture UI Font"'));
      assert.equal(await token(page), `"Fixture UI Font", "Hiragino Sans", ${BUILT_IN}`, "a typed list goes in front of the built-in stack");
      assert.equal(await select.inputValue(), "custom");
      await shot(page, `interface-font-custom-${width}.png`);

      // a reload steps out of Settings (lib/settingsHistory.ts): the app comes back with the choice, and the link opens the page again
      await page.reload();
      await page.locator(".conn-live").waitFor({ state: "attached" });
      assert.equal(await token(page), `"Fixture UI Font", "Hiragino Sans", ${BUILT_IN}`, "a reload keeps the typed list");
      await page.goto(`${baseUrl}?pane=${encodeURIComponent(panes.web)}&settings=appearance&section=typography`);
      await select.waitFor();
      assert.equal(await select.inputValue(), "custom", "and Settings says it is a typed list");

      await select.selectOption("default");
      assert.equal(await token(page), "", "Default gives the stylesheet its token back");
      assert.deepEqual(await stored(page), { own: "", inMain: false });
      assert.equal(await dialog.getByRole("textbox", { name: "Custom interface font", exact: true }).count(), 0, "the field goes with Custom");
    });
    console.log(`PASS ${width}px: Interface font System and a typed list lead --font-ui, a reload keeps it, Default restores the stylesheet's`);
  }

  for (const width of [390, 1440]) {
    for (const [settings, uiFont, want] of [[{ chatFontFamily: "Georgia" }, "", /^Georgia, "Pretendard Variable"/], [{}, "system-ui", /^system-ui, sans-serif$/]] as const) {
      await open(width, settings, "&view=chat", async (page) => {
        await page.locator(".composer-text").waitFor();
        assert.match(await fontOf(page, ".composer-text"), want, `${width}px ${JSON.stringify(settings)}: the message box`);
        assert.match(await fontOf(page, ".composer-measure"), want, `${width}px ${JSON.stringify(settings)}: its measure copy`);
        if (uiFont === "") await shot(page, `composer-chat-font-${width}.png`);
      }, uiFont);
    }
    console.log(`PASS ${width}px: the message box takes the Chat font, else the interface font`);
  }
});
