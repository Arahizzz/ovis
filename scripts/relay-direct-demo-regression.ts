import assert from "node:assert/strict";
import { withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";
import { openSettingsFolds, openSettingsPage } from "./settings-page.ts";

async function run({ baseUrl, openPage, shot }: DemoBrowserSession, width: number, theme: "light" | "dark"): Promise<void> {
  const tag = `${width} ${theme}`;
  await openPage({ url: `${baseUrl}?demo_relay=on`, width, theme, language: "en", waitForLive: true, checkErrors: tag }, async ({ page }) => {
    await page.keyboard.press("ControlOrMeta+Shift+Comma");
    await openSettingsPage(page, "PCs & devices");
    await openSettingsFolds(page);
    const group = page.locator('[data-section="devices-more"]');
    const row = group.locator(".settings-row", { has: page.getByRole("switch", { name: "Direct connection" }) });
    const toggle = row.getByRole("switch", { name: "Direct connection" });
    await row.getByText("Direct connection", { exact: true }).waitFor();
    await row.getByText("Relay connections stay on the relay.", { exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "false", `${tag}: off by default`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${tag}: no sideways scroll`);
    await row.scrollIntoViewIfNeeded();
    await shot(group, `relay-direct-${width}-${theme}.png`);

    await toggle.click();
    await row.getByText("The Ovis app on a phone that reaches this PC on the same Wi-Fi or over Tailscale moves to a direct connection: faster, and this PC listens for it on those addresses.", { exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "true", `${tag}: turned on`);
    await row.getByText("Direct connection", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${tag}: no sideways scroll, on`);
    await shot(group, `relay-direct-on-${width}-${theme}.png`);
    await toggle.click();
    await row.getByText("Relay connections stay on the relay.", { exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "false", `${tag}: turned off again`);
  });
  console.log(`PASS relay direct ${tag}`);
}

async function notices({ baseUrl, openPage }: DemoBrowserSession): Promise<void> {
  for (const [fixture, kind] of [["grace", "sign-in-grace"], ["data-limit", "data-limit"]] as const) {
    await openPage({ url: `${baseUrl}?demo_relay_pass=${fixture}`, width: 1280, language: "en" }, async ({ page }) => {
      await page.locator(`[data-testid="relay-notice"][data-relay-notice="${kind}"]`).waitFor({ timeout: 15_000 });
    });
    console.log(`PASS relay notice ${fixture}`);
  }
}

await withDemoBrowser({ tempPrefix: "ovis-relay-direct-demo-" }, async (session) => {
  for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"]] as const) await run(session, width, theme);
  await notices(session);
});
