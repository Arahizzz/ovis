import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { installClock } from "./app-context.ts";
import { waitForAnimations } from "./browser-page.ts";
import { withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";

const HINT = { en: "Searches this loaded patch, including context. Content outside the patch is not searched.", ko: "불러온 이 패치를 문맥까지 포함해\u00a0검색합니다. 패치 밖의 내용은 검색하지\u00a0않습니다." } as const;
type Language = keyof typeof HINT;

async function bar(page: Page): Promise<{ count: string; place: string; hint: string; ringed: string[]; painted: string[] }> {
  return page.evaluate(() => {
    const status = document.querySelector(".repo-diff-find .find-bar-count");
    const shadow = document.querySelector(".repo-diff diffs-container")?.shadowRoot;
    const highlight = CSS.highlights.get("repo-diff-find");
    return {
      count: [...(status?.childNodes ?? [])].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join(""),
      place: document.querySelector(".repo-diff-find-place")?.textContent ?? "",
      hint: document.querySelector(".repo-diff-find .find-bar-hint")?.textContent ?? "",
      ringed: [...(shadow?.querySelectorAll<HTMLElement>("[data-line][data-find-active]") ?? [])].map((row) => `${row.dataset["lineType"]} ${row.dataset["line"]}`),
      painted: highlight ? [...highlight].map((range) => (range as Range).toString()) : [],
    };
  });
}
async function settled(page: Page, count: string, place: string, step: string): Promise<{ ringed: string[]; painted: string[] }> {
  try {
    await page.waitForFunction(([count, place]) => {
      const status = [...(document.querySelector(".repo-diff-find .find-bar-count")?.childNodes ?? [])].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("");
      const ringed = document.querySelector(".repo-diff diffs-container")?.shadowRoot?.querySelectorAll("[data-line][data-find-active]").length ?? 0;
      return status === count && (document.querySelector(".repo-diff-find-place")?.textContent ?? "") === place && ringed === (place === "" ? 0 : 1) && (CSS.highlights.get("repo-diff-find")?.size ?? 0) === (place === "" ? 0 : 1);
    }, [count, place] as const);
  } catch (error) {
    throw new Error(`${step}: the bar never said ${count} / ${place}: ${JSON.stringify(await bar(page))}`, { cause: error });
  }
  return bar(page);
}
/**
 * A sheet rising or dropping (a closed one is drawn until its slide ends, lib/sheets.ts) or a button's
 * hover fading would be caught at a moment of its own: every finite animation ends first, then any
 * transition still running is taken to its end for the shot.
 */
async function capture(session: DemoBrowserSession, page: Page, name: string, state: string): Promise<void> {
  if (!session.evidence) return;
  await waitForAnimations(page);
  await session.shot(page, `diff-find-${name}-${state}.png`, { animations: "disabled" });
}
/**
 * The page's clock is Playwright's (installed before the load, it runs on its own): run past the demo's
 * one-shot turn completion (site/demo/transport.ts, 4500 ms after load), so every shot shows its
 * finished status, and its finish droplet is not drawn, as in terminal-keyboard-demo-regression.ts.
 */
async function pastDemoTurn(page: Page): Promise<void> {
  await page.clock.runFor(5_000);
  await page.addStyleTag({ content: ".droplet { visibility: hidden !important; }" });
}
async function openDiff(page: Page, phone: boolean, path: string): Promise<void> {
  if (!(await page.getByRole("dialog", { name: "Files", exact: true }).isVisible())) {
    if (phone) {
      await page.locator(".header-more-button").tap();
      await page.getByRole("dialog", { name: "More", exact: true }).getByRole("button", { name: "Browse files", exact: true }).tap();
    } else await page.locator(".header-files-button").click();
    await page.getByRole("dialog", { name: "Files", exact: true }).waitFor();
    await page.getByRole("button", { name: "Changes", exact: true }).click();
  }
  await page.locator(".repo-changes:not([aria-busy='true']) .repo-change").first().waitFor();
  await page.locator(".repo-change").filter({ has: page.locator(".repo-change-path", { hasText: path }) }).first().click();
  await page.locator(".repo-diff-viewer").waitFor();
}
async function rows(page: Page): Promise<void> {
  await page.waitForFunction(() => (document.querySelector(".repo-diff diffs-container")?.shadowRoot?.querySelectorAll("[data-line]").length ?? 0) > 0);
}

async function check(session: DemoBrowserSession, width: 390 | 1440, theme: "light" | "dark", language: Language): Promise<void> {
  const phone = width === 390;
  const name = `${width}-${theme}${language === "ko" ? "-ko" : ""}`;
  const label = `${width}px ${theme} ${language}`;
  await session.openPage({
    width,
    theme,
    language: "en",
    preserveSettings: true,
    contextOptions: { locale: language === "ko" ? "ko-KR" : "en-US" },
    timeoutMs: 20_000,
    consoleErrors: true,
    beforeGoto: async (page) => { await installClock(page); },
    checkErrors: label,
  }, async ({ page }) => {
    const shot = (state: string) => capture(session, page, name, state);
    await pastDemoTurn(page);
    await openDiff(page, phone, "src/money.ts");
    if (language === "ko") {
      await page.evaluate((theme) => localStorage.setItem("ovis:settings", JSON.stringify({ language: "ko", theme })), theme);
      await page.reload();
      await pastDemoTurn(page);
      await page.locator(".repo-diff-viewer").waitFor();
    }
    await rows(page);
    const findButton = page.locator(".repo-diff-group .repo-diff-action").first();
    const query = page.locator(".repo-diff-find input");
    const [previous, next] = [page.locator(".repo-diff-find .find-bar-controls button").nth(0), page.locator(".repo-diff-find .find-bar-controls button").nth(1)];
    assert.equal(await findButton.getAttribute("aria-label"), language === "ko" ? "변경 내용에서 찾기" : "Find in diff", `${label}: the header's first action is Find`);
    await shot("rest");
    if (!phone) {
      await findButton.hover();
      await shot("hover");
    }

    // the diff and file requests the page makes while it searches: none (the demo's transport answers /api/ in the page; the app's own polling goes on)
    await page.evaluate(() => {
      const record = window as unknown as { findRequests: string[] };
      record.findRequests = [];
      const own = window.fetch;
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (/\/workspace\/diff\/|\/fs\//.test(url)) record.findRequests.push(url);
        return own(input, init);
      }) as typeof window.fetch;
    });
    if (!phone) {
      const palette = page.locator(".command-palette input");
      await page.keyboard.press("ControlOrMeta+Shift+K");
      await palette.waitFor();
      await page.keyboard.press("ControlOrMeta+f");
      await page.keyboard.type("amount");
      assert.equal(await palette.inputValue(), "amount", `${label}: the palette keeps what was typed`);
      assert.equal(await query.count(), 0, `${label}: Find stays closed under the palette`);
      await page.keyboard.press("Escape");
      await palette.waitFor({ state: "detached" });
      await page.locator(".repo-diff-viewer").waitFor();
    }
    if (phone) await findButton.tap();
    else await page.keyboard.press("ControlOrMeta+f");
    await query.waitFor();
    assert.equal(await query.evaluate((input) => input === document.activeElement), true, `${label}: the query has the focus`);
    assert.equal(await page.locator('.find-bar[aria-label="Find in terminal"]').count(), 0, `${label}: the terminal's find stays closed`);
    assert.equal(await findButton.getAttribute("aria-pressed"), "true", `${label}: Find shows as on`);
    assert.equal((await bar(page)).hint, HINT[language], `${label}: the bar says what it searches`);
    await shot("empty");
    await shot("pressed");

    if (language === "ko") {
      await query.fill("amount");
      await settled(page, "4개 중 1", "변경 없는 줄 4", `${label} first`);
      await shot("context");
      await query.press("Enter");
      await settled(page, "4개 중 2", "삭제된 줄 4", `${label} removed`);
      await shot("deleted");
      await query.press("Enter");
      await settled(page, "4개 중 3", "추가된 줄 5", `${label} added`);
      await shot("added");
      await query.fill("zzz");
      await page.locator(".repo-diff-find .find-bar-count").filter({ hasText: "검색 결과 없음" }).waitFor();
      await shot("no-match");
      await query.fill("x".repeat(300));
      await shot("long");
    } else {
      await query.fill("amount");
      let at = await settled(page, "1 of 4", "Unchanged line 4", `${label} first`);
      assert.deepEqual([at.ringed, at.painted], [["context 4"], ["amount"]], `${label}: the first hit is the unchanged line`);
      await shot("context");
      await query.press("Enter");
      at = await settled(page, "2 of 4", "Removed line 4", `${label} removed`);
      assert.deepEqual(at.ringed, ["change-deletion 4"], `${label}: the second is the removed line`);
      await shot("deleted");
      await query.press("Enter");
      at = await settled(page, "3 of 4", "Added line 5", `${label} added`);
      assert.deepEqual(at.ringed, ["change-addition 5"], `${label}: the third is an added line`);
      await shot("added");
      await query.press("Enter");
      await settled(page, "4 of 4", "Added line 7", `${label} last`);
      await query.press("Enter");
      await settled(page, "1 of 4", "Unchanged line 4", `${label} wraps forward`);
      await query.press("Shift+Enter");
      await settled(page, "4 of 4", "Added line 7", `${label} wraps back`);
      await query.press("Tab");
      assert.equal(await previous.evaluate((button) => button === document.activeElement && button.matches(":focus-visible")), true, `${label}: Tab reaches Previous, focus-visible`);
      await shot("focus");
      if (phone) await next.tap();
      else {
        await next.hover();
        await shot("hover-next");
        await page.mouse.down();
        await shot("pressed-next");
        await page.mouse.up();
      }
      await settled(page, "1 of 4", "Unchanged line 4", `${label} Next`);
      if (phone) await previous.tap();
      else await previous.click();
      await settled(page, "4 of 4", "Added line 7", `${label} Previous`);
      await query.fill("Math.abs(");
      at = await settled(page, "1 of 1", "Added line 5", `${label} punctuation`);
      assert.deepEqual(at.painted, ["Math.abs("], `${label}: the literal text is painted`);
      await query.fill("export type Cents");
      await settled(page, "1 of 1", "Unchanged line 1", `${label} context`);
      for (const absent of [".*", "[a-z]+", "AMOUNT", "zzz"]) {
        await query.fill(absent);
        await settled(page, "No matches", "", `${label} ${absent}`);
        assert.equal(await next.isDisabled(), true, `${label}: nothing to step to for ${absent}`);
      }
      await shot("no-match");
      await query.fill("x".repeat(300));
      await settled(page, "No matches", "", `${label} long`);
      const fits = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth, bar: document.querySelector(".repo-diff-find")!.getBoundingClientRect().right }));
      assert.ok(fits.page <= fits.viewport && fits.bar <= fits.viewport + 0.5, `${label}: a long query scrolls in its field: ${JSON.stringify(fits)}`);
      await shot("long");
      if (!phone) {
        await query.fill("amount");
        await settled(page, "1 of 4", "Unchanged line 4", `${label} split first`);
        await query.press("Enter");
        await page.getByRole("button", { name: "Split", exact: true }).click();
        await page.waitForFunction(() => document.querySelector(".repo-diff diffs-container")?.shadowRoot?.querySelector("pre")?.getAttribute("data-diff-type") === "split");
        at = await settled(page, "2 of 4", "Removed line 4", `${label} split`);
        assert.equal(await page.evaluate(() => document.querySelector(".repo-diff diffs-container")!.shadowRoot!.querySelector("[data-find-active]")!.closest("code")!.hasAttribute("data-deletions")), true, `${label}: split rings the old side`);
        await shot("split-deleted");
        await query.press("Enter");
        await settled(page, "3 of 4", "Added line 5", `${label} split added`);
        await shot("split-added");
        await page.getByRole("button", { name: "Unified", exact: true }).click();
        await settled(page, "3 of 4", "Added line 5", `${label} unified again`);
      }
      assert.deepEqual(await page.evaluate(() => (window as unknown as { findRequests: string[] }).findRequests), [], `${label}: searching sent no request`);
      await page.keyboard.press("Escape");
      await query.waitFor({ state: "detached" });
      await page.locator(".repo-diff-viewer").waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.closest(".repo-diff-viewer") !== null), true, `${label}: the focus stays in the viewer`);
      assert.deepEqual((await bar(page)).ringed, [], `${label}: no row stays ringed`);
      assert.equal(await findButton.getAttribute("aria-pressed"), "false", `${label}: Find shows as off`);
      await page.keyboard.press("Escape");
      await page.locator(".repo-diff-viewer").waitFor({ state: "detached" });
      await openDiff(page, phone, "docs/checkout-flow.png");
      await page.locator(".repo-diff-note").filter({ hasText: "This is a binary file; there are no lines to compare." }).waitFor();
      assert.equal(await findButton.isDisabled(), true, `${label}: Find is off for a binary file`);
      assert.equal(await findButton.getAttribute("title"), "There is no loaded patch to search.", `${label}: and says why`);
      if (!phone) {
        await page.keyboard.press("ControlOrMeta+f");
        assert.equal(await query.count(), 0, `${label}: Ctrl/Cmd+F opens nothing without a patch`);
      }
      await shot("disabled");
    }
  });
  console.log(`PASS ${label}: find counts, steps, wraps, rings and paints the match, explains its scope${language === "en" ? ", takes text literally, closes before the viewer and stays off without a patch" : ""}`);
}

/**
 * An iPad in its wide layout (#3483): the query a tap on the header's Find focuses, or a tap on the query itself,
 * is 16px while it has the focus, the size from which Safari does not zoom the page into a field, and the
 * interface's size again once the focus leaves. An interface size over 16px is kept as it is. Chromium stands
 * in for Safari here: the platform and its touch points are the ones iPadOS reports, and the size is what
 * Safari would read; its zoom itself is not exercised.
 */
async function checkIpad(session: DemoBrowserSession, width: 1180 | 820, uiFontSize: number | null): Promise<void> {
  const label = `iPad ${width}px${uiFontSize === null ? "" : ` at a ${uiFontSize}px interface`}`;
  const rest = uiFontSize === null ? "14px" : `${uiFontSize}px`;
  const armed = uiFontSize === null ? "16px" : `${uiFontSize}px`;
  await session.openPage({
    width,
    height: width === 1180 ? 820 : 1180,
    language: "en",
    theme: "dark",
    settings: uiFontSize === null ? {} : { uiFontSize },
    preserveSettings: true,
    contextOptions: { deviceScaleFactor: 2, hasTouch: true },
    timeoutMs: 20_000,
    consoleErrors: true,
    beforeGoto: async (page, context) => {
      await context.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, "platform", { configurable: true, get: () => "MacIntel" });
        Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => 5 });
      });
      await installClock(page);
    },
    checkErrors: label,
  }, async ({ page }) => {
    await pastDemoTurn(page);
    await openDiff(page, false, "src/money.ts");
    await rows(page);
    const query = page.locator(".repo-diff-find input");
    const size = () => query.evaluate((input) => getComputedStyle(input).fontSize);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).fontSize), rest, `${label}: the interface's body size`);
    await page.locator(".repo-diff-group .repo-diff-action").first().tap();
    await query.waitFor();
    assert.equal(await query.evaluate((input) => input === document.activeElement), true, `${label}: Find gives the query the focus`);
    assert.equal(await size(), armed, `${label}: the query Find focuses`);
    await capture(session, page, `ipad-${width}${uiFontSize === null ? "" : `-${uiFontSize}px`}`, "focused");
    await query.evaluate((input: HTMLElement) => input.blur());
    assert.equal(await size(), rest, `${label}: the interface size once the focus leaves`);
    await query.tap();
    assert.equal(await query.evaluate((input) => input === document.activeElement), true, `${label}: a tap gives the query the focus`);
    assert.equal(await size(), armed, `${label}: the query a tap focuses`);
  });
  console.log(`PASS ${label}: the focused Find in diff query is ${armed}, ${rest} at rest`);
}

await withDemoBrowser({
  tempPrefix: "herdr-diff-find-demo-",
  serveOptions: { extraRoots: ["/icons/"] },
}, async (session) => {
  for (const [width, theme, language] of [[1440, "dark", "en"], [1440, "light", "en"], [390, "dark", "en"], [390, "light", "en"], [390, "light", "ko"], [390, "dark", "ko"]] as const) {
    await check(session, width, theme, language);
  }
  for (const [width, uiFontSize] of [[1180, null], [820, null], [1180, 20]] as const) await checkIpad(session, width, uiFontSize);
  console.log("diff find: demo OK (count, steps, wrap, ring and paint, scope hint, literal text, Escape order, no patch, no requests, Korean, the iPad's field size)");
});
