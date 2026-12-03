import { describe, expect, test } from "bun:test";
import { paneTokenRuleMatches, paneTokenValues, type AgentRowTokens } from "./pane-tokens.ts";

describe("paneTokenValues", () => {
  const tokens = { quota: "5h 95% · Wk 67%", summary: "reviewing auth", progress: "40% 12m" };

  test("without herdr rows draws sorted non-blank non-background tokens", () => {
    expect([
      paneTokenValues(null, "claude", tokens),
      paneTokenValues(null, "claude", { progress: "40% 12m", quota: "5h 95% · Wk 67%" }),
      paneTokenValues({ rows: null, by_agent: {} }, "claude", tokens).length,
      paneTokenValues(null, null, { a: "", b: "   ", c: 3, d: null, e: " kept " }),
      paneTokenValues(null, null, undefined),
      paneTokenValues({ rows: [{ name: "quota" }], by_agent: {} }, null, {}),
      paneTokenValues(null, null, { role: " Background ", quota: "5h 95%" }),
      paneTokenValues(null, null, { role: "lead" }),
      paneTokenValues({ rows: [{ name: "role" }], by_agent: {} }, null, { role: "background" }),
    ]).toEqual([
      ["40% 12m", "5h 95% · Wk 67%", "reviewing auth"],
      paneTokenValues(null, "claude", { quota: "5h 95% · Wk 67%", progress: "40% 12m" }),
      3, ["kept"], [], [], ["5h 95%"], ["lead"], ["background"],
    ]);
  });

  test("herdr's rows choose tokens and order; agent rows replace them; first matching rule decides", () => {
    const layout: AgentRowTokens = { rows: [{ name: "summary" }, { name: "quota" }, { name: "summary" }], by_agent: { codex: [{ name: "progress" }] } };
    const ruled: AgentRowTokens = { rows: [{ name: "quota", rules: [{ starts_with: "5h", hide: false }, { contains: "%", hide: true }] }, { name: "load", rules: [{ gt: 80, hide: true }] }], by_agent: {} };
    const deduped: AgentRowTokens = { rows: [{ name: "quota", rules: [{ equals: "unknown", hide: true }] }, { name: "progress" }, { name: "quota" }], by_agent: {} };
    expect([
      paneTokenValues(layout, "claude", tokens), paneTokenValues(layout, null, tokens),
      paneTokenValues(layout, "codex", tokens), paneTokenValues(layout, "constructor", tokens),
      paneTokenValues({ rows: [], by_agent: {} }, "claude", tokens),
      paneTokenValues({ rows: null, by_agent: { codex: [] } }, "claude", tokens).length,
      paneTokenValues(ruled, null, { quota: "5h 95%", load: "90" }),
      paneTokenValues(ruled, null, { quota: "Wk 67%", load: "60" }),
      paneTokenValues(ruled, null, { quota: "unknown", load: "90%" }),
      paneTokenValues(deduped, null, { quota: "unknown", progress: "40% 12m" }),
      paneTokenValues(deduped, null, { quota: "5h 95%", progress: "40% 12m" }),
    ]).toEqual([
      ["reviewing auth", "5h 95% · Wk 67%"], ["reviewing auth", "5h 95% · Wk 67%"],
      ["40% 12m"], ["reviewing auth", "5h 95% · Wk 67%"], [], 3,
      ["5h 95%"], ["60"], ["unknown", "90%"], ["40% 12m", "unknown"], ["5h 95%", "40% 12m"],
    ]);
  });
});

describe("paneTokenRuleMatches", () => {
  test("text, numeric, and empty conditions", () => {
    for (const [rule, value, expected] of [
      [{ equals: "Local" }, "Local", true], [{ equals: "Local" }, "local", false],
      [{ equals: "Local", ignore_case: true }, "LOCAL", true], [{ equals: "Ä", ignore_case: true }, "ä", false],
      [{ contains: "WK", ignore_case: true }, "5h 95% · Wk 67%", true], [{ starts_with: "Reviewer #" }, "Reviewer #2", true],
      [{ equals: "" }, "x", false], [{ contains: "" }, "x", true], [{ starts_with: "" }, "x", true],
      [{ gt: 80 }, "90", true], [{ gt: 80 }, "80", false], [{ lt: 50 }, "4.5e1", true],
      [{ lt: 1 }, ".5", true], [{ gt: 0 }, "+3", true], [{ hide: true }, "anything", false],
    ] as const) expect(paneTokenRuleMatches(rule, value)).toBe(expected);
    for (const value of ["90%", " 90", "90 ", "NaN", "inf", "Infinity", "1e999", "", "0x10"]) expect(paneTokenRuleMatches({ gt: -1e300 }, value)).toBe(false);
  });
});
