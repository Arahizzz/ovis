/**
 * A join of an account PC this device is not paired with starts from the PC's own page, reached from its row on Add a
 * PC (the signed-in front page): one press of Ask to join on its sheet starts the pairing, which reaches connecting
 * with focus and footer inside the sheet. The account service answers no device-key route (404, as one without device
 * keys does), so the PC's page offers its join sheet instead of opening by the account's key; no relay or PC takes part.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { withLiveBrowser } from "./live-browser-harness.ts";
import { servePagesSite } from "./pages-static.ts";
import { buildShell, HOSTED_APP_ORIGIN, relayContextOptions, routeFakeAccountService, routeHostedApp, withMarkedContext } from "./relay-browser-helpers.ts";
import { directoryOf, fleetOf } from "./relay-dashboard-fixtures.ts";

const APP = HOSTED_APP_ORIGIN;
const evidence = process.env["UI_EVIDENCE_DIR"];
if (!evidence) throw new TypeError("UI_EVIDENCE_DIR is required");
const report: object[] = [];

try {
  await withLiveBrowser({ tempPrefix: "ovis-relay-join-qa-", isolatedHerdr: false, server: false }, async ({ root, browser, shot }) => {
    await buildShell(root);
    const site = servePagesSite(root, 0, "127.0.0.1");
    try {
      for (const width of [390, 1440, 1920]) for (const theme of ["light", "dark"] as const) for (const language of ["en", "ko"]) for (const mode of ["new", "join"] as const) {
        const name = `${mode}-${width}-${theme}-${language}`;
        await withMarkedContext(browser, relayContextOptions({ width, theme, language, phone: width === 390, deviceScaleFactor: 1 }), async (context) => {
          const fake = new FakeAccountService();
          const errors: string[] = [];
          await context.route(/.*/, async (route) => { errors.push(`Unexpected host: ${new URL(route.request().url()).host}`); await route.abort(); });
          await routeHostedApp(context, `http://127.0.0.1:${site.port}`);
          await routeFakeAccountService(context, fake, {
            redirectAppPrefix: APP,
            onRequest: async ({ route, request, pathname, cors }) => {
              if (pathname === "/v1/devices/challenge") { await route.fulfill({ status: 404, headers: cors }); return true; }
              if (pathname === "/v1/pcs" && request.headers()["authorization"]) {
                await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ pcs: directoryOf(fleetOf("FREADY"), Date.now()) }) });
                return true;
              }
              return false;
            },
          });
          await context.routeWebSocket(/.*/, () => {});
          await context.addInitScript(({ theme, language }) => {
            localStorage.setItem("ovis:settings", JSON.stringify({ theme, language }));
          }, { theme, language });
          const page = await context.newPage();
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(APP);
          await page.locator(".account-provider").first().click();
          // a sign-in lands on My PCs, or on the join an account PC its launch picked asks by itself (#16)
          await page.locator('main.relay-add-screen[data-account-state="signed-in"] [data-view="my-pcs"], [data-add-pc-mode], [data-approval-wait]').first().waitFor({ timeout: 45_000 });
          // the front page a PC was left for (Back, Cancel: shell.tsx FRONT_CHOSEN) is My PCs, which lists the account's PCs
          await page.evaluate(() => sessionStorage.setItem("ovis-front-chosen", "1"));
          await page.goto(`${APP}/`);
          // from the front page that may be a same-document change: the load draws My PCs
          await page.reload();
          const pc = mode === "new" ? "New mini PC" : "Old MacBook";
          await page.locator('main.relay-add-screen[data-account-state="signed-in"] a.relay-add-saved-pc').filter({ hasText: pc }).click();
          const sheet = page.locator(`[data-add-pc-mode="${mode}"][data-add-pc-phase="confirm"]`);
          await sheet.waitFor();
          await sheet.locator("[data-sheet-primary]").click();
          await page.locator(`[data-add-pc-mode="${mode}"][data-add-pc-phase="connecting"]`).waitFor({ timeout: 15_000 });
          await page.evaluate(() => document.fonts.ready);
          await page.locator("[data-add-pc-phase]").evaluate(async (element) => {
            await Promise.all(element.getAnimations({ subtree: true })
              .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
              .map((animation) => animation.finished));
          });
          const geometry = await page.locator("[data-add-pc-phase]").evaluate((element) => ({
            phase: element.getAttribute("data-add-pc-phase"),
            name: element.querySelector(".modal-title")?.textContent,
            visibleStatus: element.querySelector('[role="status"]')?.textContent,
            overflow: document.documentElement.scrollWidth > innerWidth,
            focusInside: element.contains(document.activeElement),
            footerBottom: element.querySelector(".modal-footer")?.getBoundingClientRect().bottom,
            viewportHeight: innerHeight,
          }));
          await shot(page, `${name}.png`);
          if (geometry.overflow || !geometry.focusInside || !geometry.visibleStatus?.includes(pc)
            || geometry.footerBottom === undefined || geometry.footerBottom > geometry.viewportHeight + 1) {
            throw new TypeError(`${name}: ${JSON.stringify(geometry)}`);
          }
          if (errors.length) throw new TypeError(`${name}: ${errors.join("; ")}`);
          report.push({ name, ...geometry });
          console.log(`PASS ${name}: one confirmation reaches connecting; focus and footer contained`);
          await page.keyboard.press("Escape");
          await page.locator('main.relay-add-screen[data-account-state="signed-in"] [data-view="my-pcs"]').waitFor();
          if (await page.locator("[data-add-pc-phase]").count() !== 0) throw new TypeError(`${name}: Cancel retained the sheet`);
        });
      }
    } finally {
      await site.stop(true);
    }
  });
} finally {
  writeFileSync(join(evidence, "results.json"), JSON.stringify(report, null, 2));
}
