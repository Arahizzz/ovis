/**
 * The person's own browsers on a PC as its server finds them (GET /api/browser/own, server/browser-host/own.ts), for
 * Settings → Browser → Browser agents use: which are installed there, and how each stands for agents.
 */
import { useEffect, useState } from "react";
import { machinePath } from "../../shared/machines.ts";
import { OVIS_AGENT_BROWSER, ownBrowsersAnswer, type AgentBrowserChoice, type OwnBrowserStatus } from "../../shared/browser-own.ts";
import { apiFetch } from "./api-request-id.ts";
import { usePageVisible } from "./visibility.ts";

/** how often the list is read again while one of them is chosen: its state changes in that browser, not in this page */
export const OWN_BROWSERS_POLL_MS = 4000;

/** each PC's last answer, kept while the app runs: a page opened again is drawn as it was left, not grown when that PC answers */
const answered = new Map<string, OwnBrowserStatus[]>();

/** Tests only: the next page opens as on a PC that has not answered yet. */
export function forgetOwnBrowsersForTests(): void {
  answered.clear();
}

/**
 * `machineId`'s own browsers (null: not asked): read when the page shows, when it comes back into sight and after
 * `chosen` changes, and every few seconds while `chosen` is one of them. Null until that PC first answers; a read
 * that did not reach it, or an older server that has no such list, keeps what is shown.
 */
export function useOwnBrowsers(machineId: string | null, chosen: AgentBrowserChoice): OwnBrowserStatus[] | null {
  const [found, setFound] = useState<{ machineId: string; browsers: OwnBrowserStatus[] } | null>(null);
  const visible = usePageVisible();
  const watched = chosen !== OVIS_AGENT_BROWSER;
  useEffect(() => {
    if (machineId === null || !visible) return;
    let alive = true;
    // an answer overtaken by a later read says nothing newer than that read's
    let asked = 0;
    const read = () => {
      const mine = ++asked;
      void apiFetch(machinePath(machineId, "browser/own"), { cache: "no-store" })
        .then(async (answer) => answer.ok ? ownBrowsersAnswer(await answer.json()) : null)
        .then((answer) => {
          if (!alive || mine !== asked || answer === null) return;
          answered.set(machineId, answer.browsers);
          setFound({ machineId, browsers: answer.browsers });
        }, () => {});
    };
    read();
    const timer = watched ? setInterval(read, OWN_BROWSERS_POLL_MS) : undefined;
    return () => { alive = false; clearInterval(timer); };
  }, [machineId, visible, watched, chosen]);
  if (machineId === null) return null;
  return found !== null && found.machineId === machineId ? found.browsers : answered.get(machineId) ?? null;
}
