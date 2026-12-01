/**
 * The built-in browser as an agent's browser tool (Settings, Agents, Claude Code): offered only in the desktop app
 * while its Built-in browser setting is on and the app can let agents in (not on Windows yet), with its own description and how many
 * running launches of that agent hold it now, or on a PC whose server runs a browser of its own (`server-browser`), with
 * that browser's description. The desktop bridge and the server's feature are stood in by the page.
 * UI_EVIDENCE_DIR keeps captures.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { serverBrowserFeature, withDemoBrowser, type DemoBrowserSession } from "./demo-browser.ts";

/** the demo's PC without a browser: getting one, as server/browser-host/routes.ts answers, where the page asked for it */
function browserInstallStub(): void {
  if (localStorage.getItem("ovis:test-server-browser-install") !== "1") return;
  let state: Record<string, unknown> = { state: "none" };
  const fetched = window.fetch.bind(window);
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input instanceof Request ? input.url : input), location.href).pathname !== "/api/browser/install") return fetched(input, init);
    if (init?.method === "POST") state = { state: "installing", received: 39_000_000, total: 130_000_000 };
    return Response.json(state);
  }) as typeof window.fetch;
}

/** Settings → Chat's Built-in browser row on a PC whose server runs no browser yet: the way to get one, and how far it is */
async function install({ newContext, baseUrl: origin, evidence }: DemoBrowserSession): Promise<string[]> {
  const context = await newContext({ viewport: { width: 1280, height: 820 }, locale: "ko-KR", colorScheme: "light" });
  await context.addInitScript(() => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "ko", theme: "light" }));
    localStorage.setItem("ovis:test-server-browser", "1");
    localStorage.setItem("ovis:test-server-browser-install", "1");
  });
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator(".conn-live").waitFor();
  await page.keyboard.press("ControlOrMeta+Shift+Comma");
  await page.getByRole("dialog").first().getByText("채팅", { exact: true }).first().click();
  const button = page.getByRole("button", { name: "브라우저 내려받기" });
  await button.scrollIntoViewIfNeeded();
  const told = [await page.getByText("이 PC에는 Chrome이나 Edge가 없습니다.", { exact: false }).textContent() ?? ""];
  if (evidence !== null) await page.screenshot({ path: join(evidence, "server-browser-install-1280-light.png") });
  await button.click();
  const progress = page.getByRole("button", { name: "브라우저 받는 중… 30%" });
  await progress.waitFor();
  told.push(await progress.textContent() ?? "");
  if (evidence !== null) await page.screenshot({ path: join(evidence, "server-browser-installing-1280-light.png") });
  await context.close();
  return told;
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

await withDemoBrowser({ tempPrefix: "ovis-agent-browser-tool-demo-", prefix: "/", afterTransport: `\n<script>(${serverBrowserFeature.toString()})();(${browserInstallStub.toString()})()</script>` }, async (session) => {
  assert.ok(!(await row(session, {}, false, null)).includes("Ovis 내장 브라우저"), "a browser outside the desktop app is not offered the built-in browser");
  assert.ok((await row(session, { agentBrowserTools: { claude: "ovis" } }, false, null)).includes("Ovis 내장 브라우저 (disabled)"), "a choice saved in the desktop app shows on another device, not to be picked");
  assert.ok(!(await row(session, { builtInBrowser: false }, true, null)).includes("Ovis 내장 브라우저"), "the desktop app with the setting off does not offer it");
  assert.ok(!(await row(session, { builtInBrowser: true }, true, null, false)).includes("Ovis 내장 브라우저"), "a desktop app that cannot let agents in (Windows) does not offer it");
  assert.ok(!(await row(session, { builtInBrowser: true, agentBrowserTools: { claude: "ovis" } }, true, null, false)).includes("Ovis 내장 브라우저"), "a choice saved before is not offered where agents cannot be let in");
  assert.ok(!(await row(session, { builtInBrowser: false, agentBrowserTools: { claude: "ovis" } }, true, null)).includes("Ovis 내장 브라우저"), "nor with the setting off");
  assert.ok((await row(session, { builtInBrowser: true }, true, "agent-built-in-browser-tool-1280-light.png")).includes("Ovis 내장 브라우저"), "the desktop app with the setting on offers it");
  assert.ok(!(await row(session, { builtInBrowser: false }, false, null, true, true)).includes("Ovis 내장 브라우저"), "a PC whose server runs a browser does not offer it with the setting off");
  assert.ok((await row(session, { builtInBrowser: true }, false, "agent-server-browser-tool-1280-light.png", true, true)).includes("Ovis 내장 브라우저"), "a PC whose server runs a browser offers it with the setting on");
  const told = await install(session);
  assert.ok(told[0]!.includes("Chrome for Testing"), "a PC without a browser says what it would download");
  assert.equal(told[1], "브라우저 받는 중… 30%", "the download shows how far it is");
});
console.log("agent built-in browser tool demo regression passed");
