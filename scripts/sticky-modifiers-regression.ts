import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WebSocketRoute } from "playwright-core";
import { paneRead, paneSendKeys, paneSendText } from "../server/herdr/client.ts";
import { waitUntil } from "./browser-page.ts";
import { openLens } from "./header-lens.ts";
import { withLiveBrowser } from "./live-browser-harness.ts";
import { openSettingsPage } from "./settings-page.ts";

const BRACKETED_PASTE_OFF = "\x1b[?2004l";

await withLiveBrowser({ tempPrefix: "herdr-sticky-qa-" }, async ({ root, origin, createWorkspace, openPage, shot }) => {
  for (const mode of ["legacy", "kitty"] as const) {
    const made = await createWorkspace({ cwd: root, label: `ovis-test-sticky-${mode}`, focus: false });
    const pane = made.root_pane.pane_id;
    const log = join(root, `${mode}.hex`);
    const probe = resolve("scripts/fixtures/modifier-probe.py");
    await paneSendText(pane, `python3 -u '${probe}' '${log}' ${mode}`);
    await paneSendKeys(pane, ["Enter"]);
    await waitUntil(async () => (await paneRead({ paneId: pane, source: "visible" })).text.includes(`PROBE READY ${mode}`), "raw probe ready", 10_000);

    const frames: any[] = [];
    let ws: WebSocketRoute | undefined;
    await openPage({
      viewport: { width: 390, height: 844 },
      contextOptions: { isMobile: true, hasTouch: true },
      settings: { language: "en", terminalInputMode: "direct", keyBarExtras: ["alt", "shift-tab", "home-end", "page-up-down", "ctrl-d", "ctrl-z", "pipe", "tilde", "slash"] },
      storage: { [`ovis:view:${pane}`]: "terminal" },
      url: `${origin}/?pane=${encodeURIComponent(pane)}`,
      checkErrors: true,
      beforeGoto: async (page) => {
        await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
          ws = socket;
          const remote = socket.connectToServer();
          remote.onMessage((raw) => {
            const message = JSON.parse(String(raw));
            if (message.type === "error") console.log("terminal error", message);
            socket.send(raw);
          });
          socket.onMessage((raw) => {
            const frame = JSON.parse(String(raw));
            if (frame.type === "input" || frame.type === "keys") frames.push(frame);
            remote.send(raw);
          });
        });
      },
    }, async ({ page }) => {
      const settingsShortcut = await page.evaluate(() => /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent))
        ? "Meta+Shift+Comma" : "Control+Shift+Comma";
      const ctrl = page.locator('[data-key="Control"]');
      await waitUntil(async () => !(await ctrl.isDisabled()), "terminal input ready", 10_000);
      // Herdr's screen stream enables bracketed paste; exercise xterm with it disabled too.
      ws!.send(JSON.stringify({ type: "pty-data", pane_id: pane, data: BRACKETED_PASTE_OFF }));
      const input = page.locator(".xterm-helper-textarea");
      await input.focus();
      let previousMask = 0;
      const held = async (mask: number) => {
        for (const [bit, key] of [[4, "Control"], [2, "Alt"], [1, "Shift"]] as const) {
          const button = page.locator(`[data-key="${key}"]`);
          if ((mask & bit) && !(previousMask & bit)) { await button.tap(); await button.tap(); }
          else if (!(mask & bit) && (previousMask & bit)) await button.tap();
          assert.equal(await button.getAttribute("aria-pressed"), String(!!(mask & bit)));
          assert.equal(await button.getAttribute("data-latch"), mask & bit ? "locked" : null);
        }
        previousMask = mask;
        assert.equal(await input.evaluate((element) => document.activeElement === element), true, "touch toggle keeps typing focus");
      };
      const read = () => existsSync(log) ? readFileSync(log, "utf8") : "";
      for (let mask = 1; mask < 8; mask++) {
        await held(mask);
        const prefix = [mask & 4 ? "ctrl" : "", mask & 2 ? "alt" : "", mask & 1 ? "shift" : ""].filter(Boolean).join("+");
        for (const [key, name] of [["ArrowLeft", "left"], ["ArrowUp", "up"], ["ArrowRight", "right"], ["ArrowDown", "down"], ["a", "a"], ["b", "b"], ["!", "!"], ["+", "plus"], [" ", "space"], ["я", "я"], ["😀", "😀"], ["Enter", "enter"], ["Tab", "tab"], ["Backspace", "backspace"]]) {
          const before = read();
          const frameCount = frames.length;
          if (key!.startsWith("Arrow") || key === "Tab" || key === "Enter") await page.locator(`[data-key="${key}"]`).tap();
          else if (key === "Backspace") await input.press("Backspace");
          else await page.keyboard.insertText(key!); // soft-keyboard input without keydown
          await waitUntil(() => frames.length > frameCount, "modified key frame", 10_000);
          assert.equal(frames.at(-1).type, "keys");
          assert.deepEqual(frames.at(-1).keys, [`${prefix}+${name}`]);
          await waitUntil(() => read().length > before.length, "modified key received by PTY", 10_000);
          const received = Buffer.from(read().slice(before.length), "hex").toString();
          const parameter = 1 + mask;
          if (key!.startsWith("Arrow")) {
            const final = ({ ArrowLeft: "D", ArrowUp: "A", ArrowRight: "C", ArrowDown: "B" } as Record<string, string>)[key!];
            assert.equal(received, `\x1b[1;${parameter}${final}`, `${mode} ${prefix}+${name}`);
          } else if (mode === "kitty") {
            const code = ({ Enter: 13, Tab: 9, Backspace: 127 } as Record<string, number>)[key!] ?? key!.codePointAt(0);
            assert.equal(received, `\x1b[${code};${parameter}u`, `${mode} ${prefix}+${name}`);
          }
          console.log(`${mode} ${prefix}+${name}: ${Buffer.from(received).toString("hex")}`);
        }
        assert.equal(await ctrl.getAttribute("aria-pressed"), String(!!(mask & 4)));
      }
      await held(7);
      for (const [key, name] of [["Home", "home"], ["End", "end"], ["PageUp", "pageup"], ["PageDown", "pagedown"], ["BackTab", "tab"], ["pipe", "|"], ["tilde", "~"], ["slash", "/"]]) {
        const before = read();
        const frameCount = frames.length;
        await page.locator(`[data-key="${key}"]`).tap();
        await waitUntil(() => frames.length > frameCount, "optional modified key frame", 10_000);
        if (["Home", "End", "PageUp", "PageDown"].includes(key!)) {
          assert.equal(frames.at(-1).type, "input");
          assert.equal(frames.at(-1).text, ({ Home: "\x1b[1;8H", End: "\x1b[1;8F", PageUp: "\x1b[5;8~", PageDown: "\x1b[6;8~" } as Record<string, string>)[key!]);
        } else assert.deepEqual(frames.at(-1).keys, [`ctrl+alt+shift+${name}`]);
        await waitUntil(() => read().length > before.length, `optional modified ${key} received by PTY`, 10_000);
      }
      await shot(page, `sticky-${mode}-phone.png`);
      const dropBefore = read();
      const dropFrames = frames.length;
      await page.locator(".xterm").evaluate((element) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.setData("text/plain", "z");
        element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      });
      await waitUntil(() => frames.length > dropFrames && read().length > dropBefore.length, "single-character drop received", 10_000);
      assert.equal(frames[dropFrames].type, "input", "drop bypasses held modifiers");
      assert.equal(frames[dropFrames].text, "z");
      assert.equal(Buffer.from(read().slice(dropBefore.length).trim().split(/\s+/).join(""), "hex").toString(), "z");
      const pasteBefore = read();
      const pasteFrames = frames.length;
      await input.evaluate((element) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "x");
        element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      });
      await waitUntil(() => read().length > pasteBefore.length, "paste received", 10_000);
      assert.equal(frames.slice(pasteFrames).some((frame) => frame.type === "keys"), false);
      assert.equal(Buffer.from(read().slice(pasteBefore.length), "hex").toString(), "x");
      for (const text of ["한", "한글"]) {
        const imeBefore = read();
        const imeFrames = frames.length;
        await input.evaluate((element, text) => {
          const box = element as HTMLTextAreaElement;
          box.value = "";
          box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          box.value = text;
          box.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: text }));
          box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: text }));
        }, text);
        await waitUntil(() => read().length - imeBefore.length >= Buffer.byteLength(text) * 2, "IME commit received", 10_000);
        assert.equal(frames.slice(imeFrames).some((frame) => frame.type === "keys"), false, "IME commit bypasses held modifiers");
        assert.equal(Buffer.from(read().slice(imeBefore.length), "hex").toString(), text);
      }
      const burstBefore = read();
      const burstFrames = frames.length;
      await input.evaluate((element) => {
        const box = element as HTMLTextAreaElement;
        box.value = "";
        for (const text of ["한", "글"]) {
          box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          box.value += text;
          box.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: text }));
          box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: text }));
        }
      });
      await waitUntil(() => Buffer.from(read().slice(burstBefore.length), "hex").toString() === "한글", "IME burst received", 10_000);
      assert.equal(frames.slice(burstFrames).some((frame) => frame.type === "keys"), false, "consecutive IME commits bypass held modifiers");
      assert.equal(Buffer.from(read().slice(burstBefore.length), "hex").toString(), "한글");
      await held(2);
      await input.evaluate((element) => { (element as HTMLTextAreaElement).value = ""; });
      await input.focus();
      const hardwareBefore = read();
      await input.press("Control+Shift+d");
      await waitUntil(() => read().length > hardwareBefore.length, "hardware/touch combination received", 10_000);
      assert.deepEqual(frames.at(-1).keys, ["ctrl+alt+shift+d"]);
      if (mode === "kitty") assert.equal(Buffer.from(read().slice(hardwareBefore.length), "hex").toString(), "\x1b[100;8u");
      // A physical key on a non-Latin layout names the chord by its position: Korean ㅊ on KeyC
      // with a held Ctrl is Ctrl+C (an interrupt herdr encodes), not ctrl+ㅊ (a letter it types).
      const layoutBefore = read();
      const layoutFrames = frames.length;
      // keydown and keyup both: xterm waits for the keypress of a key still down and ignores typed text
      await input.evaluate((element) => {
        for (const type of ["keydown", "keyup"]) element.dispatchEvent(new KeyboardEvent(type, { key: "ㅊ", code: "KeyC", keyCode: 67, ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await waitUntil(() => frames.length > layoutFrames, "non-Latin layout chord frame", 10_000);
      assert.deepEqual(frames.at(-1).keys, ["ctrl+alt+c"], "a Korean-layout Ctrl+C with a held Alt");
      await waitUntil(() => read().length > layoutBefore.length, "non-Latin layout chord received by PTY", 10_000);
      if (mode === "kitty") assert.equal(Buffer.from(read().slice(layoutBefore.length), "hex").toString(), "\x1b[99;7u");
      // A chord the terminal cannot take now is told, not dropped in silence: the page loses
      // input readiness, the key bar greys out, and a held-modifier key typed meanwhile is
      // answered with the not-sent banner. Nothing is queued for later.
      ws!.send(JSON.stringify({ type: "input-ready", pane_id: pane, ready: false }));
      await waitUntil(() => ctrl.isDisabled(), "key bar disabled while input is not ready", 10_000);
      const notReadyFrames = frames.length;
      await page.keyboard.insertText("q");
      const notSent = page.locator(".terminal-banner", { hasText: "Not sent: the terminal is not ready for keys." });
      await notSent.waitFor({ state: "visible" });
      assert.equal(frames.slice(notReadyFrames).some((frame) => frame.type === "keys" || frame.type === "input"), false, "nothing sent while input is not ready");
      await notSent.locator(".terminal-banner-action").tap();
      await waitUntil(async () => (await notSent.count()) === 0, "not-sent banner dismissed", 10_000);
      ws!.send(JSON.stringify({ type: "input-ready", pane_id: pane, ready: true }));
      await waitUntil(async () => !(await ctrl.isDisabled()), "key bar enabled again", 10_000);
      console.log(`${mode} chord while not ready: told, not sent`);
      await page.keyboard.press(settingsShortcut);
      const settings = page.getByRole("dialog", { name: "Settings", exact: true });
      await openSettingsPage(page, "Terminal");
      await settings.getByRole("button", { name: "Edit key bar", exact: true }).tap();
      const keyBarSettings = page.getByRole("dialog", { name: "Key bar", exact: true });
      const heldModifierSettings = keyBarSettings.getByRole("group", { name: "Held modifiers", exact: true });
      await heldModifierSettings.getByRole("button", { name: "Alt", exact: true }).tap();
      await keyBarSettings.getByRole("button", { name: "Close settings", exact: true }).tap();
      assert.equal(await page.locator('[data-key="Alt"]').count(), 0);
      const plainBefore = frames.length;
      await waitUntil(async () => !(await ctrl.isDisabled()), "typing ready after settings", 10_000);
      await input.evaluate((element) => { (element as HTMLTextAreaElement).value = ""; });
      await keyBarSettings.waitFor({ state: "hidden" });
      await input.focus();
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await input.focus();
      await input.press("z");
      await waitUntil(() => frames.length > plainBefore, "typing after hiding Alt", 10_000);
      assert.equal(frames.at(-1).type, "input");
      assert.equal(frames.at(-1).text, "z");
      await page.keyboard.press(settingsShortcut);
      await openSettingsPage(page, "Terminal");
      await settings.getByRole("button", { name: "Edit key bar", exact: true }).tap();
      await heldModifierSettings.getByRole("button", { name: "Alt", exact: true }).tap();
      await keyBarSettings.getByRole("button", { name: "Close settings", exact: true }).tap();
      previousMask = 0;
      assert.equal(await page.locator('[data-key="Alt"]').getAttribute("aria-pressed"), "false");
      await openLens(page, "chat", "tap");
      await openLens(page, "terminal", "tap");
      await waitUntil(async () => !(await ctrl.isDisabled()), "terminal lens ready again", 10_000);
      for (const key of ["Control", "Alt", "Shift"]) assert.equal(await page.locator(`[data-key="${key}"]`).getAttribute("aria-pressed"), "false");
      previousMask = 0;
      ws!.send(JSON.stringify({ type: "error", code: "input_failed", message: "Terminal input could not be confirmed. Check the terminal before typing again.", pane_id: pane }));
      const refused = page.locator(".terminal-banner", { hasText: "Terminal input could not be confirmed" });
      await refused.waitFor();
      await refused.getByRole("button", { name: "Dismiss", exact: true }).tap({ timeout: 5_000 });
      await refused.waitFor({ state: "hidden" });
      assert.equal(await ctrl.isDisabled(), false, "a refused key leaves the pane ready for the next one");
      await input.focus();
      await held(7);
      await ws!.close();
      await waitUntil(async () => (await ctrl.getAttribute("aria-pressed")) === "false", "disconnect clears held Ctrl", 10_000);
      for (const key of ["Alt", "Shift"]) assert.equal(await page.locator(`[data-key="${key}"]`).getAttribute("aria-pressed"), "false");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "phone has no horizontal page overflow");
      console.log(`PASS ${mode}: seven modifier combinations, repeated keys, actual PTY bytes, touch focus, paste, IME, reset`);
    });
  }
});
