import { describe, expect, it } from "bun:test";
import type { ServerBrowser } from "./host.ts";
import { handleServerBrowserRequest } from "./routes.ts";

const browser = (enabled: boolean) => ({
  enabled,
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

  it("answers none where the PC runs no browser, or its setting is off, and nothing but reads", async () => {
    expect((await get("/api/browser/tabs", null)).status).toBe(404);
    expect((await get("/api/browser/tabs", browser(false))).status).toBe(404);
    expect((await get("/api/browser/tabs/T2/picture", browser(true))).status).toBe(404);
    expect((await get("/api/browser/tabs/..%2F/picture", browser(true))).status).toBe(404);
    expect((await get("/api/browser/tabs", browser(true), "POST")).status).toBe(405);
  });
});
