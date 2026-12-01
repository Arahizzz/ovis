/**
 * The right panel's cards of the browser this PC runs for its agents (server/browser-host/host.ts): the agents' tabs,
 * and a still picture of each, which the page asks for again every few seconds while the card shows, and the files
 * their tabs downloaded. Read-only: a device that only watches sees them too, but for a download's own bytes
 * (server/dispatch.ts refuses it to a watching device, as every file of this PC).
 */
import { jsonResponse } from "../http.ts";
import type { ServerBrowser } from "./host.ts";
import type { BrowserInstaller } from "./install.ts";

export const SERVER_BROWSER_TABS = "/api/browser/tabs";
export const SERVER_BROWSER_RESULTS = "/api/browser/results";
/** where a PC without Chrome or Edge gets one: GET says how far it is, POST starts it (a person of the PC's, server/dispatch.ts) */
export const SERVER_BROWSER_INSTALL = "/api/browser/install";

const json = (body: unknown, status = 200) => jsonResponse(body, status, { "cache-control": "no-store" });

export async function handleServerBrowserRequest(request: Request, pathname: string, browser: ServerBrowser | null, installer: BrowserInstaller | null = null): Promise<Response> {
  if (pathname === SERVER_BROWSER_INSTALL) {
    if (request.method === "POST") installer?.start();
    else if (request.method !== "GET") return json({ error: { code: "method_not_allowed", message: "Use GET or POST" } }, 405);
    // a PC that has its browser already, or one that never may get one here, answers as such
    return json(installer?.status ?? (browser === null ? { state: "none", available: false } : { state: "ready" }));
  }
  if (request.method !== "GET") return json({ error: { code: "method_not_allowed", message: "Use GET" } }, 405);
  if (browser === null || !browser.enabled) return json({ error: { code: "no_server_browser", message: "This PC runs no browser of its own" } }, 404);
  if (pathname === SERVER_BROWSER_TABS) return json({ tabs: await browser.tabs() });
  if (pathname === SERVER_BROWSER_RESULTS) return json({ results: await browser.results() });
  const result = /^\/api\/browser\/results\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)?.[1];
  if (result !== undefined) {
    const file = await browser.resultFile(result);
    if (file === null) return json({ error: { code: "not_found", message: "No such download" } }, 404);
    // a download, never shown in the page: an agent's file is not this app's page
    return new Response(Bun.file(file.path), { headers: {
      "content-type": "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    } });
  }
  const id = /^\/api\/browser\/tabs\/([A-Za-z0-9_-]{1,64})\/picture$/.exec(pathname)?.[1];
  if (id === undefined) return json({ error: { code: "not_found", message: "Unknown browser endpoint" } }, 404);
  const picture = await browser.picture(id);
  return picture === null
    ? json({ error: { code: "no_picture", message: "No picture of that tab" } }, 404)
    : new Response(picture, { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
}
