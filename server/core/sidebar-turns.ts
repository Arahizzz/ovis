import type { AgentStatus, HerdrPane } from "../../shared/protocol.ts";
import { fapSidebarTurn } from "../agent-tools/launch.ts";

/** A FAP row describes its own send, never a later prompt typed directly in the same terminal. */
export class SidebarTurns {
  private readonly superseded = new WeakSet<object>();

  forget(pane: string, agent: string | null | undefined): void {
    const turn = fapSidebarTurn(pane, agent);
    if (turn) this.superseded.add(turn.key);
  }

  observe({ pane_id, agent, agent_status, revision }: Pick<HerdrPane, "pane_id" | "agent" | "agent_status"> & { revision?: number }): void {
    const turn = fapSidebarTurn(pane_id, agent);
    if (!turn) return;
    // hc's revision counts completed turns. A chat row's base is not known until its first read.
    const otherRevision = revision !== undefined && turn.base !== Number.MAX_SAFE_INTEGER && (revision < turn.base || revision > turn.base + 1);
    // An SDK end can arrive before hc's busy report clears on the same revision. A new busy event
    // (no revision), or work after that completed turn, belongs to another prompt.
    const newWork = agent_status === "blocked" || (agent_status === "working" && revision !== turn.base);
    // hc may already have marked this finish seen on another client. A successful end is not an unread marker.
    const alreadyResting = turn.status === "done" && agent_status === "idle" && revision !== undefined && revision > turn.base;
    if (otherRevision || alreadyResting || (turn.status !== "working" && newWork)) this.superseded.add(turn.key);
  }

  shown(pane: string, agent: string | null | undefined, status: AgentStatus): AgentStatus {
    const turn = fapSidebarTurn(pane, agent);
    if (!turn || this.superseded.has(turn.key) || status === "blocked" || status === "waiting") return status;
    // An open row alone cannot undo a reader's rest: hc may keep saying working for background jobs.
    if (turn.status === "working") return status === "unknown" ? "working" : status;
    return turn.status;
  }
}
