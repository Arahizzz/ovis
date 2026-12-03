import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempTracker, withEnv } from "../server-test-helpers.ts";
import { findHc } from "./discovery.ts";
import { coreConnection, HC_MOVED, hcBin, hcRecovery, NoAltRuntimeError, startRuntime } from "./runtime.ts";
import { capabilities, HERDR, HERDR_CORE } from "../runtime/capabilities.ts";
import { socketAddress } from "../herdr/client.ts";
import { finishHerdrIdentity } from "../finishes.ts";
import { FakeHcCore } from "./core.fake.ts";

/** an hc stand-in found, so no test looks at the developer's own PATH, shell or hc */
const standIn = async () => ({ bin: "/nonexistent/hc", version: "0.1.17" });
/** nor the developer's login shell: the terminal environment it would read, none */
const noLogin = async () => ({});
const platform = process.platform;
/** where a stand-in hc is found at all: discovery runs one only when every folder above it is safe, which a shared TMPDIR need not be */
const checkedTmp = platform === "win32" ? tmpdir() : "/tmp";
const dirs = tempTracker("ovis-hc-");
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  dirs.cleanup();
  mock.restore();
  Object.defineProperty(process, "platform", { value: platform });
});

function checkedDir(prefix: string): string {
  const dir = mkdtempSync(join(checkedTmp, prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hcIn(dir: string, folder: string, says: string, name = "herdr-core"): string {
  mkdirSync(join(dir, folder), { recursive: true, mode: 0o755 });
  const path = join(dir, folder, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${says}'\n`, { mode: 0o755 });
  return path;
}

function envCaptureBin(dir: string): { bin: string; out: string } {
  const out = join(dir, "connect-env"), bin = join(dir, "herdr-core");
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'hc 0.1.17'; else env > '${out}'; fi\n`, { mode: 0o755 });
  return { bin, out };
}

async function withAdapter<T>(
  stateDir: string,
  find: Parameters<typeof startRuntime>[1],
  readEnv: Parameters<typeof startRuntime>[2],
  fn: (adapter: NonNullable<Awaited<ReturnType<typeof startRuntime>>>) => Promise<T> | T,
): Promise<T> {
  const adapter = await startRuntime(stateDir, find, readEnv);
  if (!adapter) throw new Error("runtime did not start");
  try { return await fn(adapter); } finally { await adapter.stop(); }
}

it.skipIf(platform === "win32")("refuses to start on an unrelated hc named in OVIS_HC_BIN, and runs no other", async () => {
  const dir = checkedDir("ovis-hc-found-");
  const bad = hcIn(dir, "bin", "herbstclient 0.9.5", "hc");
  const core = hcIn(dir, "bin", "hc 0.1.17", "herdr-core");
  await withEnv({ OVIS_RUNTIME: "herdr-core", OVIS_HC_BIN: bad, PATH: join(dir, "bin") }, async () => {
    const started = startRuntime(join(dir, "state"), () => findHc({ env: process.env, home: dir, loginShellPath: async () => null, usualDirs: [] }), noLogin);
    await expect(started).rejects.toThrow("OVIS_HC_BIN");
    expect(hcBin()).not.toBe(core);
  });
});

it.skipIf(platform === "win32")("runs another hc when the app's own does not answer, and logs which one in its place", async () => {
  const dir = checkedDir("ovis-hc-bundled-");
  const own = hcIn(dir, "app", "herbstclient 0.9.5");
  const other = hcIn(dir, "usual", "hc 0.1.17");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, () =>
    withAdapter(join(dir, "state"), () => findHc({ env: { OVIS_HC_BIN: own, OVIS_HC_BIN_BUNDLED: "1", PATH: join(dir, "empty") }, home: dir, loginShellPath: async () => null, usualDirs: [join(dir, "usual")] }), noLogin, () => {
      expect(hcBin()).toBe(other);
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(own));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(other);
    }));
});

it.skipIf(platform === "win32")("finds a moved hc again where only the login shell's PATH shows it, as the start did", async () => {
  const dir = checkedDir("ovis-hc-moved-");
  const old = hcIn(dir, "old", "hc 0.1.17");
  let login = join(dir, "old");
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, () =>
    withAdapter(join(dir, "state"), () => findHc({ env: { PATH: join(dir, "empty") }, home: dir, loginShellPath: async () => login, usualDirs: [] }), noLogin, async () => {
      expect(hcBin()).toBe(old);
      rmSync(old);
      const moved = hcIn(dir, "new", "hc 0.1.18");
      login = join(dir, "new");
      hcBin();
      await hcRecovery();
      expect(hcBin()).toBe(moved);
    }));
});

it.skipIf(platform === "win32")("never runs a file the search did not just verify: one that fails --version is passed over", async () => {
  const dir = checkedDir("ovis-hc-replaced-");
  const old = hcIn(dir, "old", "hc 0.1.17");
  hcIn(dir, "other", "hc 0.1.16");
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, () =>
    withAdapter(join(dir, "state"), () => findHc({ env: { PATH: join(dir, "empty") }, home: dir, loginShellPath: async () => null, usualDirs: [join(dir, "old"), join(dir, "other")] }), noLogin, async () => {
      expect(hcBin()).toBe(old);
      rmSync(old);
      const replaced = hcIn(dir, "other", "herbstclient 0.9.5");
      hcBin();
      await hcRecovery();
      expect(hcBin()).not.toBe(replaced);
      hcIn(dir, "old", "herbstclient 0.9.5");
      expect(hcBin()).toBe(HC_MOVED);
      await hcRecovery();
      expect(hcBin()).toBe(HC_MOVED);
    }));
});

it.skipIf(platform === "win32")("starts nothing, and runs no other hc, when none answers as herdr-core's", async () => {
  const dir = dirs.make("ovis-hc-none-");
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, async () => {
    await expect(startRuntime(join(dir, "state"), async () => null, noLogin)).rejects.toThrow(/no herdr-core found/);
    let read = false;
    const reading = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); read = true; return {}; };
    await expect(startRuntime(join(dir, "state"), async () => { throw new Error("search failed"); }, reading)).rejects.toThrow("search failed");
    expect(read).toBeTrue();
    expect(existsSync(join(dir, "state"))).toBe(false);
  });
});

it.skipIf(platform === "win32")("names each hc it passed over, and why, when none is found", async () => {
  const dir = checkedDir("ovis-hc-refused-");
  const refused = hcIn(dir, "open", "hc 0.1.17");
  chmodSync(join(dir, "open"), 0o777);
  cleanups.push(() => chmodSync(join(dir, "open"), 0o755));
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, async () => {
    const start = startRuntime(join(dir, "state"), (onRefused) => findHc({ env: { PATH: join(dir, "open") }, home: dir, loginShellPath: async () => null, usualDirs: [], ...(onRefused ? { onRefused } : {}) }), noLogin);
    const error = await start.then(() => null, (failure: unknown) => failure as Error);
    expect(error?.message).toContain(`${refused}: ${join(dir, "open")} is writable by everyone`);
    expect(error?.message).toContain("OVIS_HC_BIN");
  });
});

it.skipIf(platform === "win32")("tightens an existing state directory and socket on every start", async () => {
  const dir = dirs.make("ovis-hc-mode-");
  await withEnv({ OVIS_RUNTIME: "herdr-core", HERDR_SOCKET: process.env["HERDR_SOCKET"] }, async () => {
    for (let start = 0; start < 2; start++) {
      chmodSync(dir, 0o755);
      await withAdapter(dir, standIn, noLogin, (adapter) => {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(adapter.socketPath).mode & 0o777).toBe(0o600);
        expect(process.env["HERDR_SOCKET"]).toBe(adapter.socketPath);
      });
    }
  });
});

it.skipIf(platform === "win32")("runs hc connect with HERDR_SOCKET as it was before the adapter took it", async () => {
  const dir = dirs.make("ovis-hc-herdr-socket-");
  const { bin, out } = envCaptureBin(dir);
  await withEnv({ OVIS_RUNTIME: "herdr-core", HC_SOCKET: join(dir, "hc.sock"), HERDR_SOCKET: join(dir, "herdr.sock") }, () =>
    withAdapter(join(dir, "state"), async () => ({ bin, version: "0.1.17" }), noLogin, async (adapter) => {
      expect(process.env["HERDR_SOCKET"]).toBe(adapter.socketPath);
      await coreConnection().hello().catch(() => null);
      expect(readFileSync(out, "utf8").split("\n").filter((l) => l.startsWith("HERDR_SOCKET="))).toEqual([`HERDR_SOCKET=${join(dir, "herdr.sock")}`]);
    }));
});

it.skipIf(platform === "win32")("runs hc connect in the user's terminal environment, so a core it starts hands that to every pane", async () => {
  const dir = dirs.make("ovis-hc-terminal-env-");
  const { bin, out } = envCaptureBin(dir);
  const terminal = { NO_COLOR: "", GH_TOKEN: "from-profile", HC_SOCKET: join(dir, "elsewhere.sock") };
  await withEnv({ OVIS_RUNTIME: "herdr-core", HC_SOCKET: join(dir, "hc.sock"), NO_COLOR: "1", HERDR_SOCKET: process.env["HERDR_SOCKET"] }, () =>
    withAdapter(join(dir, "state"), async () => ({ bin, version: "0.1.17" }), async () => terminal, async () => {
      await coreConnection().hello().catch(() => null);
      expect(readFileSync(out, "utf8").split("\n").filter((l) => /^(NO_COLOR|GH_TOKEN|HC_SOCKET)=/.test(l)).sort())
        .toEqual(["GH_TOKEN=from-profile", `HC_SOCKET=${join(dir, "hc.sock")}`, "NO_COLOR="]);
    }));
});

it.skipIf(platform === "win32")("starts without waiting for the login shell when a core already runs", async () => {
  const dir = dirs.make("ovis-hc-core-runs-");
  const bin = join(dir, "herdr-core");
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = --version ] && echo 'hc 0.1.17'\n`, { mode: 0o755 });
  const core = Bun.listen({ unix: join(dir, "hc.sock"), socket: { data() {} } });
  let release = (_env: Record<string, string>) => {};
  cleanups.push(() => { release({}); core.stop(true); });
  const pending = new Promise<Record<string, string>>((resolve) => { release = resolve; });
  await withEnv({ OVIS_RUNTIME: "herdr-core", HC_SOCKET: join(dir, "hc.sock"), HERDR_SOCKET: process.env["HERDR_SOCKET"] }, async () => {
    const adapter = await startRuntime(join(dir, "state"), async () => ({ bin, version: "0.1.17" }), () => pending);
    expect(adapter).not.toBeNull();
    adapter?.stop();
  });
});

it.skipIf(platform === "win32")("waits for the login shell when the core's socket file is left with nothing listening", async () => {
  const dir = dirs.make("ovis-hc-stale-socket-");
  const { bin, out } = envCaptureBin(dir);
  writeFileSync(join(dir, "hc.sock"), "");
  const late = async () => { await new Promise((resolve) => setImmediate(resolve)); return { GH_TOKEN: "from-profile" }; };
  await withEnv({ OVIS_RUNTIME: "herdr-core", HC_SOCKET: join(dir, "hc.sock"), HERDR_SOCKET: process.env["HERDR_SOCKET"] }, () =>
    withAdapter(join(dir, "state"), async () => ({ bin, version: "0.1.17" }), late, async () => {
      await coreConnection().hello().catch(() => null);
      expect(readFileSync(out, "utf8").split("\n")).toContain("GH_TOKEN=from-profile");
    }));
});

it.skipIf(platform === "win32")("names the herdr by the core hc reached: the same after a server restart, another for a new core", async () => {
  const dir = dirs.make("ovis-hc-identity-");
  let core: { close: () => Promise<void> } | null = null;
  cleanups.push(() => { void core?.close(); });
  const bridge = join(dir, "bridge.ts"), bin = join(dir, "hc"), socket = join(dir, "hc.sock");
  writeFileSync(bridge, "const socket = await Bun.connect({ unix: process.env.HC_SOCKET!, socket: { data(_, bytes) { process.stdout.write(bytes); }, close() { process.exit(0); } } });\nfor await (const chunk of Bun.stdin.stream()) socket.write(chunk);\nsocket.end();\n");
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'hc 0.1.23'; exit 0; fi\nexec '${process.execPath}' '${bridge}'\n`, { mode: 0o755 });
  const serve = async (pid: number) => { await core?.close(); rmSync(socket, { force: true }); core = await new FakeHcCore({ pid }).listen(socket); };
  await withEnv({ OVIS_RUNTIME: "herdr-core", HC_SOCKET: socket, HERDR_SOCKET: process.env["HERDR_SOCKET"] }, async () => {
    const run = () => withAdapter(join(dir, "state"), async () => ({ bin, version: "0.1.23" }), noLogin, () => {
      const named = finishHerdrIdentity();
      process.env["HC_SOCKET"] = join(dir, "elsewhere.sock");
      writeFileSync(join(dir, "elsewhere.sock"), "");
      expect(finishHerdrIdentity()).toBe(named);
      process.env["HC_SOCKET"] = socket;
      return named;
    });
    await serve(101);
    const before = await run();
    expect(before).not.toBeNull();
    expect(await run()).toBe(before);
    await serve(102);
    expect(await run()).not.toBe(before);
  });
});

it.skipIf(platform === "win32")("refuses another user's state directory before changing its mode", async () => {
  const dir = dirs.make("ovis-hc-owner-");
  chmodSync(dir, 0o755);
  spyOn(process, "geteuid").mockReturnValue(statSync(dir).uid + 1);
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, async () => {
    await expect(startRuntime(dir, standIn, noLogin)).rejects.toThrow();
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(existsSync(join(dir, "herdr-core.sock"))).toBe(false);
  });
});

it("rejects herdr-core on an OS it is not served on before creating state", async () => {
  const state = join(dirs.make("ovis-hc-freebsd-"), "state");
  Object.defineProperty(process, "platform", { value: "freebsd" });
  await withEnv({ OVIS_RUNTIME: "herdr-core" }, async () => {
    await expect(startRuntime(state, standIn, noLogin)).rejects.toThrow(/not freebsd/);
    expect(existsSync(state)).toBe(false);
    expect(capabilities()).toBe(HERDR);
  });
});

it("refuses alt-runtime with its own error, and never serves herdr in its place", async () => {
  const state = join(dirs.make("ovis-alt-runtime-"), "state");
  await withEnv({ OVIS_RUNTIME: "alt-runtime", HERDR_SOCKET: "default-socket" }, async () => {
    await expect(startRuntime(state, standIn, noLogin)).rejects.toBeInstanceOf(NoAltRuntimeError);
    expect(existsSync(state)).toBe(false);
    expect(capabilities()).toBe(HERDR);
    expect(process.env["HERDR_SOCKET"]).toBe("default-socket");
  });
});

it("names herdr-core as the runtime served while it runs, and herdr again once it stops", async () => {
  const dir = dirs.make("ovis-hc-served-");
  await withEnv({ OVIS_RUNTIME: "herdr-core", HERDR_SOCKET: process.env["HERDR_SOCKET"] }, async () => {
    expect(capabilities()).toBe(HERDR);
    await withAdapter(join(dir, "state"), standIn, noLogin, () => { expect(capabilities()).toBe(HERDR_CORE); });
    expect(capabilities()).toBe(HERDR);
  });
});

it.skipIf(platform !== "win32")("serves herdr-core on Windows through a named pipe the herdr client reaches", async () => {
  const dir = dirs.make("ovis-hc-windows-");
  await withEnv({ OVIS_RUNTIME: "herdr-core", HERDR_SOCKET: process.env["HERDR_SOCKET"] }, async () => {
    await withAdapter(join(dir, "state"), standIn, noLogin, async (adapter) => {
      expect(adapter.socketPath).toMatch(/^\\\\\.\\pipe\\ovis-herdr-core-[0-9a-f]{32}$/);
      expect(process.env["HERDR_SOCKET"]).toBe(adapter.socketPath);
      expect(socketAddress(adapter.socketPath)).toBe(adapter.socketPath);
      await expect(startRuntime(join(dir, "state"), standIn, noLogin)).rejects.toThrow(/Another Ovis owns this state directory/);
      symlinkSync(join(dir, "state"), join(dir, "alias"), "junction");
      await expect(startRuntime(join(dir, "alias"), standIn, noLogin)).rejects.toThrow(/Another Ovis owns this state directory/);
    });
    await withAdapter(join(dir, "state"), standIn, noLogin, () => {});
  });
});

it("leaves the default runtime's state and socket unchanged even on Windows", async () => {
  const state = join(dirs.make("ovis-hc-default-"), "state");
  Object.defineProperty(process, "platform", { value: "win32" });
  await withEnv({ OVIS_RUNTIME: undefined, HERDR_SOCKET: "default-socket" }, async () => {
    expect(await startRuntime(state, standIn, noLogin)).toBeNull();
    expect(existsSync(state)).toBe(false);
    expect(capabilities()).toBe(HERDR);
    expect(process.env["HERDR_SOCKET"]).toBe("default-socket");
  });
});
