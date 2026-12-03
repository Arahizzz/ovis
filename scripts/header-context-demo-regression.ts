import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { appFaces } from "./app-faces.ts";
import { withDemoBrowser } from "./demo-browser.ts";

await withDemoBrowser({ tempPrefix: "ovis-header-context-", prefix: "/" }, async ({ baseUrl, evidence, openPage, shot }) => {
  for (const width of [1440, 390]) for (const theme of ["light", "dark"] as const) {
    for (const pane of [
      { id: "w1H:p1", title: "Fix the flaky retry test", agent: "Claude Code", workspace: "flaky-retry-test" },
      { id: "w1D:p1", title: "Guard the export button", agent: "Codex", workspace: "export-guard" },
    ]) {
      const label = `${width}-${theme}-${pane.workspace}`;
      await openPage({
        width,
        theme,
        language: "en",
        beforeGoto: width === 1440 ? async (_page, context) => {
          await context.addInitScript(() => sessionStorage.setItem("ovis:split", JSON.stringify({ other: { machineId: "local", paneId: "w1C:p1" }, bSide: "right", active: "a" })));
        } : undefined,
        url: `${baseUrl}?pane=${encodeURIComponent(pane.id)}`,
        checkErrors: true,
      }, async ({ page }) => {
        const title = page.locator(".context-title-text");
        await title.waitFor();
        await appFaces(page);
        const snapshot = await title.ariaSnapshot();
        const full = `${pane.agent} · workstation · ${pane.workspace} · ${pane.title} · /home/demo/.herdr/worktrees/checkout-api/${pane.workspace}`;
        if (evidence) writeFileSync(join(evidence, `${label}.txt`), snapshot);
        await shot(page, `${label}.png`, { animations: "disabled" });
        assert.ok(snapshot.includes(`group "${full}"`), `${label}: accessible title names the agent, PC, workspace, title and complete path: ${snapshot}`);
        assert.equal(await title.textContent(), pane.title, "visible text is unchanged");
        assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1, "the copy lane's hidden h1 stays the only first-level heading");
        assert.equal(await page.locator("h1.visually-hidden").textContent(), pane.title);
        await page.locator(".context-title .agent-mark svg").waitFor();
        const centres = await page.locator("header.app-header").evaluate((header) => {
          const box = header.getBoundingClientRect();
          const style = getComputedStyle(header);
          const line = (box.top + parseFloat(style.paddingTop) + box.bottom - parseFloat(style.borderBottomWidth)) / 2;
          return [...header.querySelectorAll(".context-title .agent-mark svg, .header-side .icon-button")]
            .filter((element) => element.getClientRects().length > 0)
            .map((element) => {
              const drawn = element.getBoundingClientRect();
              return { control: element.closest(".agent-mark") ? "agent mark" : element.getAttribute("aria-label"), offset: Math.round((drawn.top + drawn.height / 2 - line) * 100) / 100 };
            });
        });
        if (width === 1440) assert.ok(centres.some(({ control }) => control === "Hide workspace list"), `${label}: the sidebar's top row is in the header`);
        assert.deepEqual(centres.filter(({ offset }) => Math.abs(offset) > 0.25), [], `${label}: the agent's mark and the sidebar's top row are centred on the header's line`);
      });
      console.log(`PASS ${label}: full accessible context and one unchanged h1; the mark and the sidebar's top row on the header's line`);
    }
  }
});
