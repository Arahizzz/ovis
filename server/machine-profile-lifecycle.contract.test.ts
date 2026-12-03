import { afterEach, expect, it as test, spyOn } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createServer } from "./index.ts";
import { claimServerState, MachineProfileError } from "./machine-profile.ts";
import { cleanup, cookieRow, headers, it, launch, owner, root, scratch, state, token } from "./machine-profile.test-helpers.ts";
import { guardLibrary } from "./owner-guard.ts";
import { bounded, deferred } from "./relay/test-helpers.ts";
import { updateStateDir } from "./update-state.ts";

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const marked = (stateDir: string) => writeFileSync(join(stateDir, "machine-profile.json"), '{"profile":"machine"}', { mode: 0o600 });
const contents = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
  const path = join(dir, name);
  const entry = lstatSync(path);
  return [name, entry.isFile() ? readFileSync(path, "base64") : entry.isDirectory() ? "folder" : "other"];
});
async function refused(server: ReturnType<typeof launch>): Promise<string> {
  expect(await bounded(server.exited, 20_000)).toBe(1);
  const sentence = server.errors().trim();
  expect(sentence).not.toContain("\n");
  expect(sentence).toMatch(/^[A-Z].*\.$/);
  return sentence;
}
async function launchReady(dir: string, env?: Record<string, string | undefined>, umask?: string) {
  const server = launch(dir, env, umask);
  const base = await bounded(server.ready, 20_000);
  return { server, base };
}
async function stopServer(server: ReturnType<typeof launch>, signal: "SIGKILL" | "SIGTERM" = "SIGKILL") {
  server.child.kill(signal);
  return bounded(server.exited, 20_000);
}
async function holdInChild(script: string, label: string) {
  const holder = Bun.spawn([process.execPath, "-e", script], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const held = deferred<void>();
  void (async () => { for await (const chunk of holder.stdout) if (new TextDecoder().decode(chunk).includes("held")) held.resolve(); })();
  void holder.exited.then((code) => held.reject(new Error(`${label} exited ${code}`)));
  cleanup.push(async () => { holder.kill(); await bounded(holder.exited, 15_000); });
  await bounded(held.promise, 20_000);
  return holder;
}
function fakeCore(onVersion = ""): Record<string, string> {
  const hc = join(scratch(), "hc");
  writeFileSync(hc, `#!/bin/sh\nif [ "$1" = --version ]; then ${onVersion} echo 'hc 0.1.18'; else exit 1; fi\n`, { mode: 0o700 });
  const core = mkdtempSync("/tmp/ovis-machine-core-absent-");
  cleanup.push(() => rmSync(core, { recursive: true, force: true }));
  return { OVIS_PROFILE: "", OVIS_PREVIEW: "", OVIS_RUNTIME: "herdr-core", OVIS_HC_BIN: hc, HC_SOCKET: join(core, "absent.sock"), XDG_RUNTIME_DIR: core, XDG_STATE_HOME: core, XDG_CONFIG_HOME: core };
}

it("binds the machine profile only to IPv4 loopback despite publishing settings", async () => {
  const dir = state(), herdr = join(dir, "bin", "herdr");
  const { server, base } = await launchReady(dir, { HOST: "0.0.0.0", OVIS_IPV6_LOOPBACK: "1", OVIS_LAN_HTTPS: "1", OVIS_TAILSCALE_SERVE_ONLY: "1", OVIS_HERDR_BIN: herdr });
  expect([new URL(base).hostname, server.output().includes(`herdr binary: ${herdr} (from OVIS_HERDR_BIN)\n`), server.output().includes("LAN HTTPS on")]).toEqual(["127.0.0.1", true, false]);
  const response = await owner(dir, "/api/health", { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, machine_profile: { engine: "herdr" } });
  expect((await owner(dir, "/api/relay/direct", { method: "POST", headers: { ...headers, origin: "http://localhost", "content-type": "application/json" }, body: '{"on":true}' })).status).toBe(409);
});

it.each(["environment", "saved"])("refuses herdr-core selected by %s in its health and runs no hc process", async (source) => {
  const dir = state(), bin = scratch(), calls = join(bin, "hc-calls"), hc = join(bin, "hc");
  writeFileSync(hc, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nif [ "$1" = --version ]; then echo 'hc 0.1.18'; else exit 1; fi\n`, { mode: 0o700 });
  if (source === "saved") { marked(dir); writeFileSync(join(dir, "runtime-0.json"), JSON.stringify({ runtime: "herdr-core", previous: "herdr" })); }
  const core = mkdtempSync("/tmp/ovis-machine-core-absent-");
  cleanup.push(() => rmSync(core, { recursive: true, force: true }));
  await launchReady(dir, { OVIS_RUNTIME: source === "environment" ? "herdr-core" : "", OVIS_HC_BIN: hc, HC_SOCKET: join(core, "absent.sock"),
    XDG_RUNTIME_DIR: core, XDG_STATE_HOME: core, XDG_CONFIG_HOME: core });
  for (const path of ["/api/health", "/api/health?scope=bridge"]) {
    const response = await owner(dir, path, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, machine_profile: { engine: "herdr-core", runtime_down: true, reason: "herdr-core is not supported for a machine yet" } });
  }
  await (await owner(dir, "/api/session", { headers })).text();
  expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").toBe("");
});

it("a second machine start on another port and canonical spelling leaves the first owner answering", async () => {
  const dir = state(), alias = `${dir}-alias`;
  symlinkSync(dir, alias, "junction");
  cleanup.push(() => rmSync(alias));
  await launchReady(dir, {});
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = reservation.port;
  reservation.stop();
  const second = launch(alias, { PORT: String(port) });
  const outcome = await bounded(Promise.race([second.exited.then((code) => ({ code })), second.ready.then(() => ({ code: 0 }), () => second.exited.then((code) => ({ code })))]), 20_000);
  expect([outcome.code, (await refused(second)).includes("already owns this Ovis state directory"), (await owner(dir, "/api/health?scope=bridge")).status]).toEqual([1, true, 200]);
});

it("refuses the machine profile without OVIS_PREVIEW=fleet before its state folder is touched, and starts it with the preview on", async () => {
  const dir = state();
  expect(await refused(launch(dir, { OVIS_PREVIEW: undefined, HOME: scratch() }))).toContain("OVIS_PREVIEW=fleet");
  expect(readdirSync(dir)).toEqual([]);
  await launchReady(dir);
  expect((await (await owner(dir, "/api/health")).json() as Record<string, unknown>)["machine_profile"]).toBeDefined();
});

test.if(process.platform === "win32")("refuses the machine profile on Windows before its state folder is touched", async () => {
  const dir = scratch();
  expect(await refused(launch(dir))).toContain("Windows");
  expect(readdirSync(dir)).toEqual([]);
});

it.each([[undefined, false], ["fleet", true]] as const)("ordinary server with OVIS_PREVIEW=%s keeps health free of profile facts and holds folder=%s", async (preview, held) => {
  const dir = state();
  const { base } = await launchReady(dir, { OVIS_PROFILE: "", OVIS_PREVIEW: preview, HOME: scratch() });
  const answer = await fetch(`${base}/api/health`, { headers });
  expect(answer.status).toBe(200);
  const body = await answer.json() as Record<string, unknown>;
  expect(body["auth"]).toMatchObject({ authenticated: true });
  expect(body).not.toHaveProperty("machine_profile");
  const stranger = await (await fetch(`${base}/api/health`)).json() as Record<string, unknown>;
  expect(stranger["auth"]).toMatchObject({ authenticated: false });
  expect(stranger).not.toHaveProperty("machine_profile");
  expect(existsSync(join(dir, "serve.own"))).toBe(held);
});

it("ordinary servers on one state folder and different ports both answer without a lease", async () => {
  const dir = state();
  const [{ base: one }, { base: two }] = [await launchReady(dir, { OVIS_PROFILE: "" }), await launchReady(dir, { OVIS_PROFILE: "" })];
  expect(one).not.toBe(two);
  for (const base of [one, two]) {
    const answer = await fetch(base + "/api/health?scope=bridge", { headers });
    expect(answer.status).toBe(200);
    expect(await answer.json()).not.toHaveProperty("machine_profile");
  }
  expect(existsSync(join(dir, "serve.lock"))).toBe(false);
});

it("refuses a state folder where an Ovis supervisor alive records itself, and starts once that owner is gone", async () => {
  const dir = state();
  marked(dir);
  const lock = join(updateStateDir(root, 7317, dir), "supervisor.lock");
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const holder = await holdInChild(`const { acquireOwnerDirectory } = await import(${JSON.stringify(join(root, "server/owner-guard.ts"))});
acquireOwnerDirectory(${JSON.stringify(lock)}, { running: "running", starting: "starting" }); console.log("held"); setInterval(() => {}, 60_000);`, "supervisor holder");
  const before = readdirSync(dir).sort();
  expect(await refused(launch(dir, { HOME: scratch() }))).toContain(`An Ovis already runs on this state folder (lock ${lock}, owner pid ${holder.pid} generation `);
  expect(readdirSync(dir).sort()).toEqual(before);
  holder.kill();
  await bounded(holder.exited, 15_000);
  expect(existsSync(join(lock, "owner.json"))).toBe(true);
  await launchReady(dir);
  expect((await owner(dir, "/api/health")).status).toBe(200);
});

const spellings: [string, (home: string) => string | undefined][] = [
  ["OVIS_STATE_DIR unset", () => undefined],
  ["the default folder", (home) => join(home, ".config", "ovis")],
  ["the older default folder", (home) => join(home, ".config", "herdr-web-ui")],
  ["a trailing slash", (home) => `${join(home, ".config", "ovis")}/`],
  ["a path through ..", (home) => join(home, ".config", "herdr-web-ui", "..", "ovis")],
  ["a relative path", (home) => relative(root, join(home, ".config", "ovis"))],
  ["a symlink", (home) => { const alias = join(home, "alias"); symlinkSync(join(home, ".config", "ovis"), alias, "junction"); return alias; }],
];
it.each(spellings)("refuses a default Ovis state folder named by %s and writes nothing there", async (_, spelling) => {
  const home = scratch();
  for (const name of ["ovis", "herdr-web-ui"]) {
    mkdirSync(join(home, ".config", name), { recursive: true });
    writeFileSync(join(home, ".config", name, "devices.json"), "{}");
  }
  expect(await refused(launch(home, { HOME: home, XDG_CONFIG_HOME: undefined, OVIS_STATE_DIR: spelling(home) }))).toContain("default Ovis state folder");
  for (const name of ["ovis", "herdr-web-ui"]) expect(readdirSync(join(home, ".config", name))).toEqual(["devices.json"]);
});

it("removes its lease, its socket and the recorded listener when stopped cleanly", async () => {
  const dir = state();
  const { server, base } = await launchReady(dir);
  expect(JSON.parse(readFileSync(join(dir, "serve.lock", "http.json"), "utf8"))).toEqual({ port: Number(new URL(base).port), hostname: "127.0.0.1", socket: join(realpathSync(dir), "serve.sock"), door: 1 });
  expect([await stopServer(server, "SIGTERM"), existsSync(join(dir, "serve.lock")), existsSync(join(dir, "serve.sock"))]).toEqual([0, false, false]);
});

it("takes a state folder holding only an unheld serve.own, and refuses one held shared", async () => {
  const unheld = state();
  writeFileSync(join(unheld, "serve.own"), "", { mode: 0o600 });
  await launchReady(unheld);
  expect(JSON.parse(readFileSync(join(unheld, "machine-profile.json"), "utf8"))).toEqual({ profile: "machine" });

  const held = state();
  await holdInChild(`const { holdForLife } = await import(${JSON.stringify(join(root, "server/owner-guard.ts"))});
holdForLife(${JSON.stringify(join(held, "serve.own"))}, "shared"); console.log("held"); setInterval(() => {}, 60_000);`, "shared holder");
  expect(await refused(launch(held))).toContain("already owns this Ovis state directory");
  expect(readdirSync(held)).toEqual(["serve.own"]);
});

it("refuses a state folder an ordinary server has used, and leaves it as it was", async () => {
  const dir = state();
  const { server: ordinary } = await launchReady(dir, { OVIS_PROFILE: "", OVIS_PREVIEW: undefined });
  await stopServer(ordinary);
  const before = contents(dir);
  expect(before.length).toBeGreaterThan(0);
  const profile = launch(dir);
  expect(await bounded(profile.ready.then(() => "started", () => profile.exited), 20_000)).toBe(1);
  expect(await refused(profile)).toContain(realpathSync(dir));
  expect(contents(dir)).toEqual(before);
});

it("refuses a folder another server wrote into while the profile took its hold, and leaves what that server left", () => {
  const dir = realpathSync(state());
  guardLibrary.posix = (calls) => ({ ...calls, flock: (fd, operation) => { writeFileSync(join(dir, "telemetry.json"), "{}"); return calls.flock(fd, operation); } });
  cleanup.push(() => { delete guardLibrary.posix; });
  expect(() => claimServerState(dir)).toThrow(MachineProfileError);
  expect(readdirSync(dir)).toEqual(["telemetry.json"]);
});

it("leaves the serve.own another server made right before this start would make it, when it refuses the folder", () => {
  const dir = realpathSync(state()), hold = join(dir, "serve.own"), open = fs.openSync;
  let theirs: number | undefined;
  const made = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
    if (path === hold && theirs === undefined) {
      writeFileSync(hold, "", { mode: 0o600 });
      theirs = lstatSync(hold).ino;
      writeFileSync(join(dir, "telemetry.json"), "{}");
    }
    return (open as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof fs.openSync);
  cleanup.push(() => { made.mockRestore(); });
  expect(() => claimServerState(dir)).toThrow(MachineProfileError);
  expect([theirs !== undefined, lstatSync(hold).ino, readdirSync(dir).sort()]).toEqual([true, theirs ?? -1, ["serve.own", "telemetry.json"]]);
});

it("refuses an ordinary server whose folder a profile marked after its first look, before the device list is read", () => {
  const dir = state();
  marked(dir);
  let error: unknown;
  try {
    const server = createServer({ stateDir: dir, port: 0, hostname: "127.0.0.1", token, tailscaleOwner: null, sidecar: false });
    cleanup.push(() => server.stop());
  } catch (thrown) { error = thrown; }
  expect([String(error).includes(join(dir, "machine-profile.json")), readdirSync(dir)]).toEqual([true, ["machine-profile.json"]]);
});

it("refuses an ordinary server whose folder a profile marked while its herdr-core started, before it names its runtime or writes there", async () => {
  const dir = state();
  const server = launch(dir, fakeCore(`printf '%s' '{"profile":"machine"}' > '${join(dir, "machine-profile.json")}';`));
  expect(await refused(server)).toContain(join(dir, "machine-profile.json"));
  expect([server.output().includes("Runtime:"), readdirSync(dir)]).toEqual([false, ["machine-profile.json"]]);
});

it("names the runtime it serves after a herdr-core chosen in Settings falls back to herdr", async () => {
  const dir = state();
  writeFileSync(join(dir, "runtime-0.json"), JSON.stringify({ runtime: "herdr-core", previous: "herdr" }));
  const { server } = await launchReady(dir, { ...fakeCore(), OVIS_RUNTIME: "", OVIS_HC_BIN: join(scratch(), "hc-absent") });
  expect(server.output()).toContain("serving herdr.");
  expect(server.output()).toMatch(/^Runtime: herdr \(/m);
});

it("turns createServer's refusal of a folder marked after serve() looked into one sentence and exit 1, and stops the herdr-core it started", async () => {
  const dir = state(), preload = join(scratch(), "mark-late.ts");
  writeFileSync(preload, `import { writeFileSync } from "node:fs";
const log = console.log;
console.log = (...args) => { if (String(args[0]).startsWith("Runtime:")) writeFileSync(${JSON.stringify(join(dir, "machine-profile.json"))}, '{"profile":"machine"}', { mode: 0o600 }); log(...args); };\n`);
  const server = launch(dir, { ...fakeCore(), BUN_OPTIONS: `--preload=${preload}` });
  expect(await refused(server)).toContain(join(dir, "machine-profile.json"));
  expect([server.output().includes("Runtime: herdr-core"), readdirSync(dir).includes("herdr-core.sock")]).toEqual([true, false]);
});

it("refuses a state folder whose machine-profile.json is not its own, naming that file, and leaves it as it was", async () => {
  const dir = realpathSync(state());
  writeFileSync(join(dir, "machine-profile.json"), '{"profile":"other"}', { mode: 0o600 });
  const before = contents(dir);
  expect(await refused(launch(dir))).toContain(join(dir, "machine-profile.json"));
  expect(contents(dir)).toEqual(before);
});

it("takes an empty state folder, marks it, and starts again where a killed profile left its mark and socket", async () => {
  const dir = state();
  const { server: first } = await launchReady(dir);
  const marker = join(dir, "machine-profile.json");
  expect([JSON.parse(readFileSync(marker, "utf8")), statSync(marker).mode & 0o777]).toEqual([{ profile: "machine" }, 0o600]);
  await stopServer(first);
  expect(lstatSync(join(dir, "serve.sock")).isSocket()).toBe(true);
  await launchReady(dir);
  expect((await owner(dir, "/api/health")).status).toBe(200);
});

it("ignores OVIS_TOKEN and says so once at its start, and names the devices paired at its own address that cannot reach it", async () => {
  const dir = state(), secret = "machine-contract-cookie";
  marked(dir);
  const id = cookieRow(dir, secret);
  const { server, base } = await launchReady(dir);
  expect([server.output().split("\n").filter((line) => line.includes("OVIS_TOKEN")).length, server.output().includes(id)]).toEqual([1, true]);
  for (const shape of [headers, { cookie: `ovis_device=${secret}` }]) {
    expect([(await fetch(`${base}/api/session`, { headers: shape })).status, await (await fetch(`${base}/api/health`, { headers: shape })).text()]).toEqual([401, '{"ok":true}']);
  }
  expect(await (await owner(dir, "/api/health")).json()).toMatchObject({ auth: { via: "local" } });
});

it("makes its folder 0700 and its socket 0600 under umask 002, gives the umask back, and names the socket in its lease", async () => {
  const dir = join(state(), "made");
  const { server, base } = await launchReady(dir, { HOME: scratch() }, "002");
  const socket = join(realpathSync(dir), "serve.sock");
  expect([statSync(dir).mode & 0o7777, lstatSync(socket).isSocket(), lstatSync(socket).mode & 0o7777]).toEqual([0o700, true, 0o600]);
  if (process.platform === "linux") expect(/^Umask:\s+(\d+)$/m.exec(readFileSync(`/proc/${server.child.pid}/status`, "utf8"))?.[1]).toBe("0002");
  expect(JSON.parse(readFileSync(join(dir, "serve.lock", "http.json"), "utf8"))).toEqual({ port: Number(new URL(base).port), hostname: "127.0.0.1", socket, door: 1 });
  chmodSync(dir, 0o600);
  try {
    expect(await Bun.connect({ unix: socket, socket: { data() {} } }).then((c) => { c.end(); return "connected"; }, (e: { code?: string }) => e.code)).toBe("EACCES");
  } finally { chmodSync(dir, 0o700); }
});

const unsafe: [string, () => { told: string; looked: string }][] = [
  ["a folder above it that everyone can write", () => { const above = state(); chmodSync(above, 0o777); cleanup.push(() => chmodSync(above, 0o700)); return { told: join(above, "state"), looked: above }; }],
  ["a state folder of mode 0755", () => { const dir = state(); chmodSync(dir, 0o755); return { told: dir, looked: dir }; }],
];
it.each(unsafe)("refuses to start with %s, and writes nothing", async (_, setup) => {
  const { told, looked } = setup();
  const before = readdirSync(looked).sort();
  expect(await refused(launch(told, { HOME: scratch() }))).toContain(realpathSync(looked));
  expect(readdirSync(looked).sort()).toEqual(before);
});

it.skipIf(process.getuid?.() === 0)("refuses a state folder that root owns", async () => {
  const sentence = await refused(launch("/root", { HOME: scratch() }));
  expect([sentence.includes("/root"), sentence.includes("EACCES")]).toEqual([true, false]);
});

it("starts in a folder of a mktemp -d under /tmp", async () => {
  const dir = mkdtempSync("/tmp/ovis-machine-walk-");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await launchReady(join(dir, "state"), { HOME: scratch() });
  expect((await owner(join(dir, "state"), "/api/health")).status).toBe(200);
});

it("refuses a state folder whose socket path would be longer than 100 bytes, and writes nothing", async () => {
  const above = realpathSync(state());
  const dir = join(above, "x".repeat(Math.max(1, 110 - above.length)));
  mkdirSync(dir, { mode: 0o700 });
  expect(Buffer.byteLength(join(dir, "serve.sock"))).toBeGreaterThan(100);
  expect([await refused(launch(dir, { HOME: scratch() })), readdirSync(dir)]).toEqual([expect.stringContaining("OVIS_STATE_DIR"), []]);
});

it("leaves no socket and no lease when its port is taken", async () => {
  const dir = state();
  const squatter = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  cleanup.push(() => squatter.stop(true));
  await refused(launch(dir, { PORT: String(squatter.port), HOME: scratch() }));
  expect([existsSync(join(dir, "serve.sock")), existsSync(join(dir, "serve.lock"))]).toEqual([false, false]);
});

it("keeps an ordinary server with the preview off a folder a profile marked, running or killed, and a profile off a folder an ordinary server uses", async () => {
  const dir = state();
  const { server: profile } = await launchReady(dir, { HOME: scratch() });
  const before = readdirSync(dir).sort();
  expect(await refused(launch(dir, { OVIS_PROFILE: "", HOME: scratch() }))).toContain(join(dir, "machine-profile.json"));
  expect(readdirSync(dir).sort()).toEqual(before);
  await stopServer(profile);
  expect(await refused(launch(dir, { OVIS_PROFILE: "", HOME: scratch() }))).toContain(join(dir, "machine-profile.json"));
  const other = state();
  const { base } = await launchReady(other, { OVIS_PROFILE: "", HOME: scratch() });
  await refused(launch(other, { HOME: scratch() }));
  expect((await fetch(`${base}/api/health`, { headers })).status).toBe(200);
});

it.each(["running", "stopped"] as const)("refuses an ordinary server without the preview on a folder of a %s profile, leaving it untouched", async (stateMode) => {
  const dir = state();
  const { server: profile } = await launchReady(dir);
  if (stateMode === "stopped") expect(await stopServer(profile, "SIGTERM")).toBe(0);
  const before = contents(dir);
  expect(before.map(([name]) => name)).toContain("machine-profile.json");
  const ordinary = launch(dir, { OVIS_PROFILE: "", OVIS_PREVIEW: undefined });
  expect(await bounded(ordinary.ready.then(() => "started", () => ordinary.exited), 20_000)).toBe(1);
  expect([await refused(ordinary), contents(dir)]).toEqual([expect.stringContaining(join(dir, "machine-profile.json")), before]);
  if (stateMode === "running") expect((await owner(dir, "/api/health")).status).toBe(200);
});

it.each(["FIFO", "non-profile marker"] as const)("starts an ordinary server without the preview beside a %s machine-profile.json", async (kind) => {
  const dir = state(), marker = join(dir, "machine-profile.json");
  if (kind === "FIFO") expect(Bun.spawnSync(["mkfifo", marker]).exitCode).toBe(0);
  else writeFileSync(marker, '{"profile":"other"}', { mode: 0o600 });
  const { base } = await launchReady(dir, { OVIS_PROFILE: "", OVIS_PREVIEW: undefined });
  expect((await fetch(`${base}/api/health`, { headers })).status).toBe(200);
});

it("lets exactly one of a profile and an ordinary server started at the same moment on one folder run", async () => {
  const pairs = Array.from({ length: 5 }, () => {
    const dir = state();
    return [launch(dir, { HOME: scratch() }), launch(dir, { OVIS_PROFILE: "", HOME: scratch() })];
  });
  const outcomes = await Promise.all(pairs.map((started) => Promise.all(started.map((s) => bounded(s.ready.then(() => "ready", () => s.exited), 30_000)))));
  await Promise.all(pairs.flat().map((s) => stopServer(s)));
  for (const outcome of outcomes) expect(outcome.filter((one) => one === "ready")).toHaveLength(1);
});

it("starts an ordinary server whose hold cannot be taken for another reason, and refuses a profile there", async () => {
  const dir = state();
  mkdirSync(join(dir, "serve.own"));
  const { server: ordinary } = await launchReady(dir, { OVIS_PROFILE: "", HOME: scratch() });
  expect(ordinary.errors()).toContain(join(dir, "serve.own"));
  await stopServer(ordinary, "SIGTERM");
  marked(dir);
  expect(await refused(launch(dir, { HOME: scratch() }))).toContain("serve.own");
});
