import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import type { CatalogPane } from "./catalog-sources.ts";
import { mergeCatalogSources } from "./catalog-sources.ts";
import { closeCodexDaemonSources, createCodexDaemonSource, DaemonConnection, paneDaemonHome } from "./codex-daemon.ts";
import { processEnviron } from "./omo.ts";
import { tempTracker } from "./server-test-helpers.ts";

const tracker = tempTracker("codex-daemon-");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); tracker.cleanup(); });

const pane = {} as CatalogPane;
const ALLOWED = new Set(["initialize", "initialized", "skills/list"]);
const temp = (prefix: string) => tracker.make(prefix);
const skill = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `About ${name}`, path: `/s/${name}/SKILL.md`, scope: "user", enabled: true, ...extra });

interface Fake {
  home: string; methods: string[]; listed: Promise<void>; release(): void; releaseInit(): void;
  connections: { opened: number; closed: number }; raw: string[]; params: unknown[]; changed(): void;
}

function fakeDaemon(options: { userAgent?: string; refuse?: boolean; skills?: unknown[]; entries?: unknown[]; hold?: boolean; holdInit?: boolean; refuseFirst?: boolean; byCwd?: Record<string, unknown[]>; at?: string; home?: string } = {}): Fake {
  const home = options.home ?? temp("codex-daemon-");
  mkdirSync(join(home, "app-server-control"), { recursive: true });
  const advertised = join(home, "app-server-control", "app-server-control.sock");
  if (options.at !== undefined) symlinkSync(options.at, advertised);
  const methods: string[] = [], raw: string[] = [], params: unknown[] = [], held: (() => void)[] = [], heldInit: (() => void)[] = [];
  const connections = { opened: 0, closed: 0 };
  const listed = Promise.withResolvers<void>();
  const sockets = new Set<{ send(data: string): void }>();
  const server = Bun.serve({
    unix: options.at ?? advertised,
    fetch(request, bun) { return bun.upgrade(request) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      open(s) { sockets.add(s); connections.opened++; },
      close(s) { sockets.delete(s); connections.closed++; },
      message(socket, data) {
        raw.push(String(data));
        const msg = JSON.parse(String(data)) as { id?: number; method: string; params?: unknown };
        methods.push(msg.method); params.push(msg.params);
        if (msg.id === undefined) return;
        const send = (payload: unknown) => socket.send(JSON.stringify({ id: msg.id, ...payload as object }));
        if (msg.method === "initialize") {
          const reply = () => send({ result: { userAgent: options.userAgent ?? "codex_cli_rs/0.163.0 (Linux)" } });
          if (options.holdInit) heldInit.push(reply); else reply();
        } else if (options.refuse || (options.refuseFirst && methods.filter((m) => m === "skills/list").length === 1)) {
          send({ error: { code: -32600, message: "requires experimentalApi" } });
        } else if (options.byCwd) {
          const cwd = (msg.params as { cwds: string[] }).cwds[0]!;
          send({ result: { data: [{ cwd, skills: options.byCwd[cwd] ?? [], errors: [] }] } });
        } else {
          const reply = () => send({ result: { data: options.entries ?? [{ cwd: "/w", skills: options.skills ?? [], errors: [] }] } });
          if (options.hold) { held.push(reply); listed.resolve(); } else reply();
        }
      },
    },
  });
  cleanups.push(() => void server.stop(true));
  return {
    home, methods, listed: listed.promise, connections, raw, params,
    releaseInit: () => heldInit.splice(0).forEach((r) => { try { r(); } catch {} }),
    release: () => held.splice(0).forEach((r) => { try { r(); } catch {} }),
    changed: () => sockets.forEach((s) => s.send(JSON.stringify({ method: "skills/changed", params: {} }))),
  };
}

function silentPeer() {
  const home = temp("codex-daemon-silent-");
  mkdirSync(join(home, "app-server-control"));
  const opened = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  const server = Bun.listen({ unix: join(home, "app-server-control", "app-server-control.sock"), socket: { open: () => opened.resolve(), data() {}, close: () => closed.resolve() } });
  cleanups.push(() => server.stop(true));
  return { home, opened: opened.promise, closed: closed.promise };
}

const until = async (ready: () => boolean): Promise<void> => {
  const deadline = performance.now() + 3000;
  while (!ready()) { if (performance.now() > deadline) throw new Error("the condition never held"); await new Promise((r) => setImmediate(r)); }
};
const within = <T>(promise: Promise<T>, label: string): Promise<T> =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} did not happen`)), 3000))]);
const waitClosed = (f: Fake, label = "the peer's close") => within(until(() => f.connections.closed === f.connections.opened), label);
const source = (home: string, warnings: string[] = []) => {
  const provider = createCodexDaemonSource({ codexHome: () => home, warn: (m) => warnings.push(m) });
  cleanups.push(() => provider.close());
  return provider;
};
const ask = (provider: ReturnType<typeof source>, cwd = "/w") => provider.rows(pane, cwd, new AbortController().signal);
const linuxHome = (environ: string[] | null, extra: { pid?: number; cwd?: (pid: number) => Promise<string> } = {}) =>
  paneDaemonHome("any-pane", undefined, "linux", { lookup: async () => ({ pid: extra.pid ?? process.pid }), environ: () => environ, ...(extra.cwd ? { cwd: extra.cwd } : {}) });

describe("codex daemon skills", () => {
  it("routes each Codex home to its own daemon and resolves paneDaemonHome across platforms and Linux proc/env cases", async () => {
    const first = fakeDaemon({ skills: [skill("from-first")] }), second = fakeDaemon({ skills: [skill("from-second")] });
    const names = async (codexHome: string) => (await mergeCatalogSources("codex", pane, "/w", [], undefined, { codexHome })).map((r) => r.name);
    try {
      expect([await names(first.home), await names(second.home), await names(first.home), first.connections.opened]).toEqual([["from-first"], ["from-second"], ["from-first"], 1]);
    } finally { closeCodexDaemonSources(); }
    await until(() => first.connections.closed === first.connections.opened && second.connections.closed === second.connections.opened);

    expect([await paneDaemonHome("any-pane", "/configured/home", "darwin"), await paneDaemonHome("any-pane", undefined, "darwin"), await paneDaemonHome("any-pane", undefined, "win32")]).toEqual(["/configured/home", null, null]);
    expect(await linuxHome(["HOME=/first/home", "HOME=/last/home"])).toBe("/first/home/.codex");
    expect(await linuxHome(["CODEX_HOME=relative-codex", "HOME=/fallback"], { pid: 0 })).toBeNull();

    for (const [environ, expected] of [
      [["CODEX_HOME=", "CODEX_HOME=/ignored", "HOME=/fallback"], "/fallback/.codex"],
      [["HOME=", "HOME=/ignored"], null], [[], null], [null, null],
    ] as [string[] | null, string | null][]) {
      let cwdReads = 0;
      expect(await linuxHome(environ, { pid: 0, cwd: async () => { cwdReads++; return "/unused"; } })).toBe(expected);
      expect(cwdReads).toBe(0);
    }

    if (process.platform !== "linux") return;
    const h1 = temp("codex-home-first-"), h2 = temp("codex-home-last-");
    expect(await linuxHome([`CODEX_HOME=${h1}`, `CODEX_HOME=${h2}`, "HOME=/fallback"])).toBe(realpathSync(h1));

    for (const kind of ["relative", "absolute"] as const) {
      const cwd = temp("codex-home-parent-"), target = join(cwd, "other");
      mkdirSync(join(target, "child"), { recursive: true }); symlinkSync(join(target, "child"), join(cwd, "link"));
      expect(await linuxHome([`CODEX_HOME=${kind === "relative" ? "link/.." : `${cwd}/link/..`}`], { cwd: async () => cwd })).toBe(realpathSync(target));

      const lCwd = temp("codex-home-link-"), lTarget = join(lCwd, "target");
      mkdirSync(lTarget); symlinkSync(lTarget, join(lCwd, "link"));
      expect(await linuxHome([`CODEX_HOME=${kind === "relative" ? "link" : join(lCwd, "link")}`], { cwd: async () => lCwd })).toBe(realpathSync(lTarget));
    }

    const relCwd = temp("codex-home-cwd-"); mkdirSync(join(relCwd, "relative-codex"));
    expect(await linuxHome(["CODEX_HOME=relative-codex", "HOME=/fallback"], { pid: 123, cwd: async (pid) => { expect(pid).toBe(123); return relCwd; } })).toBe(join(realpathSync(relCwd), "relative-codex"));
    expect(await linuxHome(["CODEX_HOME=."])).toBe(realpathSync(`/proc/${process.pid}/cwd`));

    const invCwd = temp("codex-home-invalid-");
    symlinkSync(join(invCwd, "absent"), join(invCwd, "link")); symlinkSync(import.meta.path, join(invCwd, "file"));
    for (const own of ["missing", "link/child", "file"]) expect(await linuxHome([`CODEX_HOME=${own}`, "HOME=/fallback"], { cwd: async () => invCwd })).toBeNull();

    const delRoot = temp("codex-home-deleted-"), delCwd = join(delRoot, "gone"); mkdirSync(delCwd);
    const child = Bun.spawn(["/bin/sh", "-c", "echo READY; read _"], { cwd: delCwd, env: { ...process.env, CODEX_HOME: "." }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    try {
      const reader = child.stdout.getReader(), decoder = new TextDecoder();
      for (let said = ""; !said.includes("READY\n");) { const c = await reader.read(); if (c.done) throw new Error(`exited early: ${said}`); said += decoder.decode(c.value, { stream: true }); }
      reader.releaseLock();
      rmSync(delCwd, { recursive: true });
      expect(processEnviron(child.pid)).toContain("CODEX_HOME=.");
      expect(await paneDaemonHome("any-pane", undefined, "linux", { lookup: async () => ({ pid: child.pid }), environ: processEnviron })).toBeNull();
    } finally { child.kill(); await child.exited; }
  });

  it("maps enabled native skills, caches until skills/changed, enforces allowlist, and falls back on missing/old/invalid/aborted", async () => {
    const fake = fakeDaemon({ skills: [skill("alpha"), skill("off", { enabled: false }), skill("beta", { scope: "repo" }), skill("plug", { pluginId: "p@m" })] });
    const provider = source(fake.home);
    const rows = await ask(provider);
    expect(rows?.map((r) => [r.name, r.origin, r.trigger, r.source, r.provenance])).toEqual([
      ["alpha", "user", "$", "skill", { transport: "native", verified: true }],
      ["beta", "project", "$", "skill", { transport: "native", verified: true }],
      ["plug", "plugin", "$", "skill", { transport: "native", verified: true }],
    ]);
    expect([rows?.[0]?.id, fake.methods.every((m) => ALLOWED.has(m)), fake.params[0], fake.params[fake.methods.indexOf("skills/list")], fake.connections.closed]).toEqual(["/s/alpha/SKILL.md", true, expect.objectContaining({ capabilities: { experimentalApi: false } }), { cwds: ["/w"] }, 0]);
    await ask(provider);
    expect(fake.methods.filter((m) => m === "skills/list")).toHaveLength(1);
    fake.changed(); await ask(provider, "/elsewhere"); await ask(provider);
    expect(fake.methods.filter((m) => m === "skills/list")).toHaveLength(3);

    const conn = await DaemonConnection.open(join(fake.home, "app-server-control", "app-server-control.sock"), () => undefined, () => undefined);
    cleanups.push(() => conn.close());
    for (const method of ["thread/resume", "turn/start", "item/commandExecution/requestApproval", "skills/config/write"]) await expect(conn.request(method as "skills/list", {})).rejects.toThrow();
    expect(() => conn.notify("thread/resume" as "initialized")).toThrow();
    await conn.request("skills/list", { cwds: ["/w"] });
    expect(fake.raw.slice(-3).map((f) => (JSON.parse(f) as { method: string }).method)).toEqual(["initialize", "initialized", "skills/list"]);

    const emptyHome = temp("codex-daemon-none-");
    expect([await ask(source(emptyHome)), readdirSync(emptyHome)]).toEqual([null, []]);

    const old = fakeDaemon({ userAgent: "codex_cli_rs/0.156.9 (Linux)", skills: [skill("alpha")] });
    expect(await ask(source(old.home))).toBeNull(); expect(old.methods).not.toContain("skills/list");
    const winFake = fakeDaemon({ skills: [skill("alpha")] });
    expect(await createCodexDaemonSource({ codexHome: () => winFake.home, platform: "win32" }).rows(pane, "/w", new AbortController().signal)).toBeNull();
    expect(await ask(source(winFake.home), "")).toBeNull();
    const aborted = new AbortController(); aborted.abort();
    expect(await source(winFake.home).rows(pane, "/w", aborted.signal)).toBeNull();
    expect(winFake.methods).toEqual([]);

    const refusing = fakeDaemon({ refuse: true }), refWarns: string[] = [], refProv = source(refusing.home, refWarns);
    expect([await ask(refProv), await ask(refProv), refusing.methods.filter((m) => m === "skills/list").length, refWarns.length, refusing.methods.every((m) => ALLOWED.has(m))]).toEqual([null, null, 1, 1, true]);

    const withErrors = fakeDaemon({ entries: [{ cwd: "/w", skills: [skill("alpha")], errors: [{ path: "/s/x", message: "bad" }] }] }), errWarns: string[] = [], errProv = source(withErrors.home, errWarns);
    expect([await ask(errProv), await ask(errProv, "/other"), errWarns.length]).toEqual([null, null, 1]);
    for (const bad of [{ name: "only-a-name" }, skill("x", { enabled: undefined }), skill("x", { scope: "galaxy" }), skill("x", { path: undefined }), skill("x", { description: 3 })]) {
      expect(await ask(source(fakeDaemon({ skills: [skill("good"), bad] }).home))).toBeNull();
    }
    expect(await ask(source(fakeDaemon({ entries: [] }).home))).toBeNull();
    expect(await ask(source(fakeDaemon({ entries: [{ cwd: "/w", skills: [skill("alpha")], errors: [] }] }).home))).not.toBeNull();
  });

  it("manages connection lifecycle on aborts, close, concurrent waiters, fallbacks, and partial malformed responses", async () => {
    for (const mode of ["abort", "close"] as const) {
      const peer = silentPeer(), ctrl = new AbortController(), prov = source(peer.home);
      const pending = prov.rows(pane, "/w", ctrl.signal);
      await within(peer.opened, "the connection");
      if (mode === "abort") ctrl.abort(); else prov.close();
      expect(await within(pending, "the answer")).toBeNull();
      await within(peer.closed, `the close after ${mode}`);
    }

    const solo = fakeDaemon({ skills: [skill("alpha")], hold: true }), soloCtrl = new AbortController(), soloProv = source(solo.home);
    const soloReq = soloProv.rows(pane, "/w", soloCtrl.signal);
    await within(solo.listed, "skills/list"); soloCtrl.abort(); solo.release();
    expect(await within(soloReq, "the answer")).toBeNull();
    await waitClosed(solo); expect(solo.connections.opened).toBe(1);

    const shared = fakeDaemon({ skills: [skill("alpha")], hold: true }), shCtrl = new AbortController(), shProv = source(shared.home);
    const shAb = shProv.rows(pane, "/w", shCtrl.signal), shOk = shProv.rows(pane, "/w", new AbortController().signal);
    await within(shared.listed, "skills/list"); shCtrl.abort(); shared.release();
    expect([await within(shAb, "aborted"), (await within(shOk, "other"))?.map((r) => r.name), shared.connections.closed]).toEqual([null, ["alpha"], 0]);

    const both = fakeDaemon({ skills: [skill("alpha")], hold: true }), b1 = new AbortController(), b2 = new AbortController(), bProv = source(both.home);
    const r1 = bProv.rows(pane, "/w", b1.signal), r2 = bProv.rows(pane, "/v", b2.signal);
    await within(until(() => both.methods.filter((m) => m === "skills/list").length === 2), "both");
    b1.abort(); b2.abort();
    expect([await within(r1, "one"), await within(r2, "two")]).toEqual([null, null]);
    await waitClosed(both); expect(both.connections.opened).toBe(1);

    const keep = fakeDaemon({ skills: [skill("alpha")], hold: true }), kAb = new AbortController(), kProv = source(keep.home);
    const kGone = kProv.rows(pane, "/w", kAb.signal), kStay = kProv.rows(pane, "/v", new AbortController().signal);
    await within(until(() => keep.methods.filter((m) => m === "skills/list").length === 2), "both");
    kAb.abort(); expect([await within(kGone, "aborted"), keep.connections.closed]).toEqual([null, 0]);
    keep.release(); expect([(await within(kStay, "stay"))?.map((r) => r.name), keep.connections.closed]).toEqual([["alpha"], 0]);

    for (const [label, opts] of [
      ["old", { userAgent: "codex_cli_rs/0.156.9 (Linux)", skills: [skill("alpha")] }],
      ["refusal", { refuse: true }],
      ["malformed", { skills: [{ name: "only-a-name" }] }],
      ["errors", { entries: [{ cwd: "/w", skills: [skill("alpha")], errors: [{ path: "/s", message: "bad" }] }] }],
    ] as [string, Parameters<typeof fakeDaemon>[0]][]) {
      const f = fakeDaemon(opts), p = source(f.home);
      expect(await ask(p), label).toBeNull(); await waitClosed(f, label);
      expect([await ask(p), f.connections.opened]).toEqual([null, 1]);
    }

    for (const userAgent of ["codex_cli_rs/0.156.9 (Linux)", "something-else"]) {
      const f = fakeDaemon({ userAgent, skills: [skill("alpha")], holdInit: true }), p = source(f.home);
      const one = ask(p, "/w"), two = ask(p, "/v");
      await within(until(() => f.methods.includes("initialize")), userAgent);
      f.releaseInit();
      expect([await within(one, "one"), await within(two, "two")]).toEqual([null, null]);
      await waitClosed(f, userAgent);
      expect([await ask(p, "/u"), f.connections.opened, f.methods.includes("skills/list")]).toEqual([null, 1, false]);
    }

    const rf = fakeDaemon({ refuseFirst: true, hold: true, skills: [skill("alpha")] }), rfp = source(rf.home);
    expect([await within(ask(rfp, "/w"), "refused"), await within(ask(rfp, "/v"), "waiting")]).toEqual([null, null]);
    await waitClosed(rf); expect(rf.connections.opened).toBe(1);

    const partial = fakeDaemon({ byCwd: { "/w": [skill("alpha")], "/v": [{ name: "only-a-name" }] } }), pp = source(partial.home);
    const [good, bad] = await Promise.all([ask(pp, "/w"), ask(pp, "/v")]);
    expect([good?.map((r) => r.name), bad, partial.connections.closed]).toEqual([["alpha"], null, 0]);
    expect([(await ask(pp, "/w"))?.map((r) => r.name), partial.methods.filter((m) => m === "skills/list").length, partial.connections.opened]).toEqual([["alpha"], 2, 1]);

    const bothBad = fakeDaemon({ byCwd: { "/w": [{ name: "x" }], "/v": [{ name: "y" }] } });
    expect(await Promise.all([ask(source(bothBad.home), "/w"), ask(source(bothBad.home), "/v")])).toEqual([null, null]);
    await waitClosed(bothBad);

    for (const mode of ["close", "abort"] as const) {
      const f = fakeDaemon({ skills: [skill("alpha")] }), p = source(f.home), ctrl = new AbortController();
      const pend = p.rows(pane, "/w", ctrl.signal);
      if (mode === "close") p.close(); else ctrl.abort();
      expect(await within(pend, mode)).toBeNull();
      if (mode === "close") expect(await ask(p)).toBeNull();
      expect([f.raw, f.connections.opened === f.connections.closed]).toEqual([[], true]);
    }
  });

  it("enforces 10 s failure backoff and validates control socket location/permissions/hash", async () => {
    const clocked = (home: string) => {
      const clock = { at: 0 }, provider = createCodexDaemonSource({ codexHome: () => home, now: () => clock.at, warn: () => undefined });
      cleanups.push(() => provider.close());
      return (at: number) => { clock.at = at; return ask(provider); };
    };
    const h1 = temp("codex-daemon-backoff-"), r1 = clocked(h1);
    expect(await r1(0)).toBeNull();
    const f1 = fakeDaemon({ home: h1, skills: [skill("alpha")] });
    for (const at of [1000, 5000, 9000]) expect(await r1(at)).toBeNull();
    expect([f1.connections.opened, (await r1(10_001))?.map((r) => r.name)]).toEqual([0, ["alpha"]]);

    const h2 = temp("codex-daemon-backoff-again-"), r2 = clocked(h2);
    expect([await r2(0), await r2(10_001)]).toEqual([null, null]);
    const f2 = fakeDaemon({ home: h2, skills: [skill("alpha")] });
    expect([await r2(15_000), f2.connections.opened, (await r2(20_002))?.map((r) => r.name)]).toEqual([null, 0, ["alpha"]]);

    const evil = fakeDaemon({ skills: [skill("alpha")], at: join(temp("codex-daemon-evil-"), "evil.sock") });
    expect([await ask(source(evil.home)), evil.raw]).toEqual([null, []]);

    const real = temp("codex-daemon-real-"), realFake = fakeDaemon({ skills: [skill("alpha")], home: real }), redir = temp("codex-daemon-redirect-");
    symlinkSync(join(real, "app-server-control"), join(redir, "app-server-control"));
    expect([await ask(source(redir)), realFake.raw]).toEqual([null, []]);

    const codexShaped = (mode: number, hash?: (advertised: string) => string) => {
      const root = temp("codex-daemon-root-"); chmodSync(root, mode);
      const home = temp("codex-daemon-home-"); mkdirSync(join(home, "app-server-control"));
      const advertised = join(realpathSync(join(home, "app-server-control")), "app-server-control.sock");
      const name = hash ? hash(advertised) : createHash("sha256").update(advertised).digest("hex");
      const fake = fakeDaemon({ skills: [skill("alpha")], at: join(root, name), home });
      const provider = createCodexDaemonSource({ codexHome: () => home, daemonRoot: () => root, warn: () => undefined });
      cleanups.push(() => provider.close());
      return { fake, provider };
    };
    const ok = codexShaped(0o700);
    expect([(await ask(ok.provider))?.map((r) => r.name), ok.fake.methods.includes("skills/list")]).toEqual([["alpha"], true]);
    for (const bad of [codexShaped(0o755), codexShaped(0o700, () => "not-the-hash")]) {
      expect([await ask(bad.provider), bad.fake.raw]).toEqual([null, []]);
    }
  });
});
