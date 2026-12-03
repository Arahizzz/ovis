import { expect, test } from "bun:test";
import { chmodSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REMOVAL_FILE } from "./removal-evidence.ts";
import { credentialStatus, pairBrowser, startUpgraded, useV057, withApp } from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("ovis-upgrade-damage-");

test.skipIf(!suite.available).each([
  ["devices.json", "truncated"], ["devices.json", "unreadable-target"],
  [REMOVAL_FILE, "missing"], [REMOVAL_FILE, "truncated"], [REMOVAL_FILE, "not-private"],
] as const)("upgraded PC refuses %s (%s) without rewriting it, then recovers", async (name, damage) => {
  if ((damage === "not-private" || damage === "unreadable-target") && process.platform === "win32") return;
  const stateDir = suite.dir("pc-");
  const token = await withApp(suite.release(stateDir), async old => {
    const tok = pairBrowser(old, "Existing phone").token;
    expect(await credentialStatus(old.port, tok)).toBe(200);
    return tok;
  });
  await withApp(startUpgraded(stateDir), async upgraded => {
    expect(await credentialStatus(upgraded.port, token)).toBe(200);
  });
  const path = join(stateDir, name);
  const intact = readFileSync(path, "utf8");
  const invalid = damage === "truncated" ? '{"v":' : intact;
  rmSync(path);
  const missingTarget = join(stateDir, "missing-registry");
  if (damage === "unreadable-target") symlinkSync(missingTarget, path);
  else if (damage !== "missing") writeFileSync(path, invalid, { mode: damage === "not-private" ? 0o666 : 0o600 });
  if (damage === "not-private") chmodSync(path, 0o666);
  await withApp(startUpgraded(stateDir), async unusable => {
    expect(await credentialStatus(unusable.port, token)).toBe(401);
    expect(await credentialStatus(unusable.port, "never-paired")).toBe(401);
    if (damage === "missing") expect(() => readFileSync(path)).toThrow();
    else if (damage === "unreadable-target") expect(readlinkSync(path)).toBe(missingTarget);
    else expect(readFileSync(path, "utf8")).toBe(invalid);
  });

  rmSync(path, { force: true });
  writeFileSync(path, intact, { mode: 0o600 });
  await withApp(startUpgraded(stateDir), async repaired => {
    expect(await credentialStatus(repaired.port, token)).toBe(200);
  });
});
