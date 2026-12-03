import { expect, test } from "bun:test";
import { rotateRelayIdentity, savedServerId } from "../relay/identity.ts";
import { ACCOUNT } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import {
  credentialStatus, makeSiblingDirs, pairBrowser, pairMember, startUpgraded, useV057, withApp,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("upgrade-browser-sibling-");
const cells = (["A", "B"] as const).flatMap(first =>
  (["kept", "deleted", "foreign"] as const).map(history => [first, history] as const));

test.skipIf(!suite.available).each(cells)("browser-only sibling first=%s history=%s", async (first, history) => {
  const { a, b } = makeSiblingDirs(suite.root, "cell-", false);
  const folders = { A: a, B: b };
  const siblingOf = (folder: "A" | "B") => folders[folder === "A" ? "B" : "A"];
  const owner = await phone();
  await withApp(suite.release(folders.A), member => { pairMember(member, "Account member", owner.spki, ACCOUNT); });
  const { token, id } = await withApp(suite.release(folders.B), async browser => {
    const paired = pairBrowser(browser, "Browser-only phone");
    expect(await credentialStatus(browser.port, paired.token)).toBe(200);
    expect(savedServerId(folders.B)).toBeUndefined();
    return { token: paired.token, id: paired.device.id };
  });
  const second = first === "A" ? "B" : "A";
  for (const folder of ["A", "A", "B"] as const) {
    await withApp(suite.release(folders[folder], { siblingStateDir: siblingOf(folder) }), async merged => {
      expect(await credentialStatus(merged.port, token)).toBe(200);
    });
  }
  expect(savedServerId(folders.B)).toBeUndefined();
  if (history === "deleted") {
    await withApp(suite.release(folders.B), async old => {
      expect(old.context.services.devices.revoke(id)).toBe(true);
      expect(await credentialStatus(old.port, token)).toBe(401);
    });
  }
  if (history === "foreign") rotateRelayIdentity(folders.B);
  const outcomes: number[] = [];
  for (const folder of [first, second, first] as const) {
    outcomes.push(await withApp(startUpgraded(folders[folder], { siblingStateDir: siblingOf(folder) }), app => credentialStatus(app.port, token)));
  }
  expect(outcomes).toEqual([first, second, first].map(folder =>
    history === "deleted" || history === "foreign" && folder === "A" ? 401 : 200));
}, 15_000);
