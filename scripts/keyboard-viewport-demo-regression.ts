import panes from "../site/demo/fixtures/panes.json";
import { withDemoBrowser } from "./demo-browser.ts";
import { checkMobileViewport } from "./mobile-viewport-regression.ts";

await withDemoBrowser({ tempPrefix: "herdr-viewport-demo-" }, async ({ browser, baseUrl }) => {
  await checkMobileViewport(browser, baseUrl.replace(/\/$/, ""), panes.api);
});
