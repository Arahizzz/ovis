import { describe, expect, it } from "bun:test";
import { BROWSER_TOOL_SERVER, browserToolArgs, browserToolChoices, browserToolCommand, browserToolConfig, withBrowserToolArgs, withBuiltInBrowserTool } from "./browser-tools.ts";

describe("the browser tool chosen for an agent", () => {
  it("filters tool choices, builds commands, configs, CLI args, and splices before --", () => {
    expect([
      browserToolChoices({ claude: "playwright", codex: "chrome-devtools", copilot: "selenium", grok: "playwright", gjc: "playwright" }),
      browserToolCommand("chrome-devtools", "linux"),
      browserToolCommand("playwright", "win32"),
      JSON.parse(browserToolConfig("claude", "playwright", "darwin")),
      JSON.parse(browserToolConfig("copilot", "chrome-devtools", "win32")),
      browserToolArgs("claude", "playwright", "linux", "/state/browser-tools/claude-playwright.json"),
      browserToolArgs("copilot", "playwright", "linux", "/state/x.json"),
      withBrowserToolArgs(["--model", "o3", "--", "hello"], ["-c", "x"]),
      withBrowserToolArgs(["--effort", "high"], ["--mcp-config", "/f"]),
      withBrowserToolArgs([], ["--mcp-config", "/f"]),
    ]).toEqual([
      { claude: "playwright", codex: "chrome-devtools" },
      ["npx", "-y", "chrome-devtools-mcp@1.13.0", "--isolated"],
      ["cmd", "/c", "npx", "-y", "@playwright/mcp@0.0.86", "--isolated"],
      { mcpServers: { [BROWSER_TOOL_SERVER]: { type: "stdio", command: "npx", args: ["-y", "@playwright/mcp@0.0.86", "--isolated"] } } },
      { mcpServers: { [BROWSER_TOOL_SERVER]: { type: "local", command: "cmd", args: ["/c", "npx", "-y", "chrome-devtools-mcp@1.13.0", "--isolated"], tools: ["*"] } } },
      ["--mcp-config", "/state/browser-tools/claude-playwright.json"],
      ["--additional-mcp-config", "@/state/x.json"],
      ["--model", "o3", "-c", "x", "--", "hello"],
      ["--effort", "high", "--mcp-config", "/f"],
      ["--mcp-config", "/f"],
    ]);
    for (const stored of [undefined, null, "playwright", ["playwright"], { claude: "__proto__" }]) expect(browserToolChoices(stored)).toEqual({});
    const codex = browserToolArgs("codex", "playwright", "win32", "");
    expect(codex.filter((_, i) => i % 2 === 0)).toEqual(["-c", "-c"]);
    expect(codex.filter((_, i) => i % 2 === 1).map((s) => {
      const split = s.indexOf("=");
      return [s.slice(0, split), (Bun.TOML.parse(`value = ${s.slice(split + 1)}`) as { value: unknown }).value] as const;
    })).toEqual([
      [`mcp_servers.${BROWSER_TOOL_SERVER}.command`, "cmd"],
      [`mcp_servers.${BROWSER_TOOL_SERVER}.args`, ["/c", "npx", "-y", "@playwright/mcp@0.0.86", "--isolated"]],
    ]);
  });

  it("handles built-in browser tool choices, commands, and default filling", () => {
    expect([
      browserToolChoices({ claude: "ovis", copilot: "ovis", codex: "nope", omo: "ovis" }),
      browserToolChoices({ omo: "playwright" }),
      browserToolCommand("ovis", "linux"),
      browserToolCommand("ovis", "darwin", { command: ["/Applications/Ovis.app/ovis-server", "browser-cdp"], url: "http://127.0.0.1:4321", tokenFile: "/s/claude-k.token" }),
      withBuiltInBrowserTool(browserToolChoices({ claude: "none", codex: "playwright" }), true),
      withBuiltInBrowserTool({ codex: "playwright" }, true),
      withBuiltInBrowserTool({ codex: "playwright" }, false),
    ]).toEqual([
      { claude: "ovis", copilot: "ovis", omo: "ovis" },
      {},
      ["ovis-server", "browser-cdp", "--", "npx", "-y", "@playwright/mcp@0.0.86"],
      ["/Applications/Ovis.app/ovis-server", "browser-cdp", "--endpoint", "http://127.0.0.1:4321", "--token-file", "/s/claude-k.token", "--", "npx", "-y", "@playwright/mcp@0.0.86"],
      { claude: "none", codex: "playwright", copilot: "ovis", omo: "ovis" },
      { claude: "ovis", codex: "playwright", copilot: "ovis", omo: "ovis" },
      { codex: "playwright" },
    ]);
  });
});
