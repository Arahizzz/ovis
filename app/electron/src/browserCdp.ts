/**
 * The built-in browser's agent tabs behind a Chrome DevTools Protocol endpoint of this PC, for the browser tool an agent
 * already has (Playwright MCP, which Ovis gives it, or its own: Puppeteer-based servers, omowright). It is not Chromium's
 * own `--remote-debugging-port`, which would hand every page of the app, the Ovis window's included, to whoever reaches
 * it: it is a browser-level CDP facade the app answers itself, and each page command goes to the tab's own in-process
 * debugger (webContents.debugger). A connection names a launch's token (tokenOwner, read again on every message, so a
 * token taken back stops it at once) and sees only that launch's agent tabs; a tab it creates is an agent tab of that
 * launch, so it shows in the right panel. Bound to 127.0.0.1, refusing any request that carries an Origin (a web page)
 * or another Host (DNS rebinding). Its port is kept across starts, so an agent started before the app restarts keeps
 * the endpoint it was given (shared/browser-tools.ts BROWSER_CDP_ENV).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import type { WebContents } from "electron";
import { BROWSER_OWNER_FILE, BROWSER_TOKEN_FILE } from "../../../shared/browser-tools.ts";
import type { AgentGrant, BrowserTab, BrowserTabs } from "./browserTabs.ts";

/** Where the endpoint's port is written while it is open; none on Windows, where agents have no way in yet. */
export function doorPath(userData: string, platform: string): string | null {
  return platform === "win32" ? null : join(userData, "browser", "cdp.json");
}

/** the launch whose token file holds `token` and the pane beside it, read now */
export function tokenOwner(tokensDir: string, token: string): AgentGrant | null {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) return null;
  const given = Buffer.from(token);
  let names: string[];
  try {
    names = readdirSync(tokensDir);
  } catch {
    return null;
  }
  for (const name of names) {
    const key = BROWSER_TOKEN_FILE.exec(name)?.[1];
    if (key === undefined) continue;
    let held: Buffer;
    try {
      held = Buffer.from(readFileSync(join(tokensDir, name), "utf8").trim());
    } catch {
      continue;
    }
    if (held.length !== given.length || !timingSafeEqual(held, given)) continue;
    // its pane is beside it; a token without one is no launch's
    try {
      const pane = readFileSync(join(tokensDir, `${key}.pane`), "utf8").trim();
      return /^[A-Za-z0-9_-]{1,120}$/.test(pane) ? { grant: key, pane } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The panes whose agents hold a token now, with the agent the token was issued for (its key's `<kind>-` prefix,
 * server/agent-launch.ts): Settings tells by them whether a running agent got this browser.
 */
export function grantedPanes(tokensDir: string): { pane: string; kind: string }[] {
  let names: string[];
  try {
    names = readdirSync(tokensDir);
  } catch {
    return [];
  }
  const granted = new Map<string, { pane: string; kind: string }>();
  for (const name of names) {
    const key = BROWSER_OWNER_FILE.exec(name)?.[1];
    const kind = key === undefined ? undefined : /^([a-z0-9-]+)-[0-9a-f]{32}$/.exec(key)?.[1];
    if (kind === undefined || !names.includes(`${key}.token`)) continue;
    try {
      const pane = readFileSync(join(tokensDir, name), "utf8").trim();
      if (/^[A-Za-z0-9_-]{1,120}$/.test(pane)) granted.set(pane, { pane, kind });
    } catch {}
  }
  return [...granted.values()];
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 16 * 1024 * 1024;
const BROWSER_TARGET = "ovis-built-in-browser";
/** the one context every agent tab is in (Playwright asserts a page has one; it is not among Target.getBrowserContexts, so clients take it for the default) */
const AGENT_CONTEXT = "ovis-agent-tabs";
/** browser-level methods answered as done without doing anything: they only tune a browser Ovis keeps to its own rules */
const NOOP = new Set(["Browser.setDownloadBehavior", "Browser.grantPermissions", "Browser.resetPermissions", "Target.activateTarget", "Target.setRemoteLocations", "Browser.setWindowBounds", "Target.exposeDevToolsProtocol", "Storage.getCookies"]);
/** page-level Target methods a tab's own debugger may take: its frames and workers, never a new page or another tab */
const PAGE_TARGET = new Set(["Target.setAutoAttach", "Target.attachToTarget", "Target.detachFromTarget", "Target.getTargetInfo", "Target.setDiscoverTargets", "Target.sendMessageToTarget"]);

interface Command { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }
type Send = (message: object) => void;

/** a minimal RFC 6455 server side: text frames in and out, ping, close */
class WsConnection {
  private buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  closed = false;
  constructor(private socket: Duplex, private onText: (text: string) => void, private onClose: () => void) {
    socket.on("data", (chunk: Buffer) => this.read(chunk));
    socket.on("close", () => this.end());
    socket.on("error", () => this.end());
  }

  send(text: string): void {
    if (this.closed) return;
    const body = Buffer.from(text, "utf8");
    const head = body.length < 126 ? Buffer.from([0x81, body.length]) : body.length < 65_536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 255]) : (() => {
      const big = Buffer.alloc(10);
      big[0] = 0x81;
      big[1] = 127;
      big.writeBigUInt64BE(BigInt(body.length), 2);
      return big;
    })();
    this.socket.write(Buffer.concat([head, body]));
  }

  close(): void {
    if (!this.closed) this.socket.end(Buffer.from([0x88, 0]));
    this.end();
  }

  private end(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.onClose();
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const first = this.buffer[0]!, second = this.buffer[1]!;
      let length = second & 127, at = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        at = 10;
      }
      // a client's frame is always masked
      if ((second & 128) === 0 || length > MAX_MESSAGE) return this.close();
      if (this.buffer.length < at + 4 + length) return;
      const mask = this.buffer.subarray(at, at + 4);
      const body = Buffer.from(this.buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < body.length; i++) body[i]! ^= mask[i % 4]!;
      this.buffer = this.buffer.subarray(at + 4 + length);
      const opcode = first & 15;
      if (opcode === 8) return this.close();
      if (opcode === 9) {
        this.socket.write(Buffer.concat([Buffer.from([0x8a, body.length]), body.subarray(0, 125)]));
        continue;
      }
      if (opcode === 1 || opcode === 0) {
        this.parts.push(body);
        if (this.parts.reduce((sum, part) => sum + part.length, 0) > MAX_MESSAGE) return this.close();
        if ((first & 128) !== 0) {
          const text = Buffer.concat(this.parts).toString("utf8");
          this.parts = [];
          this.onText(text);
        }
      }
    }
  }
}

/** one CDP client: the tabs of one launch, each attached under a session of its own */
class CdpClient {
  /** our page sessions: id -> tab */
  private pages = new Map<string, number>();
  /** sessions the page's own debugger made (its frames, workers): id -> tab */
  private children = new Map<string, number>();
  private known = new Set<number>();
  private discover = false;
  private autoAttach = false;
  private listeners = new Map<number, { contents: WebContents; message: (event: unknown, method: string, params: Record<string, unknown>, child?: string) => void; detach: () => void; release: () => void }>();
  private unlisten: () => void;
  /** each tab's own target id in Chromium, which clients take for its main frame's id (Playwright does) */
  private ids = new Map<number, string>();
  private syncing: Promise<void> = Promise.resolve();

  constructor(private tabs: BrowserTabs, private grant: AgentGrant, private send: Send, private token: () => boolean) {
    this.unlisten = tabs.listen(() => this.sync());
    for (const tab of this.own()) this.known.add(tab.id);
  }

  dispose(): void {
    this.unlisten();
    for (const { contents, message, detach, release } of this.listeners.values()) {
      contents.debugger.off("message", message as never);
      contents.debugger.off("detach", detach);
      release();
    }
    this.listeners.clear();
  }

  private own(): BrowserTab[] {
    return this.tabs.ownTabs(this.grant.grant);
  }

  private info(tab: BrowserTab, targetId = this.targetId(tab.id)): object {
    return { targetId, type: "page", title: tab.title, url: tab.address, attached: [...this.pages.values()].includes(tab.id), canAccessOpener: false, browserContextId: AGENT_CONTEXT };
  }

  private targetId(id: number): string {
    return this.ids.get(id) ?? `ovis-tab-${id}`;
  }

  private tabOfTarget(targetId: unknown): number | null {
    for (const [id, target] of this.ids) if (target === targetId) return id;
    const match = typeof targetId === "string" ? /^ovis-tab-(\d+)$/.exec(targetId) : null;
    return match ? Number(match[1]) : null;
  }

  private async ensure(id: number): Promise<void> {
    if (this.ids.has(id)) return;
    const contents = this.tabs.agentContents(this.grant.grant, id);
    if (contents === null) return;
    if (!contents.debugger.isAttached()) contents.debugger.attach("1.3");
    const { targetInfo } = await contents.debugger.sendCommand("Target.getTargetInfo") as { targetInfo: { targetId: string } };
    this.ids.set(id, targetInfo.targetId);
  }

  private async ensureAll(): Promise<void> {
    for (const tab of this.own()) await this.ensure(tab.id);
  }

  /** tabs come and go (a page's window.open, the person closing one): told as CDP's target events, one change at a time */
  private sync(): Promise<void> {
    this.syncing = this.syncing.then(() => this.syncNow()).catch(() => {});
    return this.syncing;
  }

  private async syncNow(): Promise<void> {
    await this.ensureAll();
    const now = new Map(this.own().map((tab) => [tab.id, tab]));
    for (const [id, tab] of now) {
      if (this.known.has(id)) {
        if (this.discover) this.send({ method: "Target.targetInfoChanged", params: { targetInfo: this.info(tab) } });
        continue;
      }
      this.known.add(id);
      if (this.discover) this.send({ method: "Target.targetCreated", params: { targetInfo: this.info(tab) } });
      if (this.autoAttach) await this.attach(id);
    }
    for (const id of [...this.known]) {
      if (now.has(id)) continue;
      this.known.delete(id);
      this.detachTab(id);
      if (this.discover) this.send({ method: "Target.targetDestroyed", params: { targetId: this.targetId(id) } });
    }
  }

  /**
   * A session of this client's own on the tab: a flat child session of the tab's in-process debugger on the tab itself, so
   * each client (and the app's own browser tools) has its own domains enabled and is told its own execution contexts.
   */
  private async attach(id: number): Promise<string | null> {
    await this.ensure(id);
    const contents = this.tabs.agentContents(this.grant.grant, id);
    const tab = this.own().find((each) => each.id === id);
    const targetId = this.ids.get(id);
    if (contents === null || tab === undefined || targetId === undefined) return null;
    const existing = [...this.pages].find(([, tabId]) => tabId === id)?.[0];
    if (existing) return existing;
    if (!this.listeners.has(id)) {
      const message = (_event: unknown, method: string, params: Record<string, unknown>, child?: string) => {
        if (!child || (this.pages.get(child) ?? this.children.get(child)) !== id) return;
        if (method === "Target.attachedToTarget" && typeof params["sessionId"] === "string") this.children.set(params["sessionId"], id);
        if (method === "Target.detachedFromTarget" && typeof params["sessionId"] === "string") this.children.delete(params["sessionId"]);
        this.send({ method, params, sessionId: child });
      };
      const detach = () => this.detachTab(id);
      contents.debugger.on("message", message as never);
      contents.debugger.on("detach", detach);
      this.listeners.set(id, { contents, message, detach, release: this.tabs.drive(id) });
    }
    const { sessionId } = await contents.debugger.sendCommand("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    this.pages.set(sessionId, id);
    this.send({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: { ...this.info(tab), attached: true }, waitingForDebugger: false } });
    return sessionId;
  }

  private detachTab(id: number): void {
    for (const [sessionId, tabId] of [...this.pages]) {
      if (tabId !== id) continue;
      this.pages.delete(sessionId);
      const contents = this.tabs.agentContents(this.grant.grant, id);
      if (contents !== null && contents.debugger.isAttached()) void contents.debugger.sendCommand("Target.detachFromTarget", { sessionId }).catch(() => {});
      this.send({ method: "Target.detachedFromTarget", params: { sessionId, targetId: this.targetId(id) } });
    }
    for (const [sessionId, tabId] of [...this.children]) if (tabId === id) this.children.delete(sessionId);
    const listener = this.listeners.get(id);
    if (listener) {
      listener.contents.debugger.off("message", listener.message as never);
      listener.contents.debugger.off("detach", listener.detach);
      listener.release();
      this.listeners.delete(id);
    }
  }

  async handle(command: Command): Promise<object> {
    if (!this.token()) throw new Error("This agent's token for the Ovis built-in browser was taken back.");
    if (command.sessionId !== undefined) return this.page(command);
    const params = command.params ?? {};
    if (command.method.startsWith("Target.")) await this.ensureAll();
    switch (command.method) {
      case "Browser.getVersion":
        return { protocolVersion: "1.3", product: `Chrome/${process.versions.chrome}`, revision: "", userAgent: `Mozilla/5.0 Chrome/${process.versions.chrome} Ovis`, jsVersion: process.versions.v8 };
      case "Target.setDiscoverTargets":
        this.discover = params["discover"] === true;
        if (this.discover) for (const tab of this.own()) this.send({ method: "Target.targetCreated", params: { targetInfo: this.info(tab) } });
        return {};
      case "Target.setAutoAttach":
        this.autoAttach = params["autoAttach"] === true;
        if (this.autoAttach) for (const tab of this.own()) await this.attach(tab.id);
        return {};
      case "Target.getTargets":
        return { targetInfos: this.own().map((tab) => this.info(tab)) };
      case "Target.getTargetInfo": {
        if (params["targetId"] === undefined) return { targetInfo: { targetId: BROWSER_TARGET, type: "browser", title: "", url: "", attached: true, canAccessOpener: false } };
        const tab = this.own().find((each) => each.id === this.tabOfTarget(params["targetId"]));
        if (!tab) throw new Error("No such target of yours.");
        return { targetInfo: this.info(tab) };
      }
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.attachToTarget": {
        await this.ensureAll();
        const id = this.tabOfTarget(params["targetId"]);
        const sessionId = id === null ? null : await this.attach(id);
        if (sessionId === null) throw new Error("No such target of yours.");
        return { sessionId };
      }
      case "Target.detachFromTarget": {
        const id = typeof params["sessionId"] === "string" ? this.pages.get(params["sessionId"]) : undefined;
        if (id !== undefined) this.detachTab(id);
        return {};
      }
      case "Target.createTarget": {
        const url = typeof params["url"] === "string" && params["url"] !== "" ? params["url"] : "about:blank";
        const id = url === "about:blank" ? await this.tabs.openBlankFor(this.grant) : await this.tabs.openFor(this.grant, url);
        if (id === null) throw new Error("That address was not opened: it is blocked, not a web address, failed to load, or you have the most tabs there may be.");
        await this.sync();
        return { targetId: this.targetId(id) };
      }
      case "Target.closeTarget": {
        const id = this.tabOfTarget(params["targetId"]);
        if (id === null || !this.own().some((tab) => tab.id === id)) return { success: false };
        this.tabs.close(id);
        return { success: true };
      }
      case "Browser.getWindowForTarget":
        return { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 800, windowState: "normal" } };
      default:
        if (NOOP.has(command.method)) return {};
        throw Object.assign(new Error(`${command.method} is not offered by the Ovis built-in browser.`), { code: -32601 });
    }
  }

  private async page(command: Command): Promise<object> {
    const sessionId = command.sessionId!;
    const id = this.pages.get(sessionId) ?? this.children.get(sessionId);
    if (id === undefined) throw new Error(`No session ${sessionId}.`);
    if (command.method.startsWith("Browser.") || (command.method.startsWith("Target.") && !PAGE_TARGET.has(command.method))) throw new Error(`${command.method} is not offered on a tab of the Ovis built-in browser.`);
    let tab = this.tabs.agentTab(this.grant.grant, id);
    // the person holds the tab: the command waits until they hand it back (failing it would leave a client such as
    // Playwright believing the page's context gone); the client's own timeouts still apply
    while (typeof tab === "string" && this.tabs.heldBy(this.grant.grant, id)) {
      await new Promise<void>((changed) => { const off = this.tabs.listen(() => { off(); changed(); }); });
      tab = this.tabs.agentTab(this.grant.grant, id);
    }
    if (typeof tab === "string") throw new Error(tab);
    const run = () => tab.contents.debugger.sendCommand(command.method, command.params ?? {}, sessionId) as Promise<object>;
    return command.method.startsWith("Input.") ? this.tabs.asAgentInput(id, run) : run();
  }
}

export class BrowserCdpDoor {
  private server: Server | null = null;
  private port = 0;
  private clients = new Set<{ ws: WsConnection; client: CdpClient }>();

  constructor(private tabs: () => BrowserTabs | null, private tokensDir: string, private portFile: string) {}

  get address(): number | null {
    return this.server ? this.port : null;
  }

  /** opens on the port it had before (kept in its file), or on any free one when that is taken */
  async start(): Promise<void> {
    if (this.server) return;
    mkdirSync(dirname(this.portFile), { recursive: true, mode: 0o700 });
    chmodSync(dirname(this.portFile), 0o700);
    let before = 0;
    try {
      const port = (JSON.parse(readFileSync(this.portFile, "utf8")) as { port?: unknown }).port;
      if (typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65_536) before = port;
    } catch {}
    const listen = (port: number) => new Promise<Server>((listening, failed) => {
      const server = createServer((request, response) => void this.answerHttp(request, response));
      server.on("upgrade", (request, socket) => this.upgrade(request, socket));
      server.once("error", failed);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", failed);
        listening(server);
      });
    });
    const server = before === 0 ? await listen(0) : await listen(before).catch(() => listen(0));
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    writeFileSync(this.portFile, `${JSON.stringify({ port: this.port })}\n`, { mode: 0o600 });
    chmodSync(this.portFile, 0o600);
  }

  /** CDP's discovery: /json/version and /json/list, under the token's path or with the token as a Bearer header */
  private async answerHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const found = this.check(request);
    const json = /^(?:\/[A-Za-z0-9_-]{32,256})?\/json(\/version|\/list)?\/?$/.exec(request.url ?? "");
    const tabs = this.tabs();
    if (found === null || json === null || tabs === null) {
      response.writeHead(404).end();
      return;
    }
    const { owner, token } = found;
    const listed = async () => {
      const pages = [];
      for (const tab of tabs.ownTabs(owner.grant)) {
        const contents = tabs.agentContents(owner.grant, tab.id);
        if (contents === null) continue;
        if (!contents.debugger.isAttached()) contents.debugger.attach("1.3");
        const { targetInfo } = await contents.debugger.sendCommand("Target.getTargetInfo") as { targetInfo: { targetId: string } };
        pages.push({ id: targetInfo.targetId, type: "page", title: tab.title, url: tab.address });
      }
      return pages;
    };
    const body = json[1] === "/version" ? {
        Browser: `Chrome/${process.versions.chrome}`, "Protocol-Version": "1.3", "User-Agent": `Mozilla/5.0 Chrome/${process.versions.chrome} Ovis`, "V8-Version": process.versions.v8,
        webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/browser/${token}`,
    } : await listed();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  }

  /**
   * Closes the endpoint and every connection, and, unless `keep`, its port file and every launch's token: the app
   * quitting leaves its agents running in the core, and their tokens and endpoint serve again once it is back.
   */
  stop(keep = false): void {
    this.server?.close();
    this.server = null;
    for (const { ws } of this.clients) ws.close();
    this.clients.clear();
    if (keep) return;
    rmSync(this.portFile, { force: true });
    try {
      for (const name of readdirSync(this.tokensDir)) if (BROWSER_TOKEN_FILE.test(name) || BROWSER_OWNER_FILE.test(name)) rmSync(join(this.tokensDir, name), { force: true });
    } catch {}
  }

  /** the launch a request is for: no Origin (no web page), our own Host, and a launch's token in its path or as a Bearer header */
  private check(request: IncomingMessage): { owner: AgentGrant; token: string } | null {
    if (request.headers.origin !== undefined) return null;
    if (request.headers.host !== `127.0.0.1:${this.port}` && request.headers.host !== `localhost:${this.port}`) return null;
    const token = /^\/(?:devtools\/browser\/)?([A-Za-z0-9_-]{32,256})(?:\/|$)/.exec(request.url ?? "")?.[1] ?? /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.authorization ?? "")?.[1];
    const owner = token === undefined ? null : tokenOwner(this.tokensDir, token);
    if (owner === null) return null;
    // a pane moved since: its tabs follow its token
    this.tabs()?.reown(owner);
    return { owner, token: token! };
  }

  private upgrade(request: IncomingMessage, socket: Duplex): void {
    const found = this.check(request);
    const key = request.headers["sec-websocket-key"];
    const tabs = this.tabs();
    if (found === null || !/^\/devtools\/browser(\/[A-Za-z0-9_-]{32,256})?$/.test(request.url ?? "") || typeof key !== "string" || tabs === null) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const { owner, token } = found;
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send: Send = (message) => entry.ws.send(JSON.stringify(message));
    const still = () => tokenOwner(this.tokensDir, token)?.grant === owner.grant;
    const entry = {
      ws: new WsConnection(socket, (text) => void this.message(entry, text), () => { entry.client.dispose(); this.clients.delete(entry); }),
      client: undefined as unknown as CdpClient,
    };
    entry.client = new CdpClient(tabs, owner, send, still);
    this.clients.add(entry);
  }

  private async message(entry: { ws: WsConnection; client: CdpClient }, text: string): Promise<void> {
    let command: Command;
    try {
      command = JSON.parse(text) as Command;
    } catch {
      return;
    }
    if (typeof command.id !== "number" || typeof command.method !== "string") return;
    const reply = (body: object) => entry.ws.send(JSON.stringify({ id: command.id, ...(command.sessionId ? { sessionId: command.sessionId } : {}), ...body }));
    try {
      reply({ result: await entry.client.handle(command) });
    } catch (error) {
      reply({ error: { code: (error as { code?: number }).code ?? -32000, message: error instanceof Error ? error.message : String(error) } });
      if (error instanceof Error && error.message.includes("taken back")) entry.ws.close();
    }
  }
}
