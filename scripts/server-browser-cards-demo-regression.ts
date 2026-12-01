/**
 * The right panel's cards of the browser a PC's server runs for its agents (server/browser-host/host.ts), in the demo:
 * shown only where the PC's server says it runs one (`server-browser`) and answers with its tabs, each card with a still
 * picture of the tab from that PC and no control, without the desktop app. The server's answers are stood in by the
 * page, the picture a real JPEG of a page. UI_EVIDENCE_DIR keeps captures.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { serverBrowserFeature, withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";

const SHOP = `<!doctype html><title>Ovis test shop</title><body style="font:16px system-ui;margin:32px"><h1>Ovis test shop</h1><p>Today's code word is <b>HERON-77</b>.</p><form><input aria-label="Search" value="hello-ovis"> <button>Send</button></form></body>`;

/** the PC's server answering for its browser's tabs and their pictures, where the page asked for it */
function serverBrowserTabs(): void {
  const picture = localStorage.getItem("ovis:test-server-browser-picture");
  if (picture === null) return;
  const fetched = window.fetch.bind(window);
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input), location.href).pathname;
    if (/^\/api(?:\/machines\/local)?\/browser\/tabs$/.test(path)) {
      return Response.json({ tabs: [
        { id: "T1", title: "Ovis test shop", address: "http://shop.localhost:47812/", owner: null, agent: "claude" },
        { id: "T2", title: "", address: "https://github.com/devswha/ovis/pulls", owner: null, agent: "codex" },
      ] });
    }
    const tab = /^\/api(?:\/machines\/local)?\/browser\/tabs\/(T\d)\/picture$/.exec(path)?.[1];
    if (tab !== undefined) {
      return new Response(Uint8Array.from(atob(picture), (char) => char.charCodeAt(0)), { headers: { "content-type": "image/jpeg" } });
    }
    return fetched(input, init);
  }) as typeof window.fetch;
}

async function panel({ newContext, baseUrl, evidence }: DemoBrowserSession, server: boolean, picture: string, shot: string | null): Promise<{ shown: boolean; cards: string[]; pictures: number }> {
  const context = await newContext({ viewport: { width: 1440, height: 900 }, locale: "ko-KR", colorScheme: "light" });
  await context.addInitScript(({ on, jpeg }) => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "ko", theme: "light" }));
    if (on) {
      localStorage.setItem("ovis:test-server-browser", "1");
      localStorage.setItem("ovis:test-server-browser-picture", jpeg);
    }
  }, { on: server, jpeg: picture });
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.locator(".conn-live").waitFor();
  const aside = page.locator(".browser-side-panel");
  // in the page once the PC answered with its picture
  if (server) await aside.locator(".browser-side-card img").first().waitFor({ state: "attached" });
  const shown = await aside.count() > 0;
  const cards = shown ? await aside.locator(".browser-side-card").evaluateAll((all) => all.map((card) => card.getAttribute("aria-label") ?? "")) : [];
  const pictures = shown ? await aside.locator(".browser-side-card img").count() : 0;
  if (shot !== null && evidence !== null) await page.screenshot({ path: join(evidence, shot) });
  await context.close();
  return { shown, cards, pictures };
}

await withDemoBrowser({ tempPrefix: "ovis-server-browser-cards-demo-", prefix: "/", afterTransport: `\n<script>(${serverBrowserFeature.toString()})();(${serverBrowserTabs.toString()})()</script>` }, async (session) => {
  // a real JPEG of a page, as the server's browser takes them (server/browser-host/host.ts picture)
  const { newContext } = session;
  const maker = await newContext({ viewport: { width: 480, height: 300 } });
  const shopPage = await maker.newPage();
  await shopPage.setContent(SHOP);
  const picture = (await shopPage.screenshot({ type: "jpeg", quality: 50 })).toString("base64");
  await maker.close();

  const without = await panel(session, false, picture, "server-browser-cards-before-1440-light.png");
  assert.equal(without.shown, false, "a PC whose server runs no browser shows no browser panel outside the desktop app");
  const withCards = await panel(session, true, picture, "server-browser-cards-1440-light.png");
  assert.ok(withCards.shown, "a PC whose server runs a browser shows its panel");
  assert.deepEqual(withCards.cards, ["Ovis test shop", "https://github.com/devswha/ovis/pulls"], "each agent tab is a card, a tab without a title named by its address");
  assert.equal(withCards.pictures, 2, "each card has the picture the PC took of it");
});
console.log("server browser cards demo regression passed");
