import assert from "node:assert/strict";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { DEFAULT_KEY_BAR_ITEMS, KEY_BAR_LEAN_ITEMS, type KeyBarItem } from "../src/lib/keyBar.ts";
import panes from "../site/demo/fixtures/panes.json";
import { withDemoBrowser } from "./demo-browser.ts";

// What the phone key bar sends on the disposable demo (loopback only, no herdr): the same key gives the same
// bytes on every layout, a key pressed while the keyboard still composes a word sends that word first, a
// modifier held on the bar applies to a letter a keyboard composes.
interface Frame { type: string; pane_id?: string; text?: string; keys?: string[] }

const record = `<script>(() => {
  const Demo = window.WebSocket;
  window.keyBarFrames = [];
  window.WebSocket = function (url, protocols) {
    const socket = new Demo(url, protocols);
    const send = socket.send.bind(socket);
    socket.send = (raw) => {
      const frame = JSON.parse(String(raw));
      if (["input", "keys", "submit", "insert"].includes(frame.type) && !frame.automatic) window.keyBarFrames.push(frame);
      send(raw);
    };
    return socket;
  };
  for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) Object.defineProperty(window.WebSocket, name, { value: Demo[name] });
})();</script>`;

const sent = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { keyBarFrames: Frame[] }).keyBarFrames
  .map((frame) => frame.keys !== undefined ? `keys:${frame.keys.join()}` : `${frame.type}:${JSON.stringify(frame.text)}`));
const sentMore = (page: Page, count: number): Promise<unknown> => page.waitForFunction((count) =>
  (window as unknown as { keyBarFrames: Frame[] }).keyBarFrames.length >= count, count, { timeout: 5_000 });
const settled = (page: Page): Promise<void> => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const plain = (items: readonly KeyBarItem[]): KeyBarItem[] => items.filter((item) => (item.type === "key" && item.label === undefined && item.modifiers === undefined) || item.type === "modifier");
const latch = (page: Page): Promise<string | null> => page.locator('.key-bar .key[data-key="Control"]').getAttribute("data-latch");

async function openPane(context: BrowserContext, baseUrl: string, items: readonly KeyBarItem[]): Promise<{ page: Page; cdp: CDPSession; errors: string[] }> {
  await context.addInitScript(({ pane, items, main }) => {
    if (sessionStorage.getItem("seeded") !== null) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", terminalInputMode: "direct", keyBarItems: main }));
    localStorage.setItem("ovis:key-bar", JSON.stringify({ items, custom: null, history: true }));
    localStorage.setItem(`ovis:view:${pane}`, "terminal");
  }, { pane: panes.shell, items, main: plain(items) });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${baseUrl}?pane=${encodeURIComponent(panes.shell)}`);
  await page.locator(".conn-live").waitFor({ state: "attached" });
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.key-bar .key[data-key="Escape"]')?.disabled === false, undefined, { timeout: 5_000 });
  await page.locator(".xterm-helper-textarea").focus();
  return { page, cdp: await context.newCDPSession(page), errors };
}

/** A key from the bar's row, or from the arrow pad where the layout keeps it there (Lean's arrows, Enter and ^C). */
async function press(page: Page, key: string): Promise<void> {
  const row = page.locator(`.key-bar .key-bar-row .key[data-key="${key}"]`);
  if (await row.count() > 0) {
    await row.tap();
    return;
  }
  await page.locator('.key-bar .key[data-key="panel:arrows"]').tap();
  await page.locator(`.key-panel-arrows .key[data-key="${key}"]`).tap();
  await page.locator('.key-bar .key[data-key="panel:arrows"]').tap();
  await page.locator(".key-panel-arrows").waitFor({ state: "detached" });
}

await withDemoBrowser({ tempPrefix: "herdr-key-bar-input-paths-", afterTransport: `\n    ${record}` }, async ({ newContext, baseUrl }) => {
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

  // 1. One key, one set of bytes, whichever layout shows it: Lean (arrows, Enter and ^C on its pad), All keys
  // (all in the row) and a Custom bar of the person's own
  const custom: KeyBarItem[] = [{ type: "key", key: "Tab" }, { type: "key", key: "Escape" }, { type: "modifier", modifier: "ctrl" }, { type: "panel", panel: "arrows" }, { type: "key", key: "ctrl-c" }];
  const layouts: Record<string, readonly KeyBarItem[]> = { lean: KEY_BAR_LEAN_ITEMS, full: DEFAULT_KEY_BAR_ITEMS, custom };
  const results: Record<string, string[]> = {};
  for (const [name, items] of Object.entries(layouts)) {
    const context = await newContext(phone);
    try {
      const { page, errors } = await openPane(context, baseUrl, items);
      for (const key of ["Escape", "Tab", "ArrowUp", "Enter", "ctrl-c"]) await press(page, key);
      await press(page, "Control");
      await page.keyboard.type("r");
      await sentMore(page, 6);
      results[name] = await sent(page);
      assert.deepEqual(errors, [], `${name}: no page errors`);
    } finally {
      await context.close();
    }
  }
  assert.equal(results["lean"]?.length, 6, `six sends: ${JSON.stringify(results)}`);
  assert.deepEqual(results["full"], results["lean"], `All keys sends what Lean does: ${JSON.stringify(results)}`);
  assert.deepEqual(results["custom"], results["lean"], `a Custom bar sends what Lean does: ${JSON.stringify(results)}`);
  console.log(`PASS Lean, All keys and Custom send the same bytes for the same keys: ${JSON.stringify(results["lean"])}`);

  // 2. A keyboard that composes even Latin letters (predictive text) under a locked Ctrl: each letter is
  // Ctrl+ that letter at once, never the letter typed
  const composed = await newContext(phone);
  try {
    const { page, cdp, errors } = await openPane(composed, baseUrl, KEY_BAR_LEAN_ITEMS);
    await press(page, "Control");
    await press(page, "Control");
    await page.waitForFunction(() => document.querySelector('.key-bar .key[data-key="Control"]')?.getAttribute("data-latch") === "locked", undefined, { timeout: 5_000 });
    assert.equal(await page.locator('.key-bar .key[data-key="Control"] .key-lock').count(), 1, "a locked Ctrl shows its lock");
    for (let count = 1; count <= 3; count++) {
      await cdp.send("Input.imeSetComposition", { text: "c", selectionStart: 1, selectionEnd: 1 });
      await sentMore(page, count);
    }
    assert.deepEqual(await sent(page), ["keys:ctrl+c", "keys:ctrl+c", "keys:ctrl+c"], "a locked Ctrl applies to every composed letter");
    assert.equal(await latch(page), "locked", "and stays locked");
    assert.deepEqual(errors, []);
    console.log("PASS a locked Ctrl applies to letters a keyboard composes");
  } finally {
    await composed.close();
  }

  // 3. A key-bar key pressed while the keyboard still composes a syllable: the syllable goes first, once, then the key
  const syllable = await newContext(phone);
  try {
    const { page, cdp, errors } = await openPane(syllable, baseUrl, KEY_BAR_LEAN_ITEMS);
    await cdp.send("Input.imeSetComposition", { text: "가", selectionStart: 1, selectionEnd: 1 });
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.key-bar .key[data-key="Escape"]')?.disabled === false, undefined, { timeout: 5_000 });
    await press(page, "Escape");
    await sentMore(page, 2);
    await cdp.send("Input.insertText", { text: "" });
    await settled(page);
    assert.deepEqual(await sent(page), ['input:"가"', 'input:"\\u001b"'], "the syllable, then Escape, each once");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea")), true, "the terminal keeps the focus, and with it the keyboard");
    assert.deepEqual(errors, []);
    console.log("PASS a key pressed mid-syllable sends the syllable first, once, then the key");
  } finally {
    await syllable.close();
  }
});
