/**
 * A hidden recent tab's view, parsed on its return, is history: a query in it is not answered into
 * the pane and a copy request in it does not write the clipboard.
 */
import assert from "node:assert/strict";
import { withDemoBrowser } from "./demo-browser.ts";
import { pickTab } from "./tab-pick.ts";

interface Fixture {
  copies: string[];
  sent: Array<{ type: string; pane_id?: string; text?: string }>;
  sockets: Array<WebSocket & { push(frame: Record<string, unknown>): void }>;
}
declare global { interface Window { viewFixture: Fixture } }

function installViewFixture(): void {
  const state: Fixture = { copies: [], sent: [], sockets: [] };
  window.viewFixture = state;
  Object.defineProperty(navigator.clipboard, "writeText", {
    configurable: true, writable: true,
    value: (text: string) => { state.copies.push(String(text)); return Promise.resolve(); },
  });
  const Demo = window.WebSocket;
  const Recorded = function (url: string | URL, protocols?: string | string[]) {
    const socket = new Demo(url, protocols) as Fixture["sockets"][number];
    state.sockets.push(socket);
    const push = socket.push.bind(socket);
    socket.push = (frame) => {
      if (frame.type === "snapshot" && Array.isArray(frame.features)) return push({ ...frame, features: [...frame.features, "watch"] });
      if (frame.type === "watch-end") return;
      return push(frame);
    };
    const send = socket.send.bind(socket);
    socket.send = (raw) => {
      state.sent.push(JSON.parse(String(raw)));
      send(raw);
    };
    return socket;
  };
  for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"] as const) Object.defineProperty(Recorded, name, { value: Demo[name] });
  window.WebSocket = Recorded as unknown as typeof WebSocket;
}

const ESC = "\x1b", BEL = "\x07";
// A cursor-position query, a copy request ("history") and mouse tracking to see the view parsed by.
// Not a line of text: the attach's replay clears the screen 60 ms after the return, and the drawn
// rows are painted a frame after a parse, so on a loaded runner the line was cleared before any
// frame had drawn it. The mode is set as the view parses, and the replay's clear keeps it.
const VIEW = `${ESC}[6n${ESC}]52;c;aGlzdG9yeQ==${BEL}${ESC}[?1000h`;

await withDemoBrowser({
  tempPrefix: "ovis-view-replay-demo-",
  transformIndex: (html) => html.replace(/<script type="module"/, () => `<script>(${installViewFixture.toString()})()</script>\n<script type="module"`),
}, async ({ baseUrl, openPage, shot }) => {
  for (const width of [1280, 390]) {
    const phone = width === 390;
    await openPage({
      width,
      height: phone ? 800 : 900,
      phone,
      theme: "dark",
      language: "en",
      settings: { defaultView: "terminal", terminalInputMode: "direct", alertsOn: false, paneClipboard: true, releasePaneAway: false },
    }, async ({ page, errors }) => {
      const pick = await page.evaluate(async () => {
        const roster = await (await fetch("/api/machines")).json() as { machines: Array<{ id: string; snapshot?: { panes: Array<{ pane_id: string; tab_id: string; workspace_id: string }> } }> };
        const panes = roster.machines.find((machine) => machine.id === "local")?.snapshot?.panes ?? [];
        for (const pane of panes) {
          const other = panes.find((item) => item.workspace_id === pane.workspace_id && item.tab_id !== pane.tab_id);
          if (other) return { a: pane.pane_id, b: other.pane_id, tabA: pane.tab_id, tabB: other.tab_id };
        }
        return null;
      });
      assert.ok(pick, "the demo has a workspace with two tabs");
      const { a, b, tabA, tabB } = pick;
      await page.goto(`${baseUrl}?pane=${encodeURIComponent(a)}`);
      const frame = (id: string) => page.locator(`[data-layout-pane="${id}"]`);
      await frame(a).locator("[data-pane-content]").waitFor();
      const mouseMode = () => frame(a).locator(".xterm").evaluate((element) => element.classList.contains("enable-mouse-events"));
      const sentCount = () => page.evaluate(() => window.viewFixture.sent.length);
      const sentSince = (start: number) => page.evaluate((start) => window.viewFixture.sent.slice(start), start);
      const waitForSent = (type: string, start: number) => page.waitForFunction(
        ({ pane, type, start }) => window.viewFixture.sent.slice(start).some((sent) => sent.type === type && sent.pane_id === pane),
        { pane: a, type, start },
        { timeout: 10_000 },
      );
      const pushData = (type: "pty-data" | "watch-data", data: string) => page.evaluate(({ pane, type, data }) => {
        for (const socket of window.viewFixture.sockets) socket.push({ type, pane_id: pane, data });
      }, { pane: a, type, data });

      await pickTab(page, tabB!);
      await frame(b).locator("[data-pane-content]").waitFor();
      await waitForSent("watch", 0);
      await pushData("watch-data", VIEW);
      assert.equal(await mouseMode(), false, "a hidden tab keeps its view unparsed");
      const back = await sentCount();
      await pickTab(page, tabA!);
      await page.waitForFunction((pane) => document.querySelector(`[data-layout-pane="${pane}"] .xterm`)?.classList.contains("enable-mouse-events"), a, { timeout: 10_000 });
      await waitForSent("attach", back);
      // the reply xterm would type is sent as the view parses: the attach's own output, parsed after it, settles that
      await frame(a).locator("[data-pane-content]").waitFor();
      const after = await sentSince(back);
      const replies = after.filter((sent) => (sent.type === "input" || sent.type === "keys") && /\x1b\[\d+;\d+R/.test(String(sent.text ?? "")));
      assert.deepEqual(replies, [], `${width}: a query in a hidden tab's view is not answered into the pane`);
      assert.deepEqual(await page.evaluate(() => window.viewFixture.copies), [], `${width}: a copy request in a hidden tab's view does not write the clipboard`);
      await shot(page, `view-replay-${width}.png`);
      assert.deepEqual(errors, [], "no browser errors");
      console.log(`PASS ${width}: a hidden tab's view is drawn on return without answering its queries or copying`);
      if (phone) return;

      // A hidden page, an outgrown view buffer, or a focus cycle drops a recent tab's view, and
      // the terminal reset it began with. Back on that tab before its next view frame, the attach
      // starts from a reset, as any tab's does: a mode the old screen set (mouse tracking, which
      // the replay's clear keeps) does not outlive it.
      const returnsFromReset = async (label: string, away: () => Promise<void>) => {
        await pushData("pty-data", "\x1b[?1000h");
        await page.waitForFunction((pane) => document.querySelector(`[data-layout-pane="${pane}"] .xterm`)?.classList.contains("enable-mouse-events"), a, { timeout: 10_000 });
        const left = await sentCount();
        await pickTab(page, tabB!);
        await frame(b).locator("[data-pane-content]").waitFor();
        await waitForSent("watch", left);
        await away();
        const returning = await sentCount();
        await pickTab(page, tabA!);
        await waitForSent("attach", returning);
        await frame(a).locator("[data-pane-content]").waitFor();
        await page.waitForFunction((pane) => document.querySelector(`[data-layout-pane="${pane}"] .xterm`)?.classList.contains("enable-mouse-events") === false, a, { timeout: 10_000 })
          .catch(() => undefined);
        assert.equal(await mouseMode(), false, `${width}: ${label} starts again from a reset`);
        assert.deepEqual(errors, [], "no browser errors");
        console.log(`PASS ${width}: ${label} attaches from a reset`);
      };

      const visibility = (hidden: boolean) => page.evaluate((hide) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hide ? "hidden" : "visible" });
        Object.defineProperty(document, "hasFocus", { configurable: true, value: () => !hide });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
      await returnsFromReset("a recent tab whose view a hidden page dropped", async () => {
        const hiding = await sentCount();
        await visibility(true);
        await waitForSent("unwatch", hiding);
        await visibility(false);
      });
      await returnsFromReset("a recent tab whose view outgrew its buffer", () => pushData("watch-data", "x".repeat(600 * 1024)));
      await returnsFromReset("a recent tab back before its restarted view's first frame", async () => {
        const blurred = await sentCount();
        await page.evaluate(() => {
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
          window.dispatchEvent(new Event("blur"));
        });
        await waitForSent("unwatch", blurred);
        const focused = await sentCount();
        await page.evaluate(() => {
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
          window.dispatchEvent(new Event("focus"));
        });
        await waitForSent("watch", focused);
      });
    });
  }
});
