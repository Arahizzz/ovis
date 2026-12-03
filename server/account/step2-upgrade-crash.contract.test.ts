import { expect, test } from "bun:test";
import { join } from "node:path";
import { bounded } from "../relay/test-helpers.ts";
import { ACCOUNT } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import { REMOVAL_FILE } from "./removal-evidence.ts";
import {
  credentialStatus, makeSiblingDirs, pairBrowser, pairMember, startUpgraded, useV057, withApp,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("ovis-upgrade-crash-");
const crashCells = (["stamped-registry", "first-sibling-publication", "durable-revoke"] as const)
  .flatMap(boundary => (["writer", "sibling"] as const).map(restart => [boundary, restart] as const));

test.skipIf(!suite.available || process.platform === "win32").each(crashCells)("SIGKILL after %s, first restart=%s", async (boundary, restart) => {
  const { a, b } = makeSiblingDirs(suite.root);
  const key = await phone();
  const { id, cookie } = await withApp(suite.release(a), async old => {
    const id = pairMember(old, "Victim", key.spki, ACCOUNT);
    const cookie = pairBrowser(old, "Surviving browser").token;
    expect(await credentialStatus(old.port, cookie)).toBe(200);
    expect(old.context.services.devices.sessionRow(id)?.key).toBe(key.spki);
    return { id, cookie };
  });
  await suite.release(a, { siblingStateDir: b }).stop();
  if (boundary === "first-sibling-publication") {
    // An unrelated new row causes a two-folder publication. The tested phone already worked in both folders.
    await withApp(suite.release(b), async other => {
      expect(await credentialStatus(other.port, cookie)).toBe(200);
      expect(other.context.services.devices.pair(other.context.services.devices.startPairing().code, "Sibling phone", "drive")).not.toBeNull();
    });
  }
  const childCode = `
    const config = ${JSON.stringify({ a, b, id, boundary, removalPath: join(a, REMOVAL_FILE), registryPath: join(a, "devices.json") })};
    const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "../index.ts"))});
    const { privateStateFs } = await import(${JSON.stringify(join(import.meta.dir, "../private-state.ts"))});
    const rename = privateStateFs.renameSync;
    let armed = config.boundary !== "durable-revoke";
    privateStateFs.renameSync = (from, to) => {
      rename(from, to);
      const path = String(to);
      if (armed && (
        config.boundary === "durable-revoke" ? path === config.removalPath
        : path === config.registryPath
      )) process.kill(process.pid, "SIGKILL");
    };
    const app = createServer({
      stateDir: config.a,
      ...(config.boundary === "stamped-registry" ? {} : { siblingStateDir: config.b }),
      port: 0, hostname: "127.0.0.1", token: "matrix-owner",
      tailscaleOwner: null, sidecar: false, accountOpensAll: true, accountService: { url: "off" },
    });
    if (config.boundary === "durable-revoke") {
      armed = true;
      app.context.services.devices.revoke(config.id);
    }
    await app.stop();
  `;
  // Without env, Bun.spawn hands the child the environment this process started with, not the
  // HERDR_SOCKET the test preload set: the child's server would reach the user's own herdr.
  const child = Bun.spawn([process.execPath, "-e", childCode], {
    env: { ...process.env }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  try {
    await bounded(child.exited, 5_000);
    expect(child.signalCode).toBe("SIGKILL");
  } finally { if (!child.killed && child.exitCode === null) child.kill("SIGKILL"); }

  for (const stateDir of restart === "writer" ? [a, b] : [b, a]) {
    await withApp(startUpgraded(stateDir, { siblingStateDir: stateDir === a ? b : a }), async next => {
      const { devices } = next.context.services;
      expect(await credentialStatus(next.port, cookie)).toBe(200);
      if (boundary === "durable-revoke") {
        expect(devices.sessionRow(id)).toBeNull();
        expect(devices.isTombstoned(key.spki)).toBe(true);
      } else {
        expect(devices.sessionRow(id)?.key).toBe(key.spki);
        expect(devices.isAccountApproverSession(id, key.spki)).toBe(false);
        expect(devices.originOf(id)?.admit_no ?? 0).toBe(0);
      }
    });
  }
}, 18_000);
