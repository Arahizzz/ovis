/**
 * A second device of the account, signed in, finds the account's PCs it is not in yet on My PCs (the front page a PC was left for),
 * each noted On like any other PC (never Needs approval: its own page asks for that), and joins one from that PC's own page: m1-box, which the directory heard from, asks to
 * join (the join sheet); desk2, never seen and new in the account, takes the number its own screen shows (the new
 * sheet). Escape leaves the sheet for the front page. The shell is the real build on https://app.ovis.sh (routed
 * here), the account service the in-memory fake with the directory answered here and no device-key route (404, as one
 * without device keys answers), so a PC's page offers its join sheet instead of opening by the account's key; no relay
 * or PC takes part (every WebSocket is closed at once), so nothing is paired.
 *
 * The shell is SHELL_DIR when set, else dist-shell/, else a build of its own when neither is there.
 *
 *   UI_EVIDENCE_DIR=<dir> bun scripts/relay-second-device-join-regression.ts
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { generateKeyPair } from "../shared/relay-e2ee.ts";
import { deriveServerId } from "../shared/relay-server-proof.ts";
import { translate } from "../src/lib/i18n.ts";
import { waitForAnimations } from "./browser-page.ts";
import { withLiveBrowser } from "./live-browser-harness.ts";
import { servePagesSite } from "./pages-static.ts";
import { buildShell, HOSTED_APP_ORIGIN, relayContextOptions, routeFakeAccountService, routeHostedApp, withMarkedContext } from "./relay-browser-helpers.ts";

const APP = HOSTED_APP_ORIGIN;
const repoRoot = join(import.meta.dir, "..");

const machines = [{ label: "m1-box", seenAgo: 30_000 }, { label: "desk2", seenAgo: null }].map((spec) => {
  const { publicKey } = generateKeyPair();
  return { ...spec, server_id: deriveServerId(publicKey), public_key: Buffer.from(publicKey).toString("hex") };
});
const directory = () => machines.map((pc) => ({
  server_id: pc.server_id, label: pc.label, public_key: pc.public_key, relay: "wss://relay.ovis.sh",
  added_at: new Date(Date.now() - 2 * 60_000).toISOString(),
  last_seen_at: pc.seenAgo === null ? null : new Date(Date.now() - pc.seenAgo).toISOString(),
}));

const fail = (what: string): never => { throw new Error(what); };

const laneShell = join(repoRoot, "dist-shell");
let shellDir = process.env["SHELL_DIR"] || (existsSync(join(laneShell, "index.html")) ? laneShell : null);
let code = 0;
try {
  await withLiveBrowser({ tempPrefix: "ovis-second-device-join-", isolatedHerdr: false, server: false }, async ({ root, browser, shot }) => {
    if (shellDir === null) {
      await buildShell(root, repoRoot);
      shellDir = root;
    }
    const site = servePagesSite(shellDir, 0, "127.0.0.1");
    try {
      const cases = [
        ...[390, 1440].flatMap((width) => (["light", "dark"] as const).map((theme) => ({ width, theme, language: "en" as const }))),
        ...(["light", "dark"] as const).map((theme) => ({ width: 390, theme, language: "ko" as const })),
      ];
      for (const { width, theme, language } of cases) {
        const name = `${width}-${theme}-${language}`;
        const phone = width < 600;
        await withMarkedContext(browser, relayContextOptions({ width, theme, language, phone, deviceScaleFactor: phone ? 2 : 1 }), async (context) => {
          const fake = new FakeAccountService();
          const errors: string[] = [];
          await context.route(/.*/, async (route) => { errors.push(`unexpected request ${route.request().url()}`); await route.abort(); });
          await routeHostedApp(context, `http://127.0.0.1:${site.port}`);
          await routeFakeAccountService(context, fake, {
            redirectAppPrefix: APP,
            onRequest: async ({ route, request, pathname, cors }) => {
              if (pathname === "/v1/devices/challenge") { await route.fulfill({ status: 404, headers: cors }); return true; }
              if (request.method() === "GET" && pathname === "/v1/pcs" && request.headers()["authorization"]) {
                await route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ pcs: directory() }) });
                return true;
              }
              return false;
            },
          });
          await context.routeWebSocket(/.*/, (ws) => { ws.close(); });
          await context.addInitScript(({ theme, language }) => { localStorage.setItem("ovis:settings", JSON.stringify({ theme, language })); }, { theme, language });
          const page = await context.newPage();
          page.setDefaultTimeout(20_000);
          page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
          const capture = async (what: string): Promise<void> => { await waitForAnimations(page); await shot(page, `${name}-${what}.png`); };

          await page.goto(`${APP}/`);
          await page.locator(".account-provider").first().click();
          // a sign-in lands on My PCs, or on the join an account PC its launch picked asks by itself (#16)
          await page.locator('main.relay-add-screen[data-account-state="signed-in"] [data-view="my-pcs"], [data-add-pc-mode], [data-approval-wait]').first().waitFor({ timeout: 45_000 });

          // the tab's launch is past: My PCs lists both PCs, which this device is not in yet
          const front = async (): Promise<void> => {
            // the front page a PC was left for (Back, Cancel: shell.tsx FRONT_CHOSEN) is My PCs, and launches nothing
            await page.evaluate(() => sessionStorage.setItem("ovis-front-chosen", "1"));
            await page.goto(`${APP}/`);
            // from the front page that may be a same-document change: the load draws My PCs
            await page.reload();
            await page.locator('main.relay-add-screen[data-account-state="signed-in"] a.relay-add-saved-pc').filter({ hasText: "desk2" }).waitFor({ timeout: 45_000 });
          };
          const link = (label: string) => page.locator("a.relay-add-saved-pc").filter({ hasText: label });
          await front();
          const notes = { m1: await link("m1-box").locator(".relay-add-saved-note").innerText(), desk2: await link("desk2").locator(".relay-add-saved-note").innerText() };
          await capture("front");
          const on = translate(language, "On|pc state");
          if (notes.m1 !== on || notes.desk2 !== on) fail(`${name}: notes ${JSON.stringify(notes)}, want "${on}" on both`);
          if (await page.getByText(translate(language, "Needs approval"), { exact: true }).count() !== 0) fail(`${name}: My PCs says Needs approval`);

          /** The PC's own page from its row: its join sheet, one press from asking; Escape leaves it for the front page. */
          const joinFrom = async (label: string, mode: "join" | "new"): Promise<void> => {
            await link(label).click();
            const sheet = page.locator(`[role=dialog][data-add-pc-mode="${mode}"][data-add-pc-phase="confirm"]`);
            await sheet.waitFor({ timeout: 45_000 });
            if (!await sheet.evaluate((element) => element.contains(document.activeElement))) fail(`${name}: focus is not in ${label}'s ${mode} sheet`);
            if (await sheet.locator("[data-sheet-primary]").count() !== 1) fail(`${name}: ${label}'s sheet has no one press to ask`);
            await capture(`sheet-${mode}`);
            await page.keyboard.press("Escape");
            await page.locator('main.relay-add-screen[data-account-state="signed-in"] [data-view="my-pcs"]').waitFor();
            if (await page.locator("[data-add-pc-phase]").count() !== 0) fail(`${name}: Escape left ${label}'s sheet up`);
          };
          await joinFrom("m1-box", "join");
          await front();
          await joinFrom("desk2", "new");

          const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
          if (overflow) fail(`${name}: the page scrolls sideways`);
          if (errors.length > 0) fail(`${name}: ${errors.slice(0, 3).join("; ")}`);
          console.log(`PASS ${name}: My PCs lists m1-box and desk2 as On, never Needs approval; m1-box's own page (seen by the directory) offers the join sheet, desk2's (never seen) the new one, and Escape leaves each for the front page`);
        });
      }
    } finally {
      await site.stop(true);
    }
  });
} catch (error) {
  code = 1;
  console.error("FAIL second device join:", error instanceof Error ? error.message : error);
}
process.exit(code);
