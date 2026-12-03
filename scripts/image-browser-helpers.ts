import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { transcriptPage } from "../server/conversation.ts";
import type { ConversationResponse } from "../shared/protocol.ts";
import { withBunFixtureBrowser, type BunFixtureBrowserOptions } from "./fixture-browser-harness.ts";

/** Real 1x1 red PNG, so Chrome decodes it to naturalWidth === 1 instead of a broken-image placeholder. */
export const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export interface ServedImagePayload {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

/**
 * The decoded `[naturalWidth, naturalHeight]` of every image `selector` matches.
 * Throws when any matched image fails to decode before `timeoutMs`.
 */
export async function decodedImages(page: Page, selector: string, timeoutMs?: number): Promise<number[][]> {
  await page.waitForFunction((matched) => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>(matched)];
    return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0);
  }, selector, timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
  return page.locator(selector).evaluateAll((imgs) =>
    imgs.map((img) => [(img as HTMLImageElement).naturalWidth, (img as HTMLImageElement).naturalHeight]),
  );
}

/** HTTP response for `/api/pane/conversation/image` matching Ovis server semantics. */
export function imageEndpointResponse(image: ServedImagePayload | null | undefined): Response {
  return image
    ? new Response(new Uint8Array(image.bytes), { headers: { "content-type": image.mediaType } })
    : new Response(JSON.stringify({ error: { code: "image_not_found" } }), { status: 404 });
}

export interface ImageFixtureFetchOptions {
  readonly resolveImage: (ref: string, url: URL) => Promise<ServedImagePayload | null | undefined> | ServedImagePayload | null | undefined;
  readonly onRef?: (ref: string) => void;
  readonly extraFetch?: BunFixtureBrowserOptions["fetch"];
}

/** Shared `withBunFixtureBrowser` fetch handler serving `/api/pane/conversation/image` and `/pane/commands`. */
export function createImageFixtureFetch(options: ImageFixtureFetchOptions): NonNullable<BunFixtureBrowserOptions["fetch"]> {
  return async (request, url, root) => {
    if (options.extraFetch) {
      const handled = await options.extraFetch(request, url, root);
      if (handled) return handled;
    }
    if (url.pathname === "/api/pane/conversation/image") {
      const ref = url.searchParams.get("ref") ?? "";
      options.onRef?.(ref);
      return imageEndpointResponse(await options.resolveImage(ref, url));
    }
    if (url.pathname.endsWith("/pane/commands")) return Response.json({ commands: [] });
    return null;
  };
}

/** Routes `/api/pane/conversation?*` on `page` to return the given fixture conversation. */
export async function routeConversation(
  page: Page,
  conversation: ConversationResponse | (() => ConversationResponse),
): Promise<void> {
  await page.route("**/api/pane/conversation?*", (route) =>
    route.fulfill({ json: typeof conversation === "function" ? conversation() : conversation }),
  );
}

/** Records every `/pane/conversation/image` response status and content-type observed on `page`. */
export function trackServedImages(page: Page, served = new Map<string, { status: number; type: string | null }>()): Map<string, { status: number; type: string | null }> {
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.endsWith("/pane/conversation/image")) {
      served.set(url.searchParams.get("ref") ?? "", {
        status: response.status(),
        type: response.headers()["content-type"] ?? null,
      });
    }
  });
  return served;
}

export interface RecordedTranscriptImageQaOptions {
  readonly tempPrefix: string;
  readonly source: Parameters<typeof transcriptPage>[0];
  readonly prepareEvents: (root: string) => string;
  readonly resolveImage: (eventsPath: string, ref: string) => Promise<ServedImagePayload | null | undefined>;
  readonly readyText: string;
  readonly readyExact?: boolean;
  readonly expectedSize: [number, number];
  readonly expectedRefs: readonly string[];
  readonly shotPrefix: string;
  readonly passMessage: string;
}

/**
 * Runs the standard desktop + phone chat-history-fixture QA for a recorded agent transcript
 * containing one prompt image and one tool-result image.
 */
export async function runRecordedTranscriptImageQa(options: RecordedTranscriptImageQaOptions): Promise<void> {
  const served: string[] = [];
  let eventsPath = "";
  let conversation!: ConversationResponse;

  await withBunFixtureBrowser({
    tempPrefix: options.tempPrefix,
    entry: "scripts/chat-history-fixture.tsx",
    beforeServe(root) {
      eventsPath = options.prepareEvents(root);
      const { source, turns, metadata } = transcriptPage(options.source, eventsPath);
      conversation = { source, history_id: "fixture", cursor: null, turns, metadata };
    },
    fetch: createImageFixtureFetch({
      onRef: (ref) => served.push(ref),
      resolveImage: (ref) => options.resolveImage(eventsPath, ref),
    }),
  }, async ({ evidence, openPage, shot }) => {
    for (const [label, pageOptions] of [
      ["desktop", { width: 1200, height: 800 }],
      ["phone", { phone: true }],
    ] as const) {
      await openPage({
        ...pageOptions,
        checkErrors: true,
        beforeGoto: (page) => routeConversation(page, () => conversation),
      }, async ({ page }) => {
        await page.getByText(options.readyText, options.readyExact ? { exact: true } : undefined).waitFor();
        assert.deepEqual(await decodedImages(page, ".chat-turn-user .chat-user-images img"), [options.expectedSize]);
        assert.deepEqual(await decodedImages(page, ".work-block-line .work-image img"), [options.expectedSize]);
        if (evidence) {
          await shot(page, `${options.shotPrefix}-${label}.png`);
          await page.locator(".work-block-head").click();
          await page.locator(".work-row-head").first().click();
          assert.deepEqual(await decodedImages(page, ".chat-tool-images img"), [options.expectedSize]);
          await shot(page, `${options.shotPrefix}-${label}-open.png`);
        }
        console.log(`PASS ${label}: ${options.passMessage}`);
      });
    }
    assert.deepEqual([...new Set(served)].sort(), [...options.expectedRefs].sort(), "only the two recorded pictures are fetched");
  });
}
