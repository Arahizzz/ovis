/**
 * The built-in browser as an agent's browser tool (Settings, Agents, Claude Code): offered only in the desktop app
 * while its Built-in browser setting is on and the app can let agents in (not on Windows yet), with its own description and how many
 * running launches of that agent hold it now. The desktop bridge is stood in by the page.
 * UI_EVIDENCE_DIR keeps captures.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";

async function row({ newContext, baseUrl: origin, evidence }: DemoBrowserSession, settings: Record<string, unknown>, bridge: boolean, shot: string | null, agentTools = true): Promise<string[]> {
  const context = await newContext({ viewport: { width: 1280, height: 820 }, locale: "ko-KR", colorScheme: "light" });
  await context.addInitScript((stored) => localStorage.setItem("ovis:settings", stored), JSON.stringify({ language: "ko", theme: "light", ...settings }));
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
  if (shot !== null) {
    await select.selectOption("ovis");
    await page.getByText("에이전트가 이 앱의 내장 브라우저에서 자기 탭을 조종합니다.", { exact: false }).waitFor();
    // a Codex holding it is not counted for Claude Code
    await page.getByText("지금 이 브라우저를 받아 실행 중: 1", { exact: true }).waitFor();
    if (evidence !== null) await page.screenshot({ path: join(evidence, shot) });
  }
  await context.close();
  return options;
}

await withDemoBrowser({ tempPrefix: "ovis-agent-browser-tool-demo-", prefix: "/" }, async (session) => {
  assert.ok(!(await row(session, {}, false, null)).includes("Ovis 내장 브라우저"), "a browser outside the desktop app is not offered the built-in browser");
  assert.ok((await row(session, { agentBrowserTools: { claude: "ovis" } }, false, null)).includes("Ovis 내장 브라우저 (disabled)"), "a choice saved in the desktop app shows on another device, not to be picked");
  assert.ok(!(await row(session, { builtInBrowser: false }, true, null)).includes("Ovis 내장 브라우저"), "the desktop app with the setting off does not offer it");
  assert.ok(!(await row(session, { builtInBrowser: true }, true, null, false)).includes("Ovis 내장 브라우저"), "a desktop app that cannot let agents in (Windows) does not offer it");
  assert.ok(!(await row(session, { builtInBrowser: true, agentBrowserTools: { claude: "ovis" } }, true, null, false)).includes("Ovis 내장 브라우저"), "a choice saved before is not offered where agents cannot be let in");
  assert.ok(!(await row(session, { builtInBrowser: false, agentBrowserTools: { claude: "ovis" } }, true, null)).includes("Ovis 내장 브라우저"), "nor with the setting off");
  assert.ok((await row(session, { builtInBrowser: true }, true, "agent-built-in-browser-tool-1280-light.png")).includes("Ovis 내장 브라우저"), "the desktop app with the setting on offers it");
});
console.log("agent built-in browser tool demo regression passed");
