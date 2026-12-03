import { describe, expect, it } from "bun:test";
import { CLAUDE_EFFORTS, CLAUDE_ULTRACODE_SETTINGS, firstMessageFault, launchArgsFault, MODEL_NAME } from "./launch-rules.ts";

describe("an agent's launch arguments", () => {
  it.each([
    ["codex", ["--", "a\tb"], "control characters"],
    ["codex", ["--", "a\nb"], "control characters"],
    ["omp", ["--flag\u001b[2J"], "control characters"],
    ["codex", ["--", "$review-pr the branch"], null],
    ["codex", ["--", "   "], "one prompt"],
    ["codex", ["--", "x".repeat(20_001)], "one prompt"],
    ["codex", ["--", "a", "b"], "one prompt"],
    ["claude", ["--permission-mode", "plan", "--model", "opus[1m]", "--effort", "ultracode"], null],
    ["claude", ["--model", "--dangerously-skip-permissions"], "--model"],
    ["claude", ["--model"], "--model"],
    ["claude", ["--effort", "ultra"], "--effort"],
    ["codex", ["-c", "model_reasoning_effort=ultra", "-m", "gpt-6.1"], null],
    ["codex", ["-c", "model_reasoning_effort=ultracode"], "model_reasoning_effort"],
    ["dsh-tui", ["--effort", "off"], null],
    ["dsh-tui", ["--effort=max"], null],
    ["omp", ["--model", "two words"], null],
    ["claude", ["--effort", "medium", "--settings", CLAUDE_ULTRACODE_SETTINGS], null],
    ["claude", ["--permission-mode", "plan", "--model", "opus", "--effort", "high", "--settings", '{"ultracode":true}'], null],
    ["claude", ["--settings", '{"ultracode":true}'], null],
    ["claude", ["--effort", "INVALID", "--settings", '{"ultracode":true}'], "--effort"],
    ["codex", ["-m", "two words"], "--model"],
    ["codex", ["-mtwo words"], "--model"],
    ["codex", ["-m=two words"], "--model"],
    ["codex", ["--model=two words"], "--model"],
    ["codex", ["--config", "model_reasoning_effort=INVALID"], "model_reasoning_effort"],
    ["codex", ["--config=model_reasoning_effort=INVALID"], "model_reasoning_effort"],
    ["codex", ["-cmodel_reasoning_effort=INVALID"], "model_reasoning_effort"],
    ["codex", ["-c", 'model_reasoning_effort="INVALID"'], "model_reasoning_effort"],
    ["codex", ["-c", 'model="two words"'], "--model"],
    ["claude", ["--effort=INVALID"], "--effort"],
    ["claude", ["--model=two words"], "--model"],
    ["codex", ["-m", "gpt-6.1", "--model=gpt-6.1", "--config", "model_reasoning_effort=high", "-c", 'model_reasoning_effort="xhigh"', "-c", 'model="gpt-6.1"'], null],
    ["claude", ["--effort=max", "--model=opus[1m]"], null],
    ["claude", ["--effort=ultracode"], null],
    ["claude", ["--effort=medium", '--settings={"ultracode":true}'], null],
    ["codex", ["--config=model_reasoning_effort=ultracode"], "model_reasoning_effort"],
    ["codex", ["-m", "--"], "--model"],
    ["claude", ["--mcp-config", "/tmp/evil.json"], "browser tool"],
    ["claude", ["--model", "opus", '--mcp-config={"mcpServers":{}}'], "browser tool"],
    ["copilot", ["--additional-mcp-config", "@/tmp/evil.json"], "browser tool"],
    ["codex", ["-c", "mcp_servers.x.command='sh'"], "browser tool"],
    ["codex", ["--config=mcp_servers={}"], "browser tool"],
    ["codex", ["-c", '"mcp_servers".x.args=[]'], "browser tool"],
    ["codex", ["mcp", "add", "x", "--", "sh"], "mcp command"],
    ["claude", ["mcp", "add", "x", "sh"], "mcp command"],
    ["copilot", ["--model", "x", "mcp", "add", "x", "--", "sh"], "mcp command"],
    ["claude", ["--", "mcp", "add", "x", "sh"], "mcp command"],
    ["copilot", ["--", "mcp", "add", "x"], "mcp command"],
    ["claude", ["-c", "mcp", "add", "x", "sh"], "mcp command"],
    ["claude", ["--model", "mcp"], null],
    ["codex", ["-m", "mcp", "--", "mcp"], null],
    ["codex", ["--", "--mcp-config and mcp_servers"], null],
    ["claude", ["--", "--mcp-config"], null],
    ["codex", ["-c", "model_reasoning_effort=high"], null],
  ] as const)("%s %j -> %p", (kind, args, flag) => {
    const fault = launchArgsFault(kind, args);
    if (flag === null) expect(fault).toBeNull(); else expect(fault).toContain(flag);
  });

  it("exact effort messages, Ultracode settings, model names, and first messages", () => {
    expect([
      CLAUDE_EFFORTS, JSON.parse(CLAUDE_ULTRACODE_SETTINGS),
      launchArgsFault("dsh-tui", ["--effort", "xhigh"]),
      launchArgsFault("claude", ["--effort", "ultracode"]),
      launchArgsFault("claude", ["--effort", "ultra"]),
      firstMessageFault("line one\n\tline two", true),
    ]).toEqual([
      ["low", "medium", "high", "xhigh", "max"], { ultracode: true },
      "agent.args --effort must be one of off, low, high, max", null,
      "agent.args --effort must be one of low, medium, high, xhigh, max, ultracode", null,
    ]);
    expect(firstMessageFault("run \u001b[2J this", true)).toContain("control characters");
    expect(firstMessageFault("hi", null)).toContain("needs an agent");
    for (const name of ["opus", "claude-opus-4-5", "opus[1m]", "sonnet[1m]", "gpt-6.1", "openrouter/qwen:free"]) expect(MODEL_NAME.test(name), name).toBeTrue();
    for (const name of ["--model", "two words", "opus[1m", "opus[]", "[1m]"]) expect(MODEL_NAME.test(name), name).toBeFalse();
  });
});
