import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import type { SetupRequest } from "../shared/machines.ts";
import type { HerdrMachineProfile } from "../server/herdr-profiles.ts";
import { saveEvidence, waitUntil } from "./browser-page.ts";
import { withLiveBrowser } from "./live-browser-harness.ts";

const evidence = process.env.EVIDENCE_DIR || null;
if (evidence) mkdirSync(evidence, { recursive: true });
// Discovery must not connect. Explicit setup uses a closed loopback port, never a user’s machine.
const profile: HerdrMachineProfile = { id: "browser-fixture", label: "Build machine", enabled: true, target: { destination: "127.0.0.1", port: 1, session: "project-agents" } };
let profiles = [profile];

await withLiveBrowser({
  tempPrefix: "herdr-profile-browser-",
  server: { herdrProfiles: async () => profiles },
}, async ({ root, createWorkspace, openPage }) => {
  await createWorkspace({ label: "ovis-test-profile-inheritance", cwd: root, focus: false });
  for (const phone of [false, true]) {
    profiles = [profile];
    const submitted: SetupRequest[] = [];
    let delaySetup = false;
    let releaseSetup: (() => void) | undefined;
    let cancelled = 0;
    const job = () => ({ id: "qa-job", machine_id: submitted.at(-1)?.machine_id, phase: "approval", step: "Review the changes on this PC", challenge: null, installations: ["Install a web bridge"], error: null, ssh_output: null, target: submitted.at(-1) });
    await openPage({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      contextOptions: { isMobile: phone, hasTouch: phone },
      language: "en",
      checkErrors: true,
      beforeGoto: async (page) => {
        await page.route("**/api/machines/setup", async (route) => {
          submitted.push(route.request().postDataJSON() as SetupRequest);
          if (delaySetup) await new Promise<void>((resolve) => { releaseSetup = resolve; });
          await route.fulfill({ json: job() });
        });
        await page.route("**/api/machines/setup/qa-job", async (route) => {
          if (route.request().method() === "POST" && route.request().postDataJSON()?.action === "cancel") cancelled++;
          await route.fulfill({ json: job() });
        });
      },
    }, async ({ page }) => {
      await page.locator(".conn-live").waitFor({ state: "attached" });
      const group = page.getByRole("region", { name: "PC Build machine", exact: true });
      if (phone) {
        const toggle = page.locator('[aria-controls="workspace-drawer"]').first();
        if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      }
      await group.waitFor({ state: "attached" });
      if (!phone) await group.locator(".machine-header").hover();
      await group.getByRole("button", { name: "Manage Build machine" }).click();
      const menu = page.locator(".row-menu, .row-sheet");
      await menu.getByText("Managed by herdr. Rename, disable or remove it there.").waitFor();
      assert.equal(await menu.getByText("Remove PC…", { exact: true }).count(), 0);
      assert.equal(await menu.getByText("Rename…", { exact: true }).count(), 0);
      assert.equal(submitted.length, 0);
      await saveEvidence(page, evidence, phone ? "phone.png" : "desktop.png", { fullPage: true });
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      await group.getByRole("button", { name: "Connect", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Connect", exact: true });
      await dialog.getByRole("button", { name: "Install and connect", exact: true }).waitFor();
      assert.equal(await dialog.getByLabel("SSH alias or user@address").count(), 0, "inherited setup requires no repeated address entry");
      assert.equal(submitted.length, 1);
      assert.deepEqual({ ...submitted[0], machine_id: "stable" }, { destination: "127.0.0.1", port: 1, session: "project-agents", machine_id: "stable" });
      assert.ok(submitted[0]?.machine_id);
      assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
      await saveEvidence(page, evidence, phone ? "phone-approval.png" : "desktop-approval.png", { fullPage: true });
      await dialog.getByRole("button", { name: "Close PC setup" }).click();
      await waitUntil(() => cancelled >= 1, "closed dialog cancels pending setup", 5000);
      delaySetup = true;
      await group.getByRole("button", { name: "Connect", exact: true }).click();
      await waitUntil(() => Boolean(releaseSetup), "setup request started", 5000);
      await dialog.getByRole("button", { name: "Close PC setup" }).click();
      releaseSetup!();
      await waitUntil(() => cancelled >= 2, "closed dialog cancels pending setup", 5000);
      profiles = [{ ...profile, label: "Renamed machine", enabled: false }];
      const renamed = page.getByRole("region", { name: "PC Renamed machine", exact: true });
      await renamed.waitFor({ state: "attached", timeout: 12_000 });
      if (!phone) await renamed.locator(".machine-header").hover();
      await renamed.getByRole("button", { name: "Manage Renamed machine" }).click();
      const setup = menu.locator(".menu-item, .row-sheet-item").filter({ hasText: "Reconnect / setup" });
      await setup.waitFor();
      assert.equal(await setup.getAttribute("aria-disabled"), "true");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      profiles = [];
      await renamed.waitFor({ state: "detached", timeout: 12_000 });
      console.log(`PASS ${phone ? "phone" : "desktop"}: automatic row, inherited controls, no address entry, approval, rename, disable and removal`);
    });
  }
});
