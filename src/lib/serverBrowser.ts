/**
 * The browser a PC's server runs for its agents (server/browser-host/host.ts) as the right panel shows it: the agents'
 * tabs of the selected PC, read again every few seconds while the page is in sight, and a still picture of each.
 */
import { useEffect, useState } from "react";
import { machinePath } from "../../shared/machines.ts";
import { apiFetch } from "./api-request-id.ts";
import { useHostsBrowser } from "./desktopBrowser.ts";
import type { MachineSessionRegistry } from "./machineSession.ts";

/** how often the tabs and each card's picture are read again while they show */
export const SERVER_BROWSER_POLL_MS = 4000;

export interface ServerBrowserTab {
  id: string;
  title: string;
  /** without its query and fragment, as the server shows it */
  address: string;
  /** the pane whose agent opened it, and the agent its token was issued for */
  owner: string | null;
  agent: string | null;
}

const text = (value: unknown): string | null => typeof value === "string" ? value : null;

/** the server's answer as this page reads it; null when it is no list of tabs */
export function serverBrowserTabs(value: unknown): ServerBrowserTab[] | null {
  const tabs = typeof value === "object" && value !== null ? (value as { tabs?: unknown }).tabs : undefined;
  if (!Array.isArray(tabs)) return null;
  return tabs.flatMap((row) => {
    const tab = typeof row === "object" && row !== null ? row as Record<string, unknown> : {};
    const id = text(tab["id"]);
    return id === null || !/^[A-Za-z0-9_-]{1,64}$/.test(id) ? [] : [{ id, title: text(tab["title"]) ?? "", address: text(tab["address"]) ?? "", owner: text(tab["owner"]), agent: text(tab["agent"]) }];
  });
}

/** the agents' tabs of `candidate`'s own browser while it runs one with its setting on; null otherwise or while not asked */
export function useServerBrowserTabs(candidate: string | null, sessions?: MachineSessionRegistry): ServerBrowserTab[] | null {
  // asked only of a PC that says it runs one, once it has said so
  const hosts = useHostsBrowser(candidate, sessions);
  const machineId = hosts ? candidate : null;
  const [tabs, setTabs] = useState<ServerBrowserTab[] | null>(null);
  useEffect(() => {
    setTabs(null);
    if (machineId === null) return;
    let alive = true;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      // a read that did not reach the PC keeps the tabs shown; only the PC's answer (none, or a list) changes them
      void apiFetch(machinePath(machineId, "browser/tabs"), { cache: "no-store" })
        .then(async (answer) => answer.ok ? serverBrowserTabs(await answer.json()) : null)
        .then((next) => { if (alive) setTabs(next); }, () => {});
    };
    read();
    const timer = setInterval(read, SERVER_BROWSER_POLL_MS);
    document.addEventListener("visibilitychange", read);
    return () => { alive = false; clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [machineId]);
  return tabs;
}

/** a still picture of one of those tabs as a data URL, kept nowhere; null when the server has none */
export async function serverBrowserPicture(machineId: string, id: string): Promise<string | null> {
  try {
    const answer = await apiFetch(machinePath(machineId, `browser/tabs/${id}/picture`), { cache: "no-store" });
    if (!answer.ok || answer.headers.get("content-type") !== "image/jpeg") return null;
    const bytes = new Uint8Array(await answer.arrayBuffer());
    let binary = "";
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return `data:image/jpeg;base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}
