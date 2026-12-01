/**
 * A live watch of another PC's browser through this one (`/api/machines/<id>/browser/live`): a socket to that PC's
 * LIVE_PATH with its bridge token, whose messages pass both ways as they are. The pace and the limits are that PC's
 * (server/browser-host/live.ts); this one only carries the watch and ends it with either side.
 */
import { authenticatedWebSocket } from "../remote-websocket.ts";
import { LIVE_PATH, type LiveEnd, type LiveSocket } from "./live.ts";

/**
 * The other PC's live path for a watch asked for as `search`: a viewer that came through the relay is watched with the
 * relay's limits there too (`limits=relay`), as that PC sees only this one's bridge
 */
export function liveTarget(endpoint: string, search: string, relayed: boolean): string {
  const target = new URL(endpoint.replace("http:", "ws:") + LIVE_PATH);
  target.search = search;
  if (relayed) target.searchParams.set("limits", "relay");
  return target.href;
}

/** the viewer's words before the other PC answered: an ack and a resume at most */
const EARLY = 4;

export class LiveProxy implements LiveEnd {
  private upstream: WebSocket | null = null;
  private early: string[] = [];
  private closed = false;

  constructor(private url: string, private token: string) {}

  open(socket: LiveSocket): void {
    const upstream = authenticatedWebSocket(this.url, this.token);
    upstream.binaryType = "arraybuffer";
    this.upstream = upstream;
    upstream.onopen = () => {
      for (const message of this.early) upstream.send(message);
      this.early = [];
    };
    upstream.onmessage = (event) => { socket.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer)); };
    upstream.onclose = (event) => {
      if (this.closed) return;
      this.closed = true;
      socket.close(1000, event.reason || "ended");
    };
  }

  /** a viewer says only words (an ack, a resume), passed on as text */
  message(raw: string | Uint8Array): void {
    const upstream = this.upstream;
    if (this.closed || upstream === null) return;
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
    else if (this.early.length < EARLY) this.early.push(text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.upstream?.close();
  }
}
