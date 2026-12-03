import type { Browser } from "playwright-core";
import { withBrowserPage } from "./browser-page.ts";

export async function checkHeldDraftPaneSwitch(browser: Browser, origin: string, paneA: string, paneB: string): Promise<void> {
  const storage = { [`ovis:view:${paneA}`]: "terminal", [`ovis:view:${paneB}`]: "terminal" };
  await withBrowserPage(browser, {
    viewport: { width: 1280, height: 800 },
    settings: { language: "en", alertsOn: false, terminalInputMode: "direct" },
    storage,
    url: `${origin}/?pane=${encodeURIComponent(paneA)}`,
    beforeGoto: async (_page, context) => {
      await context.routeWebSocket(/\/ws(?:\?|$)/, (socket) => socket.close({ code: 1000, reason: "offline for the held-input check" }));
    },
  }, async ({ page }) => {
    const held = page.locator(".pane-frame.is-current .terminal-banner-warning .draft-held");
    const select = (paneId: string) => page.locator(`.pane-select[title^="${paneId} —"]`).click();
    await page.locator(".pane-frame.is-current .terminal-banner-warning").waitFor();
    await page.locator(".pane-frame.is-current .xterm-helper-textarea").focus();
    await page.keyboard.type("echo held-a");
    await held.filter({ hasText: "echo held-a" }).waitFor({ timeout: 10_000 });
    await select(paneB);
    await held.waitFor({ state: "detached", timeout: 10_000 });
    await select(paneA);
    await held.filter({ hasText: "echo held-a" }).waitFor({ timeout: 10_000 });
    console.log("PASS held terminal input survives a pane switch while offline");
  });
  await withBrowserPage(browser, {
    viewport: { width: 1280, height: 800 },
    settings: { language: "en", alertsOn: false, terminalInputMode: "direct" },
    storage,
    url: `${origin}/?pane=${encodeURIComponent(paneA)}`,
    waitForLive: true,
    beforeGoto: async (_page, notReady) => {
      await notReady.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
        const server = socket.connectToServer();
        server.onMessage((message) => { if (!String(message).includes('"input-ready"')) socket.send(message); });
      });
    },
  }, async ({ page }) => {
    const held = page.locator(".pane-frame.is-current .terminal-banner-draft .draft-text");
    const select = (paneId: string) => page.locator(`.pane-select[title^="${paneId} —"]`).click();
    await page.locator(".pane-frame.is-current .xterm-helper-textarea").focus();
    await page.keyboard.type("echo held-b");
    await held.filter({ hasText: "echo held-b" }).waitFor({ timeout: 10_000 });
    await page.keyboard.press("Control+Backspace");
    await held.filter({ hasText: /^echo\s*$/ }).waitFor({ timeout: 10_000 });
    await page.keyboard.type("held-b");
    await held.filter({ hasText: /^echo held-b$/ }).waitFor({ timeout: 10_000 });
    await page.locator(".pane-frame.is-current .terminal-banner-draft .draft-send").click();
    await held.filter({ hasText: "echo held-b" }).waitFor({ timeout: 10_000 });
    await select(paneB);
    await held.waitFor({ state: "detached", timeout: 10_000 });
    await select(paneA);
    await held.filter({ hasText: "echo held-b" }).waitFor({ timeout: 10_000 });
    console.log("PASS a held draft whose send was refused survives a pane switch");
  });
}
