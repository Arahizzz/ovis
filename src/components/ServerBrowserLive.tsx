import type { ReactNode } from "react";
import { Bot, X } from "lucide-react";

import "./BrowserPanel.css";

import { useT } from "../lib/i18n.ts";
import { agentName } from "../lib/runtimeMove.ts";
import { useServerBrowserLive, type LiveEnd, type ServerBrowserTab } from "../lib/serverBrowser.ts";

/**
 * An agent's tab of the browser a PC's server runs (server/browser-host/host.ts) in the file panel's place, as it
 * changes: pictures the PC sends while this shows (server/browser-host/live.ts). Watched only, as the desktop app's
 * agent tab is until taken; the agent goes on meanwhile.
 */
export function ServerBrowserLive({ machineId, pcName, tab, onClose, panelStart }: { machineId: string; pcName: string | null; tab: ServerBrowserTab; onClose: () => void; panelStart?: ReactNode }) {
  const t = useT();
  const live = useServerBrowserLive(machineId, tab.id);
  const title = tab.title || tab.address;
  const ended: Record<LiveEnd, string> = {
    closed: t("This tab was closed."),
    none: t("This tab is gone."),
    busy: t("Too many devices are watching this tab."),
    time: t("Watching stopped after 30 minutes."),
    large: t("This page is too large to show through the relay."),
    lost: t("The connection to this tab was lost."),
  };
  return (
    <div className="file-panel web-panel browser-panel">
      {panelStart}
      <section className="file-viewer file-viewer-docked" aria-label={title}>
        <header className="file-viewer-header file-viewer-header-docked">
          <Bot aria-hidden="true" className="file-viewer-glyph" />
          <div className="browser-panel-address">
            <input className="input" value={tab.address} readOnly aria-label={t("Address")} />
          </div>
          <button type="button" className="icon-button file-viewer-action file-viewer-close" aria-label={t("Close")} title={t("Close")} onClick={onClose}><X aria-hidden="true" /></button>
        </header>
        <div className="browser-panel-holder">
          <span>{[tab.agent ? t("{agent} is using it", { agent: agentName(tab.agent) }) : t("An agent is using this tab"), pcName].filter(Boolean).join(" · ")}</span>
          {live.paused === "idle" && live.ended === null && <button type="button" className="btn btn-sm btn-primary" onClick={live.resume}>{t("Keep watching")}</button>}
        </div>
        {live.ended !== null && <p className="browser-panel-refused" role="status">{ended[live.ended]}</p>}
        <div className="file-viewer-body browser-panel-body">
          {live.picture !== null && <img className="browser-panel-live" src={live.picture} alt={title} draggable={false} onLoad={live.drawn} />}
        </div>
      </section>
    </div>
  );
}
