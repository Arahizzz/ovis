import { terminalWire } from "../../shared/agent-descriptions.ts";
import { childTier, terminalTier } from "./harnesses.ts";
import type { ToolChild } from "./ledger.ts";

export interface SidebarTurn {
  readonly key: object;
  readonly base: number;
  readonly status: "working" | "done" | "idle";
}

/** A confirmed send on a first-class local terminal wire. No read, settle, or audit on a sidebar poll. */
export function sidebarTurn(row: ToolChild | undefined, agent: string): SidebarTurn | null {
  if (!row || row.harness !== agent || row.drive !== "terminal" || row.held || row.remote || row.machine) return null;
  const turn = row.turns.at(-1);
  if (!turn?.term || turn.seq === null) return null;
  const ends = terminalWire(agent)?.turn_end;
  if (!ends?.some(source => source === "hook" || source === "sdk")) return null;
  const tier = row.principal === "device" ? terminalTier(agent) : childTier(agent, "terminal", row.version ?? null, row.sdk === true);
  if (tier === "C") return null;
  const { base, turn_end, end_from } = turn.term;
  if (turn.end === null) return { key: turn, base, status: "working" };
  if (turn_end !== "strong" || (end_from !== "sdk" && end_from !== "hook")) return null;
  return { key: turn, base, status: turn.end === "end_turn" ? "done" : "idle" };
}
