import { describe, expect, it } from "bun:test";
import { DEFAULT_SKILL_SYNTAX, SKILL_SYNTAX, skillSyntax } from "./skill-syntax.ts";
import { SUPPORTED_AGENT_KINDS } from "./supported-agents.ts";

describe("skillSyntax", () => {
  it("covers every supported agent plus cmd, omits $ for omp, and falls back to default", () => {
    expect(Object.keys(SKILL_SYNTAX).sort()).toEqual([...SUPPORTED_AGENT_KINDS, "cmd"].sort());
    for (const agent of SUPPORTED_AGENT_KINDS) expect(SKILL_SYNTAX[agent]).toBe(skillSyntax(agent));
    expect([skillSyntax("omp").skillTriggers, skillSyntax("omp").inline.includes("$")]).toEqual([["/"], false]);
    for (const agent of [null, undefined, "", "unknown", "toString"]) expect(skillSyntax(agent)).toBe(DEFAULT_SKILL_SYNTAX);
  });
});
