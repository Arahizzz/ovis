/**
 * The built-in browser as an agent's browser tool (Settings, Agents, Claude Code): offered only in the desktop app
 * while its Built-in browser setting is on and the app can let agents in (not on Windows yet), with its own description and how many
 * running launches of that agent hold it now, or on a PC whose server runs a browser of its own (`server-browser`), with
 * that browser's description. The desktop bridge and the server's feature are stood in by the page.
 * UI_EVIDENCE_DIR keeps captures.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";

/** the demo's server telling this page it runs a browser of its own (server/core/socket.ts), where the page asked for it */
function serverBrowserFeature(): void {
  if (localStorage.getItem("ovis:test-server-browser") !== "1") return;
  const Demo = window.WebSocket;
  const Told = function (url: string | URL, protocols?: string | string[]) {
    const socket = new Demo(url, protocols) as WebSocket & { push(frame: Record<string, unknown>): void };
    const push = socket.push.bind(socket);
    socket.push = (frame) => push((frame.type === "features" || frame.type === "snapshot") && Array.isArray(frame.features) ? { ...frame, features: [...(frame.features as string[]), "server-browser"] } : frame);
    return socket;
  };
  for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"] as const) Object.defineProperty(Told, name, { value: Demo[name] });
  window.WebSocket = Told as unknown as typeof WebSocket;
}

async function row({ newContext, baseUrl: origin, evidence }: DemoBrowserSession, settings: Record<string, unknown>, bridge: boolean, shot: string | null, agentTools = true, server = false): Promise<string[]> {
  const context = await newContext({ viewport: { width: 1280, height: 820 }, locale: "ko-KR", colorScheme: "light" });
  await context.addInitScript((stored) => localStorage.setItem("ovis:settings", stored), JSON.stringify({ language: "ko", theme: "light", ...settings }));
  if (server) await context.addInitScript(() => localStorage.setItem("ovis:test-server-browser", "1"));
  if (bridge) await context.addInitScript((tools) => {
    (window as unknown as { ovisBrowser: unknown }).ovisBrowser = { agentTools: tools, current: async () => ({ tabs: [], results: [] }), onChange: () => () => {}, close: () => {},
      agents: async () => [{ pane: "w1-p1", kind: "claude" }, { pane: "w1-p2", kind: "codex" }] };
  }, agentTools);
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator(".conn-live").waitFor();
  await page.keyboard.press("ControlOrMeta+Shift+Comma");
  await page.getByRole("dialog").first().getByText("에이전트", { exact: true }).first().click();
  await page.getByText("Claude Code", { exact: true }).first().click();
  const select = page.getByLabel("브라우저 도구", { exact: true });
  await select.scrollIntoViewIfNeeded();
  const options = await select.locator("option").evaluateAll((all) => all.map((option) => option.textContent + ((option as HTMLOptionElement).disabled ? " (disabled)" : "")));
  if (shot !== null && server) {
    await select.selectOption("ovis");
    await page.getByText("에이전트가 이 PC가 돌리는 브라우저에서 자기 탭을 다룹니다.", { exact: false }).waitFor();
    if (evidence !== null) await page.screenshot({ path: join(evidence, shot) });
    // the Built-in browser switch itself, on the Chat page, with this PC's browser's description
    await page.getByRole("dialog").first().getByText("채팅", { exact: true }).first().click();
    await page.getByText("이 PC가 Ovis에서 시작한 에이전트를 위해 창 없는 브라우저를 돌립니다.", { exact: false }).waitFor({ state: "attached" });
    await page.getByRole("dialog").first().getByText("차단한 사이트", { exact: true }).or(page.getByRole("dialog").first().getByText("내장 브라우저", { exact: true })).last().scrollIntoViewIfNeeded();
    if (evidence !== null) await page.screenshot({ path: join(evidence, shot.replace(".png", "-switch.png")) });
  } else if (shot !== null) {
    await select.selectOption("ovis");
    await page.getByText("에이전트가 이 앱의 내장 브라우저에서 자기 탭을 조종합니다.", { exact: false }).waitFor();
    // a Codex holding it is not counted for Claude Code
    await page.getByText("지금 이 브라우저를 받아 실행 중: 1", { exact: true }).waitFor();
    if (evidence !== null) await page.screenshot({ path: join(evidence, shot) });
  }
  await context.close();
  return options;
}

await withDemoBrowser({ tempPrefix: "ovis-agent-browser-tool-demo-", prefix: "/", afterTransport: `\n<script>(${serverBrowserFeature.toString()})()</script>` }, async (session) => {
  assert.ok(!(await row(session, {}, false, null)).includes("Ovis 내장 브라우저"), "a browser outside the desktop app is not offered the built-in browser");
  assert.ok((await row(session, { agentBrowserTools: { claude: "ovis" } }, false, null)).includes("Ovis 내장 브라우저 (disabled)"), "a choice saved in the desktop app shows on another device, not to be picked");
  assert.ok(!(await row(session, { builtInBrowser: false }, true, null)).includes("Ovis 내장 브라우저"), "the desktop app with the setting off does not offer it");
  assert.ok(!(await row(session, { builtInBrowser: true }, true, null, false)).includes("Ovis 내장 브라우저"), "a desktop app that cannot let agents in (Windows) does not offer it");
  assert.ok(!(await row(session, { builtInBrowser: true, agentBrowserTools: { claude: "ovis" } }, true, null, false)).includes("Ovis 내장 브라우저"), "a choice saved before is not offered where agents cannot be let in");
  assert.ok(!(await row(session, { builtInBrowser: false, agentBrowserTools: { claude: "ovis" } }, true, null)).includes("Ovis 내장 브라우저"), "nor with the setting off");
  assert.ok((await row(session, { builtInBrowser: true }, true, "agent-built-in-browser-tool-1280-light.png")).includes("Ovis 내장 브라우저"), "the desktop app with the setting on offers it");
  assert.ok(!(await row(session, { builtInBrowser: false }, false, null, true, true)).includes("Ovis 내장 브라우저"), "a PC whose server runs a browser does not offer it with the setting off");
  assert.ok((await row(session, { builtInBrowser: true }, false, "agent-server-browser-tool-1280-light.png", true, true)).includes("Ovis 내장 브라우저"), "a PC whose server runs a browser offers it with the setting on");
});
console.log("agent built-in browser tool demo regression passed");
