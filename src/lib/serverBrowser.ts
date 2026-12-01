/**
 * The browser a PC's server runs for its agents (server/browser-host/host.ts) as the right panel shows it: the agents'
 * tabs of the selected PC, read again every few seconds while the page is in sight, and a still picture of each.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { machinePath } from "../../shared/machines.ts";
import { apiFetch } from "./api-request-id.ts";
import { useHostsBrowser } from "./desktopBrowser.ts";
import type { MachineSessionRegistry } from "./machineSession.ts";
import { getTransport, serverResourceUrl } from "./transport.ts";
import type { WebSocketLike } from "./transport.ts";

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

/** a file an agent's tab downloaded, kept on that PC (server/browser-host/host.ts ServerBrowserResult) */
export interface ServerBrowserResult {
  id: string;
  name: string;
  /** ms since the epoch */
  at: number;
  bytes: number | null;
  done: boolean;
  agent: string | null;
}

/** the server's answer as this page reads it; null when it is no list of results */
export function serverBrowserResults(value: unknown): ServerBrowserResult[] | null {
  const results = typeof value === "object" && value !== null ? (value as { results?: unknown }).results : undefined;
  if (!Array.isArray(results)) return null;
  return results.flatMap((row) => {
    const result = typeof row === "object" && row !== null ? row as Record<string, unknown> : {};
    const id = text(result["id"]), at = result["at"], bytes = result["bytes"];
    if (id === null || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof at !== "number") return [];
    return [{ id, name: text(result["name"]) ?? "download", at, bytes: typeof bytes === "number" && bytes >= 0 ? bytes : null, done: result["done"] === true, agent: text(result["agent"]) }];
  });
}

export interface ServerBrowserState {
  tabs: ServerBrowserTab[];
  results: ServerBrowserResult[];
}

/** the agents' tabs of `candidate`'s own browser and what they downloaded, while it runs one with its setting on; null otherwise or while not asked */
export function useServerBrowserTabs(candidate: string | null, sessions?: MachineSessionRegistry): ServerBrowserState | null {
  // asked only of a PC that says it runs one, once it has said so
  const hosts = useHostsBrowser(candidate, sessions);
  const machineId = hosts ? candidate : null;
  const [state, setState] = useState<ServerBrowserState | null>(null);
  useEffect(() => {
    setState(null);
    if (machineId === null) return;
    let alive = true;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      const get = <T,>(path: string, parse: (value: unknown) => T | null) => apiFetch(machinePath(machineId, path), { cache: "no-store" })
        .then(async (answer) => answer.ok ? parse(await answer.json()) : null);
      // a read that did not reach the PC keeps what is shown; only the PC's answer (none, or a list) changes it
      void Promise.all([get("browser/tabs", serverBrowserTabs), get("browser/results", serverBrowserResults)])
        .then(([tabs, results]) => { if (alive) setState(tabs === null ? null : { tabs, results: results ?? [] }); }, () => {});
    };
    read();
    const timer = setInterval(read, SERVER_BROWSER_POLL_MS);
    document.addEventListener("visibilitychange", read);
    return () => { alive = false; clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [machineId]);
  return state;
}

/** fetches a download from the PC to this device as a file, only when asked (through the relay that means its bytes) */
export async function downloadServerBrowserResult(machineId: string, result: ServerBrowserResult): Promise<boolean> {
  try {
    const url = await serverResourceUrl(machinePath(machineId, `browser/results/${result.id}`));
    const link = document.createElement("a");
    link.href = url;
    link.download = result.name;
    document.body.append(link);
    link.click();
    link.remove();
    if (url.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return true;
  } catch {
    return false;
  }
}

/**
 * The right panel's view of the selected PC's own browser: its tabs (`useServerBrowserTabs`, while `machineId` is
 * given), and the one of them shown large, while that PC still lists it.
 */
export function useServerBrowserPanel(machineId: string | null, sessions?: MachineSessionRegistry) {
  const state = useServerBrowserTabs(machineId, sessions);
  const tabs = state?.tabs ?? null;
  const [shown, setShown] = useState<{ machineId: string; id: string } | null>(null);
  const live = machineId !== null && shown?.machineId === machineId ? tabs?.find((tab) => tab.id === shown.id) ?? null : null;
  const open = useCallback((id: string) => { if (machineId !== null) setShown({ machineId, id }); }, [machineId]);
  const close = useCallback(() => setShown(null), []);
  return { tabs, results: state?.results ?? [], live, open, close };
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

export type LiveEnd = "closed" | "time" | "busy" | "none" | "large" | "lost";

export interface LiveView {
  /** the newest picture of the tab (an object URL), null before the first */
  picture: string | null;
  paused: "slow" | "idle" | null;
  ended: LiveEnd | null;
}

/**
 * The tab as it changes (server/browser-host/live.ts), while the page is in sight: its socket closes when the page is
 * hidden, so no picture is drawn for nobody, and opens again when it shows. `drawn` says the shown picture was drawn
 * (an ack, where the PC asked for them); `resume` goes on after a pause for a viewer that said nothing for a while.
 */
export function useServerBrowserLive(machineId: string, tab: string): LiveView & { drawn: () => void; resume: () => void } {
  const [view, setView] = useState<LiveView>({ picture: null, paused: null, ended: null });
  const [shown, setShown] = useState(() => document.visibilityState !== "hidden");
  const socket = useRef<WebSocketLike | null>(null);
  const acks = useRef(false);
  useEffect(() => {
    const seen = () => setShown(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  useEffect(() => {
    if (!shown) return;
    setView({ picture: null, paused: null, ended: null });
    const url = `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${machinePath(machineId, "browser/live")}?tab=${encodeURIComponent(tab)}`;
    const opened = getTransport().openSocket(url);
    opened.binaryType = "arraybuffer";
    socket.current = opened;
    let picture: string | null = null;
    let ended = false;
    opened.onmessage = (event) => {
      // a socket this view already left (hidden, another tab) tells it nothing more
      if (socket.current !== opened) return;
      if (typeof event.data !== "string") {
        const next = URL.createObjectURL(new Blob([event.data as ArrayBuffer], { type: "image/jpeg" }));
        if (picture !== null) URL.revokeObjectURL(picture);
        picture = next;
        // a picture ends a slow pause, never one for a viewer that said nothing for a while: that waits for Keep watching
        setView((before) => ({ ...before, picture: next, paused: before.paused === "idle" ? "idle" : null }));
        return;
      }
      let told: { type?: unknown; ack?: unknown; reason?: unknown };
      try {
        told = JSON.parse(event.data) as typeof told;
      } catch {
        return;
      }
      if (told.type === "hello") acks.current = told.ack === true;
      if (told.type === "paused" && (told.reason === "slow" || told.reason === "idle")) setView((before) => ({ ...before, paused: told.reason as "slow" | "idle" }));
      if (told.type === "ended") {
        ended = true;
        const reason = told.reason;
        setView((before) => ({ ...before, ended: reason === "closed" || reason === "time" || reason === "busy" || reason === "none" || reason === "large" ? reason : "lost" }));
      }
    };
    opened.onclose = () => { if (socket.current === opened && !ended) setView((before) => ({ ...before, ended: "lost" })); };
    return () => {
      ended = true;
      socket.current = null;
      opened.close();
      if (picture !== null) URL.revokeObjectURL(picture);
    };
  }, [machineId, tab, shown]);
  const say = useCallback((type: "ack" | "resume") => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ type }));
  }, []);
  const drawn = useCallback(() => { if (acks.current) say("ack"); }, [say]);
  const resume = useCallback(() => {
    setView((before) => ({ ...before, paused: null }));
    say("resume");
  }, [say]);
  return { ...view, drawn, resume };
}

export type BrowserInstall =
  | { state: "none" }
  | { state: "installing"; received: number; total: number | null }
  | { state: "ready" }
  | { state: "failed"; message: string };

/** the server's answer as this page reads it; null when it is none of its states */
export function browserInstall(value: unknown): BrowserInstall | null {
  const answer = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  switch (answer["state"]) {
    case "none": return { state: "none" };
    case "ready": return { state: "ready" };
    case "installing": return { state: "installing", received: Number(answer["received"]) || 0, total: typeof answer["total"] === "number" ? answer["total"] : null };
    case "failed": return { state: "failed", message: text(answer["message"]) ?? "" };
    default: return null;
  }
}

/** how often an install that runs is asked about again while Settings shows it */
const INSTALL_POLL_MS = 1000;

/**
 * This PC's browser as Settings shows it where the server runs one of its own (server/browser-host/install.ts): ready,
 * or none yet with a way to get it, read again while it installs. `asked` false reads nothing.
 */
export function useBrowserInstall(asked: boolean): { install: BrowserInstall | null; start: () => void } {
  const [install, setInstall] = useState<BrowserInstall | null>(null);
  const read = useCallback((init?: RequestInit) => apiFetch("/api/browser/install", { cache: "no-store", ...init })
    .then(async (answer) => answer.ok ? browserInstall(await answer.json()) : null, () => null), []);
  useEffect(() => {
    if (!asked) { setInstall(null); return; }
    let alive = true;
    void read().then((next) => { if (alive) setInstall(next); });
    return () => { alive = false; };
  }, [asked, read]);
  useEffect(() => {
    if (install?.state !== "installing") return;
    let alive = true;
    const timer = setInterval(() => void read().then((next) => { if (alive && next !== null) setInstall(next); }), INSTALL_POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [install?.state, read]);
  const start = useCallback(() => {
    setInstall({ state: "installing", received: 0, total: null });
    void read({ method: "POST" }).then((next) => { if (next !== null) setInstall(next); });
  }, [read]);
  return { install, start };
}
