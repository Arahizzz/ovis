import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerBrowser } from "./host.ts";
import type { BrowserInstaller } from "./install.ts";
import { handleServerBrowserRequest } from "./routes.ts";

const kept = join(mkdtempSync(join(tmpdir(), "ovis-browser-results-")), "guid-1");
writeFileSync(kept, "the agent's report\n");
const browser = (enabled: boolean) => ({
  enabled,
  results: async () => [{ id: "G1", name: "report 1.txt", at: 1, bytes: 19, done: true, owner: "p1", agent: "claude" }],
  resultFile: async (id: string) => id === "G1" ? { path: kept, name: "report 1.txt" } : null,
  tabs: async () => [{ id: "T1", title: "Shop", address: "https://shop.example/", owner: "p1", agent: "claude" }],
  picture: async (id: string) => id === "T1" ? new Blob([new Uint8Array([0xff, 0xd8])], { type: "image/jpeg" }) : null,
}) as unknown as ServerBrowser;
const get = (path: string, from: ServerBrowser | null, method = "GET") => handleServerBrowserRequest(new Request(`http://pc${path}`, { method }), path, from);

describe("the server browser's cards over HTTP", () => {
  it("answers with the agents' tabs and a tab's picture, never cached", async () => {
    const listed = await get("/api/browser/tabs", browser(true));
    expect(await listed.json()).toEqual({ tabs: [{ id: "T1", title: "Shop", address: "https://shop.example/", owner: "p1", agent: "claude" }] });
    expect(listed.headers.get("cache-control")).toBe("no-store");
    const picture = await get("/api/browser/tabs/T1/picture", browser(true));
    expect(picture.headers.get("content-type")).toBe("image/jpeg");
    expect([...new Uint8Array(await picture.arrayBuffer())]).toEqual([0xff, 0xd8]);
  });

  it("lists the downloads and hands one over as an attachment, never as a page", async () => {
    expect(await (await get("/api/browser/results", browser(true))).json()).toEqual({ results: [{ id: "G1", name: "report 1.txt", at: 1, bytes: 19, done: true, owner: "p1", agent: "claude" }] });
    const file = await get("/api/browser/results/G1", browser(true));
    expect([file.headers.get("content-type"), file.headers.get("content-disposition"), file.headers.get("x-content-type-options")]).toEqual(["application/octet-stream", "attachment; filename*=UTF-8''report%201.txt", "nosniff"]);
    expect(await file.text()).toBe("the agent's report\n");
    expect((await get("/api/browser/results/G2", browser(true))).status).toBe(404);
  });

  it("says how far getting a browser is, and starts it when asked", async () => {
    let started = 0;
    const installer = { status: { state: "none" }, start: () => { started += 1; } } as unknown as BrowserInstaller;
    expect(await (await handleServerBrowserRequest(new Request("http://pc/api/browser/install"), "/api/browser/install", null, installer)).json()).toEqual({ state: "none" });
    await handleServerBrowserRequest(new Request("http://pc/api/browser/install", { method: "POST" }), "/api/browser/install", null, installer);
    expect(started).toBe(1);
    expect(await (await get("/api/browser/install", browser(true))).json()).toEqual({ state: "ready" });
    expect(await (await get("/api/browser/install", null)).json()).toEqual({ state: "none", available: false });
  });

  it("answers none where the PC runs no browser, or its setting is off, and nothing but reads", async () => {
    expect((await get("/api/browser/tabs", null)).status).toBe(404);
    expect((await get("/api/browser/tabs", browser(false))).status).toBe(404);
    expect((await get("/api/browser/tabs/T2/picture", browser(true))).status).toBe(404);
    expect((await get("/api/browser/tabs/..%2F/picture", browser(true))).status).toBe(404);
    expect((await get("/api/browser/tabs", browser(true), "POST")).status).toBe(405);
  });
});
