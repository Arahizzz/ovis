import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import panes from "../site/demo/fixtures/panes.json";
import { withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";

// All files and HTTP traffic stay in this disposable, loopback-only app; no herdr session is opened.
const ROOT = "/home/demo/.herdr/worktrees/checkout-api";
const LISTED = ["docs/plans/rollout-plan.md", "HANDOFF.md", "docs/review/report-2026-11-04.md", "README.md"];

const DOCS_SCRIPT = `<script>(${((root: string, listed: string[]) => {
  const demoFetch = window.fetch;
  const hour = 3_600_000;
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname.endsWith("/pane/docs")) {
      return Response.json({ root, truncated: false, documents: listed.map((path, index) => ({ path, size: 400 + index, modified: new Date(Date.now() - (index * 30 + 5) * 60_000 - (index > 2 ? 72 * hour : 0)).toISOString() })) });
    }
    const asked = url.searchParams.get("path") ?? "";
    if (asked.startsWith(`${root}/`) && asked.endsWith(".md")) {
      const name = asked.slice(asked.lastIndexOf("/") + 1);
      const text = `# ${name}\n\nOpened from Documents.\n`;
      if (url.pathname.endsWith("/fs/stat")) return Response.json({ path: asked, name, kind: "text", mime: "text/markdown", size: text.length, modified: new Date().toISOString() });
      if (url.pathname.endsWith("/fs/file")) return new Response(text, { headers: { "content-type": "text/markdown" } });
    }
    return demoFetch(input, init);
  };
}).toString()})(${JSON.stringify(ROOT)}, ${JSON.stringify(LISTED)});</script>`;

const rowTitles = (page: Page) => page.locator(".md-docs .md-docs-item").evaluateAll((rows) => rows.map((row) => row.getAttribute("title")));

async function exercise(page: Page, shot: DemoBrowserSession["shot"], surface: string, theme: string): Promise<void> {
  const tabs = page.locator(".files-dialog-tabs");
  const header = await page.locator(".files-dialog .modal-header").evaluate((row) => row.scrollWidth - row.clientWidth);
  assert.ok(header <= 1, `the four tabs and Close fit the header (${header}px over)`);
  await tabs.getByRole("button", { name: "Documents", exact: true }).click();
  await page.locator(".md-docs .md-docs-item").first().waitFor();
  assert.deepEqual(await tabs.locator("button[aria-pressed='true']").allInnerTexts(), ["Documents"], "the tab shown is the one pressed");
  assert.deepEqual(await rowTitles(page), LISTED, "newest first, as the PC answered");
  assert.equal(await page.locator(".md-docs .dir-browser-path").innerText(), ROOT, "the folder listed is named");
  const overflow = await page.locator(".md-docs").evaluate((list) => list.scrollWidth - list.clientWidth);
  assert.ok(overflow <= 1, `the list does not scroll sideways (${overflow}px)`);
  // the tabs fade their background: the picture waits for the pressed one to land
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
  await shot(page, `files-documents-${surface}-${theme}.png`);
  const filter = page.getByRole("searchbox", { name: "Filter documents" });
  await filter.fill("plan");
  assert.deepEqual(await rowTitles(page), ["docs/plans/rollout-plan.md"]);
  await filter.press("Escape");
  assert.equal(await filter.inputValue(), "");
  assert.deepEqual(await rowTitles(page), LISTED, "Escape clears the filter and keeps Files open");
  await page.locator(".md-docs .md-docs-item", { hasText: "HANDOFF.md" }).click();
  await page.getByRole("heading", { name: "HANDOFF.md" }).waitFor();
  await shot(page, `files-documents-file-${surface}-${theme}.png`);
}

await withDemoBrowser({
  tempPrefix: "ovis-files-documents-demo-",
  transformIndex: (html) => html.replace(/<script type="module"/, () => `${DOCS_SCRIPT}\n    <script type="module"`),
}, async ({ baseUrl, openPage, shot }) => {
  const open = (width: number, settings: Record<string, unknown>, run: (page: Page) => Promise<void>, query = ""): Promise<void> => {
    const { filesDocuments, filesPanel, filePanelWidth, ...main } = settings;
    const extras: [string, string][] = [
      ...(filesDocuments !== undefined ? [["ovis:files-documents", JSON.stringify(filesDocuments)] as [string, string]] : []),
      ...(filesPanel !== undefined ? [["ovis:files-panel", JSON.stringify(filesPanel)] as [string, string]] : []),
      ...(filePanelWidth !== undefined ? [["ovis:file-panel-width", String(filePanelWidth)] as [string, string]] : []),
    ];
    return openPage({
      width,
      language: "en",
      settings: main,
      preserveSettings: true,
      beforeGoto: extras.length > 0 ? async (_page, context) => {
        await context.addInitScript((entries) => {
          for (const [key, value] of entries) {
            if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
          }
        }, extras);
      } : undefined,
      url: `${baseUrl}?pane=${encodeURIComponent(panes.web)}&view=chat${query}`,
      checkErrors: true,
    }, async ({ page }) => {
      await page.locator(".conn-live").waitFor({ state: "attached" });
      await run(page);
    });
  };

  for (const theme of ["light", "dark"] as const) {
    await open(1280, { theme, filesDocuments: false }, async (page) => {
      await page.locator(".header-files-button").click();
      await page.locator(".modal-scrim .files-dialog").waitFor();
      assert.deepEqual(await page.locator(".files-dialog-tabs button").allInnerTexts(), ["Browse", "Changes", "Pull request", "Documents"]);
    });
    await open(1280, { theme }, async (page) => {
      await page.locator(".header-files-button").click();
      await page.locator(".modal-scrim .files-dialog").waitFor();
      await exercise(page, shot, "1280", theme);
    });
    await open(1280, { theme, filesPanel: true, fileOpen: "panel", filePanelWidth: 320 }, async (page) => {
      await page.locator(".header-files-button").click();
      await page.locator("aside.files-panel").waitFor();
      await exercise(page, shot, "panel-1280", theme);
    });
    console.log(`PASS 1280px ${theme}: the Documents tab, also with the old switch stored off; the list, its filter and a file opened, in the dialog and beside the pane`);

    await open(390, { theme }, async (page) => {
      const at = () => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation.currentEntry.index);
      const paneEntry = await at();
      await page.locator(".header-more-button").click();
      await page.getByText("Browse files", { exact: true }).click();
      await page.locator(".modal-scrim .files-dialog").waitFor();
      // the menu's sheet drops while the Files sheet rises: the picture waits for both to land
      await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
      await exercise(page, shot, "390", theme);
      await page.keyboard.press("ControlOrMeta+Shift+K");
      await page.getByRole("dialog", { name: "Command palette" }).waitFor();
      await page.waitForFunction(() => typeof window.history.state?.["ovis:sheet"] === "string");
      await page.reload();
      await page.locator(".conn-live").waitFor({ state: "attached" });
      await page.getByRole("heading", { name: "HANDOFF.md" }).waitFor();
      await page.getByRole("button", { name: "Close file" }).click();
      await page.waitForFunction((index) => (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation.currentEntry.index <= index, paneEntry, { timeout: 5_000 })
        .catch(async () => assert.fail(`closing the file after a reload under the palette goes back to the pane's entry (${paneEntry}), not ${await at()}`));
      await page.getByRole("heading", { name: "HANDOFF.md" }).waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => window.history.state?.["ovis:file-preview"]), undefined, "no entry of the file is left under the pane");
    });
    console.log(`PASS 390px ${theme}: the four tabs fit and the list works on the sheet; closing a file after a reload under the palette goes back to the pane`);
  }
});
