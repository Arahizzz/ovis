import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppServer, credentialStatus, hasReleaseFixtures, pairBrowser, startUpgraded, v057Fixture, withApp,
} from "./step2-upgrade-v057.test-helpers.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-upgrade-v056-"));
let from056: Awaited<ReturnType<typeof v057Fixture>>;
let through057: typeof from056;
const available = hasReleaseFixtures("v0.5.6", "v0.5.7");
beforeAll(async () => {
  if (!available) return;
  [from056, through057] = await Promise.all([v057Fixture(join(root, "v056"), "v0.5.6"), v057Fixture(join(root, "v057"))]);
}, 30_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test.skipIf(!available).each([
  ["direct", "paired"], ["direct", "gated-empty"],
  ["via-v0.5.7", "paired"], ["via-v0.5.7", "gated-empty"],
] as const)("v0.5.6 upgrade path=%s registry=%s", async (path, registry) => {
  const stateDir = mkdtempSync(join(root, "state-"));
  const credential = await withApp(from056(stateDir), async app => {
    const paired = pairBrowser(app, "Existing phone");
    expect(await credentialStatus(app.port, paired.token)).toBe(200);
    if (registry === "gated-empty") {
      expect(app.context.services.devices.revoke(paired.device.id)).toBe(true);
      expect(await credentialStatus(app.port, paired.token)).toBe(401);
    }
    return paired.token;
  });

  const status = registry === "paired" ? 200 : 401;
  const check = (opened: AppServer) => withApp(opened, async app => {
    expect(await credentialStatus(app.port, credential)).toBe(status);
    expect(await credentialStatus(app.port, "never-paired")).toBe(401);
  });
  try {
    if (path === "via-v0.5.7") await check(through057(stateDir));
    await check(startUpgraded(stateDir));
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
