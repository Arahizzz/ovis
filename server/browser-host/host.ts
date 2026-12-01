/**
 * The browser a server runs itself for the agents it starts, where no desktop app is there to lend its own (a PC that
 * only runs the server): a headless Chrome or Edge of the PC (server/browser-host/chrome.ts) behind the same CDP
 * endpoint the desktop app's built-in browser has (shared/browser-cdp-door.ts), with the same tokens, and every request
 * through the policy proxy (server/browser-host/proxy.ts).
 *
 * Its one profile (sign-ins made there stay for the next agent, apart from every browser profile of the user's) is
 * shared by all agents; each connection sees and drives only the tabs its launch opened, and their popups. Commands are
 * passed to the real browser after a check, never a browser-level one that reaches past them (closing the browser, a
 * new context, another launch's tab). The browser starts when an agent first comes, and stops when no tab or
 * connection was there for IDLE_MS, when the setting is turned off, or with the server.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CDP_NOOP, CdpDoor, type AgentGrant, type CdpBack, type CdpCommand, type CdpPage, type CdpSend, type CdpSession } from "../../shared/browser-cdp-door.ts";
import { decide, shownAddress, type BrowserPolicy } from "../../shared/browser-policy.ts";
import { CdpError, ChromePipe, type CdpMessage } from "./chrome.ts";
import { PolicyProxy, type ProxyRules } from "./proxy.ts";
import { LiveViewer, MAX_VIEWERS, type LiveEndReason, type LiveLimits, type LiveSource } from "./live.ts";

export const MAX_AGENT_TABS = 8;
export const MAX_TABS = 24;
export const IDLE_MS = 10 * 60_000;
export const MEMORY_CAP = 4 * 1024 ** 3;
/** a download larger than this is cancelled, and at most MAX_DOWNLOADS are kept, the oldest going first */
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
export const MAX_DOWNLOADS = 50;
const SWEEP_MS = 30_000;

/** page-level Target methods a tab's session may take: its own frames and workers, never another launch's tab */
const PAGE_TARGET = new Set(["Target.setAutoAttach", "Target.attachToTarget", "Target.detachFromTarget", "Target.getTargetInfo"]);

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  openerId?: string;
  [key: string]: unknown;
}

/** the widest picture of a tab the right panel is sent (shared/browser-tabs.ts) */
export const PICTURE_WIDTH = 480;
/** the narrowest a live picture gets to fit the relay's size */
const SMALLEST_WIDTH = 480;
const PICTURE_WAIT_MS = 3000;

/** an agent's tab as the right panel lists it: no query or fragment of its address, which may carry a token */
export interface ServerBrowserTab {
  id: string;
  title: string;
  address: string;
  /** the pane whose agent opened it now, and the agent its token was issued for */
  owner: string | null;
  agent: string | null;
}

/** a file an agent's tab downloaded, kept on this PC in the browser's folder (the right panel's Results) */
export interface ServerBrowserResult {
  id: string;
  name: string;
  /** ms since the epoch */
  at: number;
  bytes: number | null;
  done: boolean;
  /** the pane whose agent's tab downloaded it, and the agent its token was issued for */
  owner: string | null;
  agent: string | null;
}

export interface ServerBrowserOptions {
  /** its folder in the server's state folder: the profile, and the endpoint's port file */
  dir: string;
  tokensDir: string;
  /** the browser program to start, null while this PC has none (server/browser-host/install.ts may get one) */
  program(): string | null;
  /** the shared Built-in browser setting */
  enabled(): boolean;
  /** the policy without the endpoint and the proxy, which are added to its Ovis servers */
  rules: ProxyRules;
  /** the summed memory of the browser's processes, null where it cannot be read */
  memory?(pid: number): number | null;
  /** the largest download kept (MAX_DOWNLOAD_BYTES), and how many are (MAX_DOWNLOADS) */
  maxDownloadBytes?: number;
  maxDownloads?: number;
  now?(): number;
}

const refused = (message: string, code = -32000) => new CdpError(message, code);

/** the resident memory of `root` and every process below it, from Linux's /proc; null elsewhere */
export function processTreeMemory(root: number, proc = "/proc"): number | null {
  if (!existsSync(join(proc, String(root)))) return null;
  const children = new Map<number, number[]>();
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(join(proc, name, "stat"), "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
    } catch {}
  }
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    try {
      total += Number(readFileSync(join(proc, String(pid), "statm"), "utf8").split(" ")[1]) * 4096;
    } catch {}
    pending.push(...(children.get(pid) ?? []));
  }
  return total;
}

/** one started browser, its proxy, and who owns which of its tabs */
class Running {
  readonly owners = new Map<string, string>();
  readonly targets = new Map<string, TargetInfo>();
  readonly clients = new Set<Client>();
  /** every session a client made or its pages' own (frames, workers): id -> client */
  readonly sessions = new Map<string, Client>();
  /** the server's own session on each tab it takes pictures of, kept while the tab lives */
  readonly pictures = new Map<string, Promise<string>>();
  /** tabs a picture is being taken of now */
  readonly picturing = new Set<string>();
  /** the server's own sessions (pictures, live pictures): id -> what hears their events */
  readonly own = new Map<string, (message: CdpMessage) => void>();
  /** the tabs someone watches live */
  readonly casts = new Map<string, TabCast>();
  /** the downloads of this run, newest last, each with the launch whose tab began it */
  readonly downloads = new Map<string, ServerBrowserResult & { grant: string }>();
  /** a download a launch's page told of on its own session (a frame of the page, say): its tab, before the browser tells it */
  private readonly begun = new Map<string, string>();
  /** downloads of a launch's tab refused as they began: its agent hears how they end */
  private readonly refused = new Map<string, string>();
  idleSince: number;

  constructor(readonly pipe: ChromePipe, readonly proxy: PolicyProxy, readonly policy: () => BrowserPolicy, private clock: () => number, readonly downloadDir: string, private owner: (grant: string) => string | null, private maxDownloadBytes: number, private maxDownloads: number) {
    this.idleSince = clock();
    pipe.listen((message) => this.receive(message));
  }

  /**
   * A download of an agent's tab is kept in the browser's folder, under its id (`allowAndName`), told to that launch's
   * connections as the browser tells it, and copied, once done, where a connection of the launch asked downloads to go
   * (its Playwright reads them there). One of no agent's tab, of an address refused where it began or past
   * MAX_DOWNLOAD_BYTES is cancelled; past MAX_DOWNLOADS the oldest finished one goes, and while every kept one still
   * downloads a new one is cancelled, so none ever goes on unbounded.
   */
  private download(method: string, params: Record<string, unknown>): void {
    const guid = params["guid"] as string;
    const tell = (grant: string | undefined) => { for (const client of this.clients) if (client.grant.grant === grant) client.tell({ method, params }); };
    const cancel = () => { void this.pipe.send("Browser.cancelDownload", { guid }).catch(() => {}); };
    // one refused as it began is still its agent's to hear: began, then cancelled
    const refused = this.refused.get(guid);
    if (refused !== undefined) {
      tell(refused);
      if (params["state"] === "canceled" || params["state"] === "completed") this.refused.delete(guid);
      return;
    }
    if (method === "Browser.downloadWillBegin") {
      const tab = this.owners.has(params["frameId"] as string) ? params["frameId"] as string : this.begun.get(guid);
      this.begun.delete(guid);
      const grant = tab === undefined ? undefined : this.owners.get(tab);
      const page = tab === undefined ? undefined : this.targets.get(tab)?.url;
      // a data: or blob: address is decided by the page it began on
      const origin = page === undefined ? null : (() => { try { return new URL(page).origin; } catch { return null; } })();
      const refuse = () => {
        if (grant !== undefined) {
          this.refused.set(guid, grant);
          tell(grant);
        }
        cancel();
      };
      if (grant === undefined || !decide(String(params["url"]), this.policy(), origin).allowed) return refuse();
      if (this.downloads.size >= this.maxDownloads) {
        const oldest = [...this.downloads.values()].find((kept) => kept.done);
        if (oldest === undefined) return refuse();
        this.forget(oldest.id);
      }
      const name = [...String(params["suggestedFilename"] || "download").replace(/[\\/\u0000-\u001f]/g, "_")].slice(0, 200).join("");
      this.downloads.set(guid, { id: guid, name, at: this.clock(), bytes: null, done: false, owner: this.owner(grant), agent: /^([a-z0-9-]+)-[0-9a-f]{32}$/.exec(grant)?.[1] ?? null, grant });
    } else {
      const kept = this.downloads.get(guid);
      if (kept === undefined) return;
      const total = Number(params["totalBytes"]) || 0, received = Number(params["receivedBytes"]) || 0;
      if (params["state"] === "inProgress" && Math.max(total, received) > this.maxDownloadBytes) return cancel();
      if (params["state"] === "completed") {
        Object.assign(kept, { done: true, bytes: received });
        for (const client of this.clients) if (client.grant.grant === kept.grant) client.received(join(this.downloadDir, guid), guid);
      }
    }
    tell(this.downloads.get(guid)?.grant);
    // a cancelled one is told to its agent first, then gone
    if (params["state"] === "canceled") this.forget(guid);
  }

  private forget(guid: string): void {
    this.downloads.delete(guid);
    rmSync(join(this.downloadDir, guid), { force: true });
  }

  pagesOf(grant: string): TargetInfo[] {
    return [...this.owners].flatMap(([id, owner]) => owner === grant && this.targets.has(id) ? [this.targets.get(id)!] : []);
  }

  /** a tab is a launch's: its connections are told, and attached where they asked to be */
  async adopt(targetId: string, grant: string): Promise<void> {
    this.owners.set(targetId, grant);
    if (!this.targets.has(targetId)) {
      const { targetInfo } = await this.pipe.send("Target.getTargetInfo", { targetId }) as { targetInfo: TargetInfo };
      this.targets.set(targetId, targetInfo);
    }
    for (const client of this.clients) if (client.grant.grant === grant) await client.adopted(this.targets.get(targetId)!);
  }

  private receive(message: CdpMessage): void {
    const params = message.params ?? {};
    if (message.sessionId !== undefined) {
      const client = this.sessions.get(message.sessionId);
      if (message.method === "Target.attachedToTarget" && client && typeof params["sessionId"] === "string") {
        this.sessions.set(params["sessionId"], client);
        client.child(params["sessionId"], message.sessionId);
      }
      // a page's own word of a download names its session, so the tab whose frame began it is known whichever frame it was
      if (message.method === "Page.downloadWillBegin" && client) {
        const tab = client.tabOf(message.sessionId);
        if (tab !== null && typeof params["guid"] === "string") this.begun.set(params["guid"], tab);
      }
      if (message.method === "Target.detachedFromTarget" && typeof params["sessionId"] === "string") this.sessions.delete(params["sessionId"]);
      if (client) client.tell(message);
      else this.own.get(message.sessionId)?.(message);
      return;
    }
    switch (message.method) {
      case "Target.targetCreated":
      case "Target.targetInfoChanged": {
        const info = params["targetInfo"] as TargetInfo;
        this.targets.set(info.targetId, info);
        const owner = this.owners.get(info.targetId);
        if (owner !== undefined) {
          for (const client of this.clients) if (client.grant.grant === owner) client.changed(info);
          // a watched tab on a page refused now is watched no more
          if (info.url !== "about:blank" && !decide(info.url, this.policy()).allowed) this.casts.get(info.targetId)?.end("none");
          return;
        }
        // a popup of a launch's tab is that launch's, within its limits
        const opener = info.openerId === undefined ? undefined : this.owners.get(info.openerId);
        if (message.method === "Target.targetCreated" && info.type === "page" && opener !== undefined) {
          if (this.pagesOf(opener).length >= MAX_AGENT_TABS || this.owners.size >= MAX_TABS) void this.pipe.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
          else void this.adopt(info.targetId, opener).catch(() => {});
        }
        return;
      }
      case "Target.targetDestroyed": {
        const targetId = params["targetId"] as string;
        const owner = this.owners.get(targetId);
        this.targets.delete(targetId);
        this.pictures.delete(targetId);
        this.owners.delete(targetId);
        this.casts.get(targetId)?.end();
        if (owner !== undefined) for (const client of this.clients) if (client.grant.grant === owner) client.destroyed(targetId);
        return;
      }
      case "Browser.downloadWillBegin":
      case "Browser.downloadProgress":
        this.download(message.method, params);
        return;
      case "Target.detachedFromTarget": {
        const sessionId = params["sessionId"] as string;
        const client = this.sessions.get(sessionId);
        this.sessions.delete(sessionId);
        client?.detached(sessionId, params);
        return;
      }
    }
  }
}

/**
 * One tab watched live (server/browser-host/live.ts): the browser draws its pictures (`Page.startScreencast`) while at
 * least one viewer watches, at the smallest size and quality any viewer takes, and is told to draw the next
 * (`Page.screencastFrameAck`) only once a viewer can take one.
 */
class TabCast implements LiveSource {
  private readonly viewers = new Set<LiveViewer>();
  private session: Promise<string> | null = null;
  private starts: Promise<void> = Promise.resolve();
  private started: { quality: number; width: number } | null = null;
  private held: number | null = null;
  private last: Uint8Array | null = null;
  private quality = 0;
  private width = 0;

  constructor(private running: Running, private targetId: string) {}

  add(viewer: LiveViewer): LiveSource | "busy" {
    if (this.viewers.size >= MAX_VIEWERS) return "busy";
    this.viewers.add(viewer);
    const { quality, maxWidth } = this.limits();
    if (this.session === null || quality < this.quality || maxWidth < this.width) this.restart(quality, maxWidth);
    return this;
  }

  leave(viewer: LiveViewer): void {
    if (!this.viewers.delete(viewer)) return;
    if (this.viewers.size > 0) {
      // the viewers left may take larger pictures than the one that went
      const { quality, maxWidth } = this.limits(true);
      if (quality > this.quality || maxWidth > this.width) this.restart(quality, maxWidth);
      return;
    }
    this.running.casts.delete(this.targetId);
    void this.stop();
  }

  latest(): Uint8Array | null {
    return this.last;
  }

  ready(): void {
    if (this.held === null || this.session === null) return;
    const frame = this.held;
    this.held = null;
    void this.session.then((sessionId) => this.running.pipe.send("Page.screencastFrameAck", { sessionId: frame }, sessionId)).catch(() => {});
  }

  smaller(): boolean {
    // the quality first, then the width: a page full of text is over the relay's size at 960 px even at the lowest quality
    if (this.quality > 20) this.restart(this.quality - 10, this.width);
    else if (this.width > SMALLEST_WIDTH) this.restart(this.quality, Math.max(SMALLEST_WIDTH, this.width - 160));
    else return false;
    return true;
  }

  /** the tab went away, or its page is refused now: every viewer is told */
  end(reason: LiveEndReason = "closed"): void {
    for (const viewer of [...this.viewers]) viewer.end(reason);
  }

  /** the smallest any viewer takes; a quality lowered for a picture too large is kept unless `anew` */
  private limits(anew = false): Pick<LiveLimits, "quality" | "maxWidth"> {
    const all = [...this.viewers].map((viewer) => viewer.limits);
    return { quality: Math.min(...all.map((each) => each.quality), anew ? Infinity : this.quality || Infinity), maxWidth: Math.min(...all.map((each) => each.maxWidth), anew ? Infinity : this.width || Infinity) };
  }

  /** the browser draws at these limits from now; one start after another, each with the limits asked for last */
  private restart(quality: number, maxWidth: number): void {
    this.quality = quality;
    this.width = maxWidth;
    this.held = null;
    this.session ??= this.running.pipe.send("Target.attachToTarget", { targetId: this.targetId, flatten: true }).then((answer) => {
      const sessionId = answer["sessionId"] as string;
      this.running.own.set(sessionId, (message) => this.heard(message));
      return sessionId;
    });
    const session = this.session;
    this.starts = this.starts.then(async () => {
      if (this.session !== session || (this.started?.quality === this.quality && this.started.width === this.width)) return;
      const sessionId = await session;
      const asked = { quality: this.quality, width: this.width };
      await this.running.pipe.send("Page.stopScreencast", {}, sessionId).catch(() => {});
      await this.running.pipe.send("Page.startScreencast", { format: "jpeg", quality: asked.quality, maxWidth: asked.width, maxHeight: asked.width, everyNthFrame: 1 }, sessionId);
      this.started = asked;
    }).catch(() => this.end());
  }

  private heard(message: CdpMessage): void {
    if (message.method !== "Page.screencastFrame") return;
    const params = message.params as { data: string; sessionId: number };
    const picture = Buffer.from(params.data, "base64");
    // held before any viewer takes it: a viewer without acks tells the browser to go on as it sends
    this.held = params.sessionId;
    this.last = picture;
    const taken = [...this.viewers].map((viewer) => viewer.offer(picture)).some(Boolean);
    // a viewer that can take the next one: the browser draws it now; else once one has taken this. One no viewer took
    // (too large) is not acked while the browser starts anew at a smaller size; at the smallest it is, so the viewers
    // see the pictures that are still too large and end the watch
    const smallest = this.quality <= 20 && this.width <= SMALLEST_WIDTH;
    if (taken ? [...this.viewers].some((viewer) => viewer.waiting) : smallest) this.ready();
  }

  private async stop(): Promise<void> {
    const session = this.session;
    this.session = null;
    this.started = null;
    const sessionId = session === null ? null : await session.catch(() => null);
    if (sessionId === null) return;
    this.running.own.delete(sessionId);
    await this.running.pipe.send("Page.stopScreencast", {}, sessionId).catch(() => {});
    await this.running.pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

/** one connection: the tabs of one launch */
class Client implements CdpSession {
  private discover = false;
  private autoAttach = false;
  /** this connection's sessions on its tabs: id -> target */
  private pageSessions = new Map<string, string>();
  /** where this connection asked downloads to go (Playwright's own folder), so it finds them there */
  private downloadPath: string | null = null;
  /** the sessions of frames and workers under this connection's pages: id -> tab */
  private childTabs = new Map<string, string>();

  constructor(private running: () => Promise<Running>, readonly grant: AgentGrant, private send: CdpSend) {}

  dispose(): void {
    void this.running().then((running) => {
      running.clients.delete(this);
      for (const [sessionId, client] of [...running.sessions]) {
        if (client !== this) continue;
        running.sessions.delete(sessionId);
        if (this.pageSessions.has(sessionId)) void running.pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }, () => {});
  }

  /** the tab a session of this connection is on, a frame's or worker's session by the page that has it */
  tabOf(sessionId: string): string | null {
    return this.pageSessions.get(sessionId) ?? this.childTabs.get(sessionId) ?? null;
  }

  /** a session the page's own debugger made under `parent` (a frame, a worker): on the tab its parent is on */
  child(sessionId: string, parent: string): void {
    const tab = this.tabOf(parent);
    if (tab !== null) this.childTabs.set(sessionId, tab);
  }

  /** a download of this launch is done: a copy where this connection asked downloads to go */
  received(file: string, guid: string): void {
    if (this.downloadPath === null) return;
    try {
      mkdirSync(this.downloadPath, { recursive: true });
      copyFileSync(file, join(this.downloadPath, guid));
    } catch {}
  }

  tell(message: CdpMessage): void {
    this.send({ method: message.method, params: message.params, sessionId: message.sessionId });
  }

  changed(info: TargetInfo): void {
    if (this.discover) this.send({ method: "Target.targetInfoChanged", params: { targetInfo: info } });
  }

  destroyed(targetId: string): void {
    for (const [sessionId, target] of [...this.pageSessions]) if (target === targetId) this.pageSessions.delete(sessionId);
    if (this.discover) this.send({ method: "Target.targetDestroyed", params: { targetId } });
  }

  detached(sessionId: string, params: Record<string, unknown>): void {
    this.pageSessions.delete(sessionId);
    this.send({ method: "Target.detachedFromTarget", params });
  }

  async adopted(info: TargetInfo): Promise<void> {
    if (this.discover) this.send({ method: "Target.targetCreated", params: { targetInfo: info } });
    if (this.autoAttach && ![...this.pageSessions.values()].includes(info.targetId)) await this.attach(await this.running(), info.targetId);
  }

  private own(running: Running, targetId: unknown): TargetInfo {
    const info = typeof targetId === "string" && running.owners.get(targetId) === this.grant.grant ? running.targets.get(targetId) : undefined;
    if (info === undefined) throw refused("No such target of yours.");
    return info;
  }

  /** a flat session of this connection's own on the tab: it enables its own domains and hears its own events */
  private async attach(running: Running, targetId: string): Promise<string> {
    const info = this.own(running, targetId);
    const { sessionId } = await running.pipe.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    running.sessions.set(sessionId, this);
    this.pageSessions.set(sessionId, targetId);
    this.send({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: { ...info, attached: true }, waitingForDebugger: false } });
    return sessionId;
  }

  async handle(command: CdpCommand): Promise<object> {
    const running = await this.running();
    running.clients.add(this);
    if (command.sessionId !== undefined) return this.page(running, command);
    const params = command.params ?? {};
    switch (command.method) {
      case "Browser.getVersion":
      case "Target.getBrowserContexts":
        return running.pipe.send(command.method);
      case "Target.setDiscoverTargets":
        this.discover = params["discover"] === true;
        if (this.discover) for (const info of running.pagesOf(this.grant.grant)) this.send({ method: "Target.targetCreated", params: { targetInfo: info } });
        return {};
      case "Target.setAutoAttach":
        this.autoAttach = params["autoAttach"] === true;
        if (this.autoAttach) {
          const attached = new Set(this.pageSessions.values());
          for (const info of running.pagesOf(this.grant.grant)) if (!attached.has(info.targetId)) await this.attach(running, info.targetId);
        }
        return {};
      case "Target.getTargets":
        return { targetInfos: running.pagesOf(this.grant.grant) };
      case "Target.getTargetInfo":
        return params["targetId"] === undefined ? running.pipe.send("Target.getTargetInfo") : { targetInfo: this.own(running, params["targetId"]) };
      case "Target.attachToTarget":
        return { sessionId: await this.attach(running, params["targetId"] as string) };
      case "Target.detachFromTarget": {
        const sessionId = params["sessionId"];
        if (typeof sessionId !== "string" || !this.pageSessions.has(sessionId)) throw refused(`No session ${String(sessionId)}.`);
        return running.pipe.send("Target.detachFromTarget", { sessionId });
      }
      case "Target.createTarget": {
        const url = typeof params["url"] === "string" && params["url"] !== "" ? params["url"] : "about:blank";
        if (params["browserContextId"] !== undefined) throw refused("The Ovis browser has one profile: open the tab without a browser context.");
        if (url !== "about:blank" && !decide(url, running.policy()).allowed) throw refused("That address is blocked or is not a web address.");
        if (running.pagesOf(this.grant.grant).length >= MAX_AGENT_TABS || running.owners.size >= MAX_TABS) throw refused("You have the most tabs there may be: close one first.");
        const { targetId } = await running.pipe.send("Target.createTarget", { url, ...(params["background"] === true ? { background: true } : {}) }) as { targetId: string };
        await running.adopt(targetId, this.grant.grant);
        return { targetId };
      }
      case "Target.closeTarget":
        this.own(running, params["targetId"]);
        return running.pipe.send("Target.closeTarget", { targetId: params["targetId"] });
      case "Browser.setDownloadBehavior":
        // the browser's own behaviour stays Ovis's; where this connection wants its downloads is remembered
        this.downloadPath = (params["behavior"] === "allow" || params["behavior"] === "allowAndName") && typeof params["downloadPath"] === "string" ? params["downloadPath"] : null;
        return {};
      case "Browser.getWindowForTarget":
        this.own(running, params["targetId"]);
        return running.pipe.send("Browser.getWindowForTarget", { targetId: params["targetId"] });
      default:
        if (CDP_NOOP.has(command.method)) return {};
        throw refused(`${command.method} is not offered by the Ovis browser.`, -32601);
    }
  }

  private async page(running: Running, command: CdpCommand): Promise<object> {
    const sessionId = command.sessionId!;
    if (running.sessions.get(sessionId) !== this) throw refused(`No session ${sessionId}.`);
    const params = command.params ?? {};
    const { method } = command;
    if (method === "Target.setDiscoverTargets" || method === "Page.setDownloadBehavior") return {};
    if (method.startsWith("Browser.") || (method.startsWith("Target.") && !PAGE_TARGET.has(method))) throw refused(`${method} is not offered on a tab of the Ovis browser.`);
    if ((method === "Target.attachToTarget" || method === "Target.getTargetInfo") && params["targetId"] !== undefined) this.own(running, params["targetId"]);
    if (method === "Page.navigate" && params["url"] !== "about:blank" && !decide(String(params["url"]), running.policy()).allowed) {
      return { frameId: "", errorText: "net::ERR_BLOCKED_BY_CLIENT" };
    }
    return running.pipe.send(method, params, sessionId);
  }
}

export class ServerBrowser {
  readonly door: CdpDoor;
  private running: Promise<Running> | null = null;
  /** the browser once it has started, while it runs */
  private current: Running | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;

  constructor(private options: ServerBrowserOptions) {
    this.now = options.now ?? Date.now;
    this.door = new CdpDoor(() => options.enabled() ? this.back() : null, options.tokensDir, join(options.dir, "cdp.json"));
  }

  /** whether its setting is on: the right panel shows its cards only then */
  get enabled(): boolean {
    return this.options.enabled();
  }

  /** the endpoint's port file, which the server's agent launches read (server/agent-launch.ts) */
  get portFile(): string {
    return join(this.options.dir, "cdp.json");
  }

  /** opens the endpoint; the browser itself starts when an agent first comes */
  async start(): Promise<void> {
    await this.door.start();
    this.timer ??= setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref?.();
  }

  stop(keep = true): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.door.stop(keep);
    this.close();
  }

  get started(): boolean {
    return this.running !== null;
  }

  /** closes the browser (its tabs go with it); the next agent that comes starts it again */
  close(): void {
    const running = this.running;
    this.running = null;
    this.ended(this.current);
    void running?.then((each) => {
      each.pipe.close();
      each.proxy.stop();
    }, () => {});
  }

  /** the agents' tabs while the browser runs; none when it does not, which this never starts */
  async tabs(): Promise<ServerBrowserTab[]> {
    const running = await this.running?.catch(() => null);
    if (!running) return [];
    return [...running.owners].flatMap(([targetId, grant]) => {
      const info = running.targets.get(targetId);
      if (info === undefined) return [];
      const decision = decide(info.url, running.policy());
      const owner = this.paneOf(grant);
      // before a page names itself the browser titles it by its whole address, query included, which may carry a token
      const title = info.title === info.url || info.title === info.url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "") ? "" : info.title;
      return [{ id: targetId, title, address: decision.allowed ? shownAddress(decision) : "", owner, agent: /^([a-z0-9-]+)-[0-9a-f]{32}$/.exec(grant)?.[1] ?? null }];
    });
  }

  /** the pane a launch's token is beside now */
  private paneOf(grant: string): string | null {
    try {
      return readFileSync(join(this.options.tokensDir, `${grant}.pane`), "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  /** what the agents' tabs downloaded while the browser runs, newest first */
  async results(): Promise<ServerBrowserResult[]> {
    const running = await this.running?.catch(() => null);
    return running ? [...running.downloads.values()].reverse().map(({ grant: _grant, ...result }) => result) : [];
  }

  /** where a finished download is, and its name; null for none */
  async resultFile(id: string): Promise<{ path: string; name: string } | null> {
    const running = await this.running?.catch(() => null);
    const kept = running?.downloads.get(id);
    return running && kept?.done ? { path: join(running.downloadDir, id), name: kept.name } : null;
  }

  /** a small JPEG of an agent's tab as it is now, at most PICTURE_WIDTH wide; null for no such tab or no picture */
  async picture(targetId: string): Promise<Blob | null> {
    const running = await this.running?.catch(() => null);
    const info = running?.targets.get(targetId);
    // a tab the list shows no address of (its page refused) is not pictured either; one picture of a tab at a time
    if (!running || !running.owners.has(targetId) || info === undefined || running.picturing.has(targetId)) return null;
    if (info.url !== "about:blank" && !decide(info.url, running.policy()).allowed) return null;
    let session = running.pictures.get(targetId);
    if (session === undefined) {
      session = running.pipe.send("Target.attachToTarget", { targetId, flatten: true }).then((answer) => answer["sessionId"] as string);
      running.pictures.set(targetId, session);
      session.catch(() => running.pictures.delete(targetId));
    }
    // a tab held by a dialog answers no picture: it is given up after PICTURE_WAIT_MS, never held as long as the request
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), PICTURE_WAIT_MS); });
    running.picturing.add(targetId);
    const taking = this.takePicture(running, session);
    // the tab's next picture waits for this one's answer from the browser, however late
    void taking.then((picture) => {
      running.picturing.delete(targetId);
      // a session the browser ended (its renderer gone) is made anew for the next picture
      if (picture === null && running.pictures.get(targetId) === session) running.pictures.delete(targetId);
    });
    try {
      return await Promise.race([taking, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A viewer of an agent's tab as it changes (server/browser-host/live.ts), within `limits`: it finds no tab when the
   * browser does not run, the tab is no agent's or its page is refused, and `busy` past MAX_VIEWERS.
   */
  viewer(tab: string, limits: LiveLimits): LiveViewer {
    return new LiveViewer(tab, limits, (viewer) => {
      const running = this.current;
      const info = running?.targets.get(tab);
      if (!running || !running.owners.has(tab) || info === undefined) return "none";
      if (info.url !== "about:blank" && !decide(info.url, running.policy()).allowed) return "none";
      let cast = running.casts.get(tab);
      if (cast === undefined) {
        cast = new TabCast(running, tab);
        running.casts.set(tab, cast);
      }
      return cast.add(viewer);
    });
  }

  private async takePicture(running: Running, session: Promise<string>): Promise<Blob | null> {
    try {
      const sessionId = await session;
      const { cssVisualViewport: view } = await running.pipe.send("Page.getLayoutMetrics", {}, sessionId) as { cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } };
      const scale = Math.min(1, PICTURE_WIDTH / Math.max(1, view.clientWidth));
      const { data } = await running.pipe.send("Page.captureScreenshot", {
        format: "jpeg", quality: 50, optimizeForSpeed: true,
        clip: { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale },
      }, sessionId) as { data: string };
      return new Blob([Buffer.from(data, "base64")], { type: "image/jpeg" });
    } catch {
      return null;
    }
  }

  private back(): CdpBack {
    return {
      version: async () => {
        const version = await (await this.ensure()).pipe.send("Browser.getVersion") as { product: string; userAgent: string; jsVersion: string };
        return { product: version.product, userAgent: version.userAgent, jsVersion: version.jsVersion };
      },
      open: (grant: AgentGrant, send: CdpSend) => new Client(() => this.ensure(), grant, send),
      pages: async (grant: AgentGrant): Promise<CdpPage[]> => (await this.ensure()).pagesOf(grant.grant).map((info) => ({ id: info.targetId, title: info.title, url: info.url })),
    };
  }

  private ensure(): Promise<Running> {
    this.running ??= this.launch();
    const running = this.running;
    // a start that failed is tried again by the next command
    running.catch(() => { if (this.running === running) this.running = null; });
    return running;
  }

  private async launch(): Promise<Running> {
    const profile = join(this.options.dir, "profile");
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    let ports: number[] = [];
    const policy = (): BrowserPolicy => {
      const base = this.options.rules.policy();
      return { ...base, ovis: [...base.ovis, ...ports.map((port) => ({ host: "localhost", port }))] };
    };
    const proxy = new PolicyProxy({ ...this.options.rules, policy });
    const proxyPort = await proxy.start();
    ports = [proxyPort, ...(this.door.address === null ? [] : [this.door.address])];
    let pipe: ChromePipe;
    try {
      const program = this.options.program();
      if (program === null) throw new Error("This PC has no browser yet: download one in Settings → Chat → Built-in browser.");
      pipe = await ChromePipe.start({ program, profile, proxyPort });
    } catch (error) {
      proxy.stop();
      throw refused(error instanceof Error ? error.message : String(error));
    }
    const downloads = join(this.options.dir, "downloads");
    // what a run before kept is no one's now: its list went with it
    rmSync(downloads, { recursive: true, force: true });
    mkdirSync(downloads, { recursive: true, mode: 0o700 });
    const running = new Running(pipe, proxy, policy, this.now, downloads, (grant) => this.paneOf(grant), this.options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES, this.options.maxDownloads ?? MAX_DOWNLOADS);
    void pipe.exited.then(() => {
      proxy.stop();
      this.ended(running);
      if (this.running !== null) void this.running.then((current) => { if (current === running) this.running = null; }, () => {});
    });
    await pipe.send("Target.setDiscoverTargets", { discover: true });
    await pipe.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    this.current = running;
    return running;
  }

  /** the browser stopped: whoever watched one of its tabs is told */
  private ended(running: Running | null): void {
    if (running === null) return;
    if (this.current === running) this.current = null;
    for (const cast of [...running.casts.values()]) cast.end();
  }

  /**
   * Once in a while: the tabs of a launch whose token was taken back close; the browser closes once no tab or
   * connection was there for IDLE_MS, or when the setting was turned off; over MEMORY_CAP its heaviest tab closes.
   */
  async sweep(): Promise<void> {
    if (this.running === null) return;
    let running: Running;
    try {
      running = await this.running;
    } catch {
      return;
    }
    if (!this.options.enabled()) return this.close();
    for (const [targetId, grant] of running.owners) {
      if (!existsSync(join(this.options.tokensDir, `${grant}.token`))) await running.pipe.send("Target.closeTarget", { targetId }).catch(() => {});
    }
    const now = this.now();
    if (running.owners.size > 0 || running.clients.size > 0) running.idleSince = now;
    else if (now - running.idleSince >= IDLE_MS) return this.close();
    const pid = running.pipe.pid;
    const used = pid === undefined ? null : (this.options.memory ?? processTreeMemory)(pid);
    if (used !== null && used > MEMORY_CAP) await this.closeHeaviest(running);
  }

  private async closeHeaviest(running: Running): Promise<void> {
    let heaviest: { targetId: string; used: number } | null = null;
    for (const targetId of running.owners.keys()) {
      try {
        const { sessionId } = await running.pipe.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
        const { usedSize } = await running.pipe.send("Runtime.getHeapUsage", {}, sessionId) as { usedSize: number };
        await running.pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        if (heaviest === null || usedSize > heaviest.used) heaviest = { targetId, used: usedSize };
      } catch {}
    }
    if (heaviest) await running.pipe.send("Target.closeTarget", { targetId: heaviest.targetId }).catch(() => {});
  }
}
