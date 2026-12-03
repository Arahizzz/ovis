import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import webpush from "web-push";
import { DeviceStore, type StoredDevice } from "./devices.ts";
import { PreferenceStore } from "./preferences.ts";
import { privateStateFs, writePrivateState } from "./private-state.ts";
import { startFakePushService, type FakePushService } from "./push.fake.ts";
import { createPushService, PUSH_EXTRA_KEYS } from "./push.ts";
import { mergeRegistries, mergeSiblingState, recordedLegacyCredential, siblingStateDir } from "./state-merge.ts";
import { tempTracker } from "../shared/fs-test-helpers.ts";

const dirs = tempTracker("ovis-state-merge-");
const fakes: FakePushService[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.stop();
  dirs.cleanup();
});

function install(): { root: string; active: string; sibling: string } {
  const root = dirs.make();
  const active = join(root, "herdr-web-ui"), sibling = join(root, "ovis");
  mkdirSync(active);
  mkdirSync(sibling);
  return { root, active, sibling };
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const device = (id: string, created = "2026-10-25T05:20:00.000Z"): StoredDevice =>
  ({ id: id.padStart(16, "0"), label: `Phone ${id}`, role: "drive", token_hash: hash(`token-${id}`), created_at: created, last_seen_at: null });
const writeDevices = (dir: string, devices: StoredDevice[], gate: string | null = devices[0]?.created_at ?? null) =>
  writeFileSync(join(dir, "devices.json"), JSON.stringify({ gate_closed_at: gate, devices }), { mode: 0o600 });
const registry = (dir: string) => JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")) as { gate_closed_at: string | null; devices: StoredDevice[] };
const ids = (dir: string) => registry(dir).devices.map((held) => held.id.replace(/^0+/, "")).sort();
const at = (minute: number) => new Date(Date.UTC(2026, 9, 25, 6, minute));
const writeJson = (path: string, value: unknown, mtime?: Date) => {
  writeFileSync(path, JSON.stringify(value));
  if (mtime) utimesSync(path, mtime, mtime);
};
const quiet = <T>(fn: () => T): T => {
  const said = spyOn(console, "error").mockImplementation(() => {});
  try { return fn(); } finally { said.mockRestore(); }
};
const failRename = <T>(target: string, fn: () => T, times = Infinity): T => {
  let left = times;
  const rename = privateStateFs.renameSync;
  const failing = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (to === target && left-- > 0) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    rename(from, to);
  });
  try { return quiet(fn); } finally { failing.mockRestore(); }
};
async function crashAt(root: string, active: string, sibling: string, target: string, when: "before" | "after"): Promise<number> {
  const script = join(root, `crash-${when}.ts`);
  writeFileSync(script, `
    import { privateStateFs } from ${JSON.stringify(join(import.meta.dir, "private-state.ts"))};
    import { mergeSiblingState } from ${JSON.stringify(join(import.meta.dir, "state-merge.ts"))};
    const rename = privateStateFs.renameSync;
    privateStateFs.renameSync = ((from: string, to: string) => {
      if (to === ${JSON.stringify(target)} && ${JSON.stringify(when)} === "before") process.exit(77);
      rename(from, to);
      if (to === ${JSON.stringify(target)}) process.exit(77);
    }) as typeof rename;
    mergeSiblingState(${JSON.stringify(active)}, ${JSON.stringify(sibling)});
  `);
  return Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "ignore" }).exited;
}
const baseRow = (more: Partial<StoredDevice>): StoredDevice => ({
  id: "a".repeat(16), label: "Phone", role: "drive", token_hash: "t", relay_public_key: "k",
  created_at: "2026-11-15T00:00:00.000Z", last_seen_at: null, ...more,
});
const mergeTwo = (own: StoredDevice, other: StoredDevice, rules?: Parameters<typeof mergeRegistries>[4]) =>
  mergeRegistries({ gate_closed_at: null, devices: [own] }, { gate_closed_at: null, devices: [other] }, { own: null, other: null }, undefined, rules).devices[0];

it("settled sibling twins share membership and the signed add only for the reconciled binding", () => {
  const plain = baseRow({ role: "watch" });
  const marked = { ...plain, account: "acct_old", account_add: { account: "acct_old" }, linked_at: plain.created_at, member_approved_in: "acct_old" };
  for (const account of [null, "acct_new", "acct_old"]) for (const [a, b] of [[plain, marked], [marked, plain]] as const) {
    const row = mergeTwo(a, b, { boundAccount: account, dropConflictingKeys: true });
    expect(row?.token_hash).toBe(plain.token_hash);
    expect([row?.account, row?.linked_at, row?.account_add]).toEqual(account === "acct_old"
      ? [marked.account, marked.linked_at, marked.account_add] : [undefined, undefined, undefined]);
    if (account !== "acct_old") expect(row?.member_approved_in).toBeUndefined();
  }
});

describe("paired devices of the install's other state dir", () => {
  it("without a shared identity a merge keeps only surviving, previously witnessed credentials", () => {
    const { active, sibling } = install();
    const kept = device("a"), removed = device("b"), added = device("c");
    writeDevices(active, []);
    writeDevices(sibling, [kept, removed]);
    expect(mergeSiblingState(active, sibling).devicesBlocked).toBeNull();
    const first = mergeSiblingState(active, sibling, undefined, { dropConflictingKeys: true, sharedLegacyIdentity: "ab".repeat(16) });
    expect([first.legacyCredential?.(kept), first.legacyCredential?.(removed)]).toEqual([true, true]);
    writeDevices(sibling, [kept, added]);
    expect(mergeSiblingState(active, sibling, undefined, { dropConflictingKeys: true }).devicesBlocked).toBeNull();
    expect(ids(active)).toEqual(["a", "c"]);
    const witnessed = recordedLegacyCredential(active);
    expect([kept, removed, added].map((row) => witnessed?.(row) ?? false)).toEqual([true, false, false]);
  });

  it("flag off: twins keep their local holds and a newly imported held row stays out", () => {
    const { active, sibling } = install();
    const twin = device("a"), held = "b".repeat(32), incoming = { ...device("b"), held }, conflict = device("c");
    writeDevices(active, [twin, { ...conflict, held }]);
    writeDevices(sibling, [{ ...twin, held }, incoming, { ...conflict, token_hash: hash("other-c") }]);
    expect(mergeSiblingState(active, sibling).devicesBlocked).toBeNull();
    const local = new DeviceStore(active), other = new DeviceStore(sibling);
    expect(local.sessionRow(twin.id)?.role).toBe("drive");
    expect(other.sessionRow(twin.id)).toBeNull();
    expect(other.match("token-c")).toBeNull();
    expect(other.match("other-c")?.id).toBe(conflict.id);
    expect(local.list(null).map((row) => row.id)).toContain(incoming.id);
    expect(local.match("token-b")).toBeNull();
    expect(registry(active).devices.find((row) => row.id === incoming.id)?.held).toBe(held);
  });

  it("are all kept at the first merge, the gate closed from the earliest evidence, both dirs ending alike", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a", "2026-10-25T05:22:00.000Z")]);
    writeDevices(sibling, [device("b")], "2026-10-25T05:19:00.000Z");
    const before = readFileSync(join(active, "devices.json"), "utf8");
    expect(mergeSiblingState(active, sibling, at(0)).devicesBlocked).toBeNull();
    expect(ids(active)).toEqual(["a", "b"]);
    const alike = (dir: string) => ({ ...registry(dir), devices: registry(dir).devices.map(({ imported: _copied, ...d }) => d) });
    expect(alike(active)).toEqual(alike(sibling));
    expect(registry(active).devices.map((d) => d.imported === true)).toEqual([false, true]);
    expect(registry(sibling).devices.map((d) => d.imported === true)).toEqual([true, false]);
    expect(registry(active).gate_closed_at).toBe("2026-10-25T05:19:00.000Z");
    expect(new DeviceStore(active).match("token-b")?.id).toBe(device("b").id);
    const [backup] = readdirSync(join(active, "state-merge-backups"));
    expect(readFileSync(join(active, "state-merge-backups", backup!, "devices.json"), "utf8")).toBe(before);
  });

  it("keep the narrower role of a device whose credential differs between the dirs", () => {
    const { active, sibling } = install();
    writeDevices(active, [{ ...device("a"), last_seen_at: "2026-10-25T05:30:00.000Z" }]);
    writeDevices(sibling, [{ ...device("a", "2026-10-25T05:10:00.000Z"), role: "watch", token_hash: hash("another"), last_seen_at: "2026-10-25T05:40:00.000Z" }]);
    quiet(() => mergeSiblingState(active, sibling, at(0)));
    expect(registry(active).devices[0]).toMatchObject({ role: "watch", token_hash: hash("token-a"), created_at: "2026-10-25T05:10:00.000Z", last_seen_at: "2026-10-25T05:40:00.000Z" });
  });

  it("keep the gate closed when both registries are gone after a merge that knew them", () => {
    for (const paired of [[device("a")], []]) {
      const { active, sibling } = install();
      writeDevices(active, paired, "2026-10-25T05:19:00.000Z");
      mergeSiblingState(active, sibling, at(0));
      for (const dir of [active, sibling]) rmSync(join(dir, "devices.json"));
      quiet(() => {
        const { devicesBlocked } = mergeSiblingState(active, sibling, at(1));
        expect(devicesBlocked).not.toBeNull();
        expect(new DeviceStore(active, devicesBlocked).gated).toBe(true);
      });
      expect(new DeviceStore(active).gated).toBe(true);
    }
  });

  it("keep the gate closed when the other dir holds only the evidence that it was", () => {
    const { active, sibling } = install();
    writeDevices(sibling, [], "2026-10-25T05:19:00.000Z");
    mergeSiblingState(active, sibling, at(0));
    expect(new DeviceStore(active).gated).toBe(true);
  });

  it("stay revoked on either side, and paired on either side, after the last merge", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("b")]);
    mergeSiblingState(active, sibling, at(0));
    writeDevices(active, [device("b"), device("d")], registry(active).gate_closed_at);
    writeDevices(sibling, [device("a"), device("c")], registry(sibling).gate_closed_at);
    mergeSiblingState(active, sibling, at(1));
    expect([ids(active), ids(sibling)]).toEqual([["c", "d"], ["c", "d"]]);
  });

  it("are not taken for revoked where the other dir never got them", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("b")]);
    failRename(join(sibling, "devices.json"), () => mergeSiblingState(active, sibling, at(0)));
    expect(ids(sibling)).toEqual(["b"]);
    mergeSiblingState(active, sibling, at(1));
    expect([ids(active), ids(sibling)]).toEqual([["a", "b"], ["a", "b"]]);
  });

  it("stay revoked after a merge that could not write the other dir", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a"), device("b")]);
    writeDevices(sibling, [device("a"), device("b")]);
    mergeSiblingState(active, sibling, at(0));
    writeDevices(active, [device("a")], registry(active).gate_closed_at);
    failRename(join(sibling, "devices.json"), () => mergeSiblingState(active, sibling, at(1)));
    mergeSiblingState(active, sibling, at(2));
    expect([ids(active), ids(sibling)]).toEqual([["a"], ["a"]]);
  });

  it("leave a closed gate in the other dir when it could not take them, or keep this store gated", () => {
    for (const failures of [1, Infinity]) {
      const { active, sibling } = install();
      writeDevices(active, [device("a")]);
      const blocked = failRename(join(sibling, "devices.json"), () => mergeSiblingState(active, sibling, at(0)).devicesBlocked, failures);
      if (failures === 1) {
        expect(blocked).toBeNull();
        expect(new DeviceStore(sibling).gated).toBe(true);
      } else {
        expect(blocked).toContain(sibling);
        expect(new DeviceStore(active, blocked).gated).toBe(true);
      }
    }
  });

  it("stay revoked after a first merge that could not write the other dir", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("b")]);
    failRename(join(sibling, "devices.json"), () => mergeSiblingState(active, sibling, at(0)));
    expect(new DeviceStore(active).revoke(device("b").id)).toBe(true);
    mergeSiblingState(active, sibling, at(1));
    expect([ids(active), ids(sibling)]).toEqual([["a"], ["a"]]);
  });

  it("are kept when the gate closed over a missing registry, once the other dir is repaired", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("a")]);
    mergeSiblingState(active, sibling, at(0));
    const repaired = readFileSync(join(sibling, "devices.json"), "utf8");
    rmSync(join(active, "devices.json"));
    writeFileSync(join(sibling, "devices.json"), "{ not json");
    expect(quiet(() => mergeSiblingState(active, sibling, at(1)).devicesBlocked)).not.toBeNull();
    expect(new DeviceStore(active).gated).toBe(true);
    writeFileSync(join(sibling, "devices.json"), repaired);
    mergeSiblingState(active, sibling, at(2));
    expect([ids(active), ids(sibling)]).toEqual([["a"], ["a"]]);
  });

  it("keep the gate closed by a placeholder in the other dir, whatever this dir holds", () => {
    for (const mine of [null, { gate_closed_at: null, devices: [] }]) {
      const { active, sibling } = install();
      writeJson(join(sibling, "devices.json"), { gate_closed_at: "2026-10-25T05:19:00.000Z", devices: [], placeholder: true });
      if (mine) writeJson(join(active, "devices.json"), mine);
      expect(mergeSiblingState(active, sibling, at(0)).devicesBlocked).toBeNull();
      expect(new DeviceStore(active).gated).toBe(true);
      expect(new DeviceStore(sibling).gated).toBe(true);
    }
  });

  it("are kept when a release before this one saved over the placeholder before the other dir was repaired", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("x")]);
    writeDevices(sibling, [device("x")]);
    mergeSiblingState(active, sibling, at(0));
    const repaired = readFileSync(join(sibling, "devices.json"), "utf8");
    rmSync(join(active, "devices.json"));
    writeFileSync(join(sibling, "devices.json"), "{ not json");
    quiet(() => mergeSiblingState(active, sibling, at(1)));
    writeDevices(active, [device("y")], "2026-10-25T06:00:00.000Z");
    writeFileSync(join(sibling, "devices.json"), repaired);
    mergeSiblingState(active, sibling, at(2));
    expect([ids(active), ids(sibling)]).toEqual([["x", "y"], ["x", "y"]]);
  });

  it("stay revoked when the merge crashed after publishing the registries, before its record", async () => {
    const { root, active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("b")]);
    expect(await crashAt(root, active, sibling, join(sibling, "devices.json"), "after")).toBe(77);
    expect(ids(sibling)).toEqual(["a", "b"]);
    expect(new DeviceStore(active).revoke(device("b").id)).toBe(true);
    mergeSiblingState(active, sibling, at(1));
    expect([ids(active), ids(sibling)]).toEqual([["a"], ["a"]]);
    expect(new DeviceStore(active).match("token-b")).toBeNull();
  });

  it("stay as they were when the merge crashed before publishing anything", async () => {
    const { root, active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("b")]);
    expect(await crashAt(root, active, sibling, join(active, "devices.json"), "before")).toBe(77);
    mergeSiblingState(active, sibling, at(1));
    expect([ids(active), ids(sibling)]).toEqual([["a", "b"], ["a", "b"]]);
  });

  it("stay revoked when the merge crashed after publishing, and the revocation left the registry's first bytes", async () => {
    const { root, active, sibling } = install();
    writePrivateState(join(active, "devices.json"), { gate_closed_at: "2026-10-25T05:20:00.000Z", devices: [device("a")] });
    writePrivateState(join(sibling, "devices.json"), { gate_closed_at: "2026-10-25T05:20:00.000Z", devices: [device("b")] });
    const original = readFileSync(join(active, "devices.json"), "utf8");
    expect(await crashAt(root, active, sibling, join(sibling, "devices.json"), "after")).toBe(77);
    expect(new DeviceStore(active).revoke(device("b").id)).toBe(true);
    expect(readFileSync(join(active, "devices.json"), "utf8")).toBe(original);
    mergeSiblingState(active, sibling, at(1));
    expect(ids(active)).toEqual(["a"]);
    expect(new DeviceStore(active).match("token-b")).toBeNull();
  });

  it("keep a device paired when the merge crashed before publishing, and an older release then saved a sighting", async () => {
    const { root, active, sibling } = install();
    writePrivateState(join(active, "devices.json"), { gate_closed_at: "2026-10-25T05:20:00.000Z", devices: [device("a")] });
    writePrivateState(join(sibling, "devices.json"), { gate_closed_at: "2026-10-25T05:20:00.000Z", devices: [device("b")] });
    expect(await crashAt(root, active, sibling, join(active, "devices.json"), "before")).toBe(77);
    expect(new DeviceStore(active).match("token-a")?.id).toBe(device("a").id);
    mergeSiblingState(active, sibling, at(1));
    expect([ids(active), ids(sibling)]).toEqual([["a", "b"], ["a", "b"]]);
    expect(readdirSync(active).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(sibling).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("stay revoked when the clock went back between merges", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("a")]);
    mergeSiblingState(active, sibling, at(10));
    writeDevices(active, [device("a"), device("b")], registry(active).gate_closed_at);
    failRename(join(sibling, "state-merge.json"), () => mergeSiblingState(active, sibling, at(5)));
    writeDevices(active, [device("a")], registry(active).gate_closed_at);
    mergeSiblingState(active, sibling, at(11));
    expect([ids(active), ids(sibling)]).toEqual([["a"], ["a"]]);
  });

  it("keep the old dir gated for older launchers when it could not be linked", () => {
    const { active: legacy, sibling: next } = install();
    mkdirSync(join(legacy, "bridges"));
    writeDevices(next, [device("a")]);
    mergeSiblingState(next, legacy, at(0));
    expect(new DeviceStore(legacy).gated).toBe(true);
    expect(new DeviceStore(legacy).match("token-a")?.id).toBe(device("a").id);
  });

  it("fail closed on disk too, for a release before this one, when they cannot be merged", () => {
    const { active, sibling } = install();
    writeDevices(sibling, [device("b")]);
    const pair = [realpathSync(active), realpathSync(sibling)].sort();
    writeJson(join(active, "state-merge.json"), { version: 1, seq: 1, at: "2026", dirs: pair, devices: [], preferences: { [realpathSync(sibling)]: { settings: null, muted_panes: [] } }, push: {} });
    writeJson(join(sibling, "preferences.json"), { revision: 1, settings: { language: "ko" } });
    quiet(() => {
      const { devicesBlocked } = mergeSiblingState(active, sibling, at(0));
      expect(devicesBlocked).toContain("state-merge.json");
      expect(new DeviceStore(active, devicesBlocked).gated).toBe(true);
    });
    expect(new DeviceStore(active).gated).toBe(true);
  });

  it("fail closed on a registry or merge record that cannot be read, writing neither registry", () => {
    for (const damage of ["registry", "record"] as const) {
      const { active, sibling } = install();
      writeDevices(active, [device("a")]);
      if (damage === "registry") writeFileSync(join(sibling, "devices.json"), "{ not json");
      else { writeDevices(sibling, [device("b")]); writeFileSync(join(active, "state-merge.json"), "[]"); }
      const files = [readFileSync(join(active, "devices.json"), "utf8"), readFileSync(join(sibling, "devices.json"), "utf8")];
      quiet(() => {
        const { devicesBlocked } = mergeSiblingState(active, sibling, at(0));
        expect(devicesBlocked).toContain(damage === "registry" ? join(sibling, "devices.json") : join(active, "state-merge.json"));
        expect([readFileSync(join(active, "devices.json"), "utf8"), readFileSync(join(sibling, "devices.json"), "utf8")]).toEqual(files);
        const store = new DeviceStore(active, devicesBlocked);
        expect(store.gated).toBe(true);
        expect(() => store.startPairing()).toThrow();
        expect(store.match("token-a")?.id).toBe(device("a").id);
      });
    }
  });

  it("carry how a row joined its account with the account it takes from its other copy, or none", () => {
    expect(mergeTwo(baseRow({}), baseRow({ account: "acct_1", linked_at: "2026-11-15T01:00:00.000Z", joined_by: "word" }))).toMatchObject({ account: "acct_1", joined_by: "word" });
    expect(mergeTwo(baseRow({}), baseRow({ account: "acct_1", linked_at: "2026-11-15T01:00:00.000Z", joined_by: "code" }))).toMatchObject({ account: "acct_1", joined_by: "code" });
    expect(mergeTwo(baseRow({ account: "acct_1", linked_at: "2026-11-15T02:00:00.000Z" }), baseRow({}))).not.toHaveProperty("joined_by");
    expect(mergeTwo(baseRow({ account: "acct_1", linked_at: "2026-11-15T01:00:00.000Z", joined_by: "code" }), baseRow({ account: "acct_2", relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z", joined_by: "code" }))).toMatchObject({ account: "acct_2", joined_by: "code" });
    expect(mergeTwo(baseRow({ account: "acct_1", linked_at: "2026-11-15T01:00:00.000Z", joined_by: "word" }), baseRow({ account: "acct_2", relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z", joined_by: "code" }))).toMatchObject({ account: "acct_2", joined_by: "word" });
  });

  it("keep a row's own-word join into one account when the later link, in its other copy, is into the account that approved it, in either order", () => {
    const row = (more: Partial<StoredDevice>) => baseRow({ added_by: "b".repeat(16), member_approved_in: "acct_1", ...more });
    const ownWord = row({ account: "acct_2", relay_public_key: "k2", linked_at: "2026-11-15T01:00:00.000Z", joined_by: "word" });
    const approved = row({ account: "acct_1", relay_public_key: "k1", linked_at: "2026-11-15T02:00:00.000Z" });
    expect(mergeTwo(ownWord, approved)).toMatchObject({ account: "acct_1", relay_public_key: "k1", joined_by: "word" });
    expect(mergeTwo(approved, ownWord)).toMatchObject({ account: "acct_1", relay_public_key: "k1", joined_by: "word" });
  });

  it("keep a row's own-word join when both copies are in its account, in either order, whichever copy's key is kept", () => {
    const row = (more: Partial<StoredDevice>) => baseRow({ account: "acct_1", ...more });
    const word = row({ linked_at: "2026-11-15T01:00:00.000Z", joined_by: "word" });
    for (const later of [row({ relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z" }), row({ relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z", joined_by: "code" })]) {
      expect(mergeTwo(word, later)).toMatchObject({ relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z", joined_by: "word" });
      expect(mergeTwo(later, word)).toMatchObject({ relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z", joined_by: "word" });
    }
    const code = row({ linked_at: "2026-11-15T01:00:00.000Z", joined_by: "code" });
    const unmarked = row({ relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z" });
    expect(mergeTwo(code, unmarked)).toMatchObject({ relay_public_key: "k2", joined_by: "code" });
    expect(mergeTwo(unmarked, code)).toMatchObject({ relay_public_key: "k2", joined_by: "code" });
    for (const odd of [null, "something else"] as unknown as StoredDevice["joined_by"][]) {
      const unknown = row({ linked_at: "2026-11-15T01:00:00.000Z", joined_by: odd });
      const vouched = row({ relay_public_key: "k2", linked_at: "2026-11-15T02:00:00.000Z", joined_by: "code" });
      expect(mergeTwo(unknown, vouched)).toMatchObject({ relay_public_key: "k2", joined_by: odd });
      expect(mergeTwo(vouched, unknown)).toMatchObject({ relay_public_key: "k2", joined_by: odd });
    }
  });

  it("tell a closed copy's twin approved on this PC's screen only for the same key and credential, and write its origin nowhere", () => {
    const row = (more: Partial<StoredDevice>): StoredDevice => ({ id: "a".repeat(16), label: "Phone", role: "drive", token_hash: "t", relay_public_key: "k", created_at: "2026-11-15T00:00:00.000Z", last_seen_at: null, ...more });
    const copy = row({ imported: true });
    const screen = { from: "pc" as const, how: "code" as const, by: null, admit_no: 3, at: "2026-11-15T00:00:00.000Z" };
    const told = (twin: StoredDevice) => {
      const twins: string[] = [];
      const { devices } = mergeRegistries({ gate_closed_at: null, devices: [copy] }, { gate_closed_at: null, devices: [twin] }, { own: null, other: null }, undefined,
        { dropConflictingKeys: true, onScreenApprovedTwin: approved => twins.push(approved.id) });
      return { twins, origin: devices[0]?.origin };
    };
    expect(told(row({ origin: screen }))).toEqual({ twins: [copy.id], origin: undefined });
    // another key, or another credential for the same key, or an origin from anywhere but this PC's screen: nothing
    expect(told(row({ relay_public_key: "k2", origin: screen }))).toEqual({ twins: [], origin: undefined });
    expect(told(row({ token_hash: "t2", origin: screen }))).toEqual({ twins: [], origin: undefined });
    expect(told(row({ origin: { ...screen, from: "remote" } }))).toEqual({ twins: [], origin: undefined });
  });

  it("change nothing more when merged again with nothing new", () => {
    const { active, sibling } = install();
    writeDevices(active, [device("a")]);
    writeDevices(sibling, [device("b")]);
    mergeSiblingState(active, sibling, at(0));
    const after = [readFileSync(join(active, "devices.json"), "utf8"), readFileSync(join(sibling, "devices.json"), "utf8")];
    mergeSiblingState(active, sibling, at(1));
    expect([readFileSync(join(active, "devices.json"), "utf8"), readFileSync(join(sibling, "devices.json"), "utf8")]).toEqual(after);
    expect(readdirSync(join(active, "state-merge-backups"))).toHaveLength(1);
  });
});

describe("shared preferences of the install's other state dir", () => {
  const seedPrefs = (dirsList: string[], muted: string[]) => {
    for (const dir of dirsList) {
      writeJson(join(dir, "preferences.json"), { revision: 1, settings: { language: "en" } });
      writeJson(join(dir, "muted-panes.json"), { muted_panes: muted });
    }
  };
  const blockedMerge = (blocker: string, fn: () => void) => {
    mkdirSync(blocker);
    try { quiet(fn); } finally { rmSync(blocker, { recursive: true }); }
  };

  it("are laid over this dir's at the first merge, mutes joined", () => {
    const { active, sibling } = install();
    writeJson(join(sibling, "preferences.json"), { revision: 1, settings: { language: "en", sidebarRows: "two" }, pins: ["local:w1"] });
    writeJson(join(sibling, "muted-panes.json"), { muted_panes: ["local:p1"] });
    writeJson(join(active, "muted-panes.json"), { muted_panes: ["local:p2"] });
    mergeSiblingState(active, sibling, at(0));
    expect(new PreferenceStore(active).get()).toEqual({ revision: 2, settings: { language: "en", sidebarRows: "two" }, pins: ["local:w1"], muted_panes: ["local:p2", "local:p1"] });
  });

  it("keep each side's changes since the last merge, the later document winning a setting both changed", () => {
    const { active, sibling } = install();
    writeJson(join(sibling, "preferences.json"), { revision: 1, settings: { language: "en", sidebarRows: "two", theme: "dark" } }, at(0));
    writeJson(join(sibling, "muted-panes.json"), { muted_panes: ["local:p1"] });
    mergeSiblingState(active, sibling, at(1));
    for (const dir of [active, sibling]) utimesSync(join(dir, "muted-panes.json"), at(1), at(1));
    writeJson(join(sibling, "preferences.json"), { revision: 2, settings: { language: "ko", sidebarRows: "two", theme: "light" } }, at(2));
    writeJson(join(sibling, "muted-panes.json"), { muted_panes: [] }, at(2));
    writeJson(join(active, "preferences.json"), { revision: 3, settings: { language: "en", sidebarRows: "one", theme: "solar" } }, at(3));
    mergeSiblingState(active, sibling, at(4));
    expect(new PreferenceStore(active).get()).toMatchObject({ settings: { language: "ko", sidebarRows: "one", theme: "solar" }, muted_panes: [] });
  });

  it("end alike in both dirs, so a later start on either keeps every setting", () => {
    const { active, sibling } = install();
    writeJson(join(active, "preferences.json"), { revision: 1, settings: { language: "ko" } });
    writeJson(join(sibling, "preferences.json"), { revision: 1, settings: { sidebarRows: "two" } });
    mergeSiblingState(active, sibling, at(0));
    mergeSiblingState(sibling, active, at(1));
    for (const dir of [active, sibling]) expect(new PreferenceStore(dir).get().settings).toEqual({ language: "ko", sidebarRows: "two" });
  });

  it("reach the other dir when it could not be written, whichever dir a later start uses", () => {
    const { active, sibling } = install();
    seedPrefs([active, sibling], ["local:p"]);
    mergeSiblingState(active, sibling, at(0));
    writeJson(join(active, "preferences.json"), { revision: 2, settings: { language: "ko" } });
    writeJson(join(active, "muted-panes.json"), { muted_panes: [] });
    blockedMerge(join(sibling, `preferences.json.${process.pid}.tmp`), () => mergeSiblingState(active, sibling, at(1)));
    mergeSiblingState(sibling, active, at(2));
    for (const dir of [active, sibling]) expect(new PreferenceStore(dir).get()).toMatchObject({ settings: { language: "ko" }, muted_panes: [] });
  });

  it("give way to a change made after they were taken in, though the other dir could not take it", () => {
    const { active, sibling } = install();
    seedPrefs([active, sibling], []);
    mergeSiblingState(active, sibling, at(0));
    writeJson(join(sibling, "preferences.json"), { revision: 2, settings: { language: "ko" } }, at(1));
    writeJson(join(active, "muted-panes.json"), { muted_panes: ["local:p"] });
    blockedMerge(join(sibling, `muted-panes.json.${process.pid}.tmp`), () => mergeSiblingState(active, sibling, at(2)));
    expect(new PreferenceStore(active).get().settings).toEqual({ language: "ko" });
    writeJson(join(active, "preferences.json"), { revision: 3, settings: { language: "en" } }, at(3));
    mergeSiblingState(active, sibling, at(4));
    for (const dir of [active, sibling]) expect(new PreferenceStore(dir).get()).toMatchObject({ settings: { language: "en" }, muted_panes: ["local:p"] });
  });

  it("conflict by the preferences document's own time, never by the mutes'", () => {
    const { active, sibling } = install();
    seedPrefs([active, sibling], ["local:p"]);
    mergeSiblingState(active, sibling, at(0));
    utimesSync(join(active, "muted-panes.json"), at(30), at(30));
    utimesSync(join(sibling, "muted-panes.json"), at(31), at(31));
    writeJson(join(sibling, "preferences.json"), { revision: 2, settings: { language: "de" } }, at(10));
    writeJson(join(active, "preferences.json"), { revision: 2, settings: { language: "ko" } }, at(20));
    mergeSiblingState(active, sibling, at(40));
    expect(new PreferenceStore(active).get().settings).toEqual({ language: "ko" });
  });

  it("keep this dir's mutes when both lists together are over the limit", () => {
    const { active, sibling } = install();
    const mine = Array.from({ length: 300 }, (_, i) => `local:a${i}`);
    writeJson(join(active, "muted-panes.json"), { muted_panes: mine });
    writeJson(join(sibling, "muted-panes.json"), { muted_panes: Array.from({ length: 300 }, (_, i) => `local:s${i}`) });
    quiet(() => mergeSiblingState(active, sibling, at(0)));
    expect(new PreferenceStore(active).get().muted_panes).toEqual(mine);
  });

  it("are not merged from a damaged document, which stays as it is", () => {
    const { active, sibling } = install();
    writeFileSync(join(sibling, "preferences.json"), "{ not json");
    quiet(() => mergeSiblingState(active, sibling, at(0)));
    expect(existsSync(join(active, "preferences.json"))).toBe(false);
    expect(readFileSync(join(sibling, "preferences.json"), "utf8")).toBe("{ not json");
  });

  it("end with one state folder id, this dir's or, while it has none, the other's", () => {
    const id = (dir: string) => (JSON.parse(readFileSync(join(dir, "preferences-id.json"), "utf8")) as { state_id: string }).state_id;
    const name = (dir: string, value: string) => writeFileSync(join(dir, "preferences-id.json"), JSON.stringify({ state_id: value }));
    const a = "a".repeat(32), b = "b".repeat(32);
    for (const [act, sib, want, checkStore] of [[a, null, a, false], [null, b, b, true], [a, b, a, false]] as const) {
      const { active, sibling } = install();
      if (act) name(active, act);
      if (sib) name(sibling, sib);
      mergeSiblingState(active, sibling, at(0));
      expect([id(active), id(sibling)]).toEqual([want, want]);
      if (checkStore) expect(new PreferenceStore(active).get().state_id).toBe(want);
    }
  });
});

describe("push subscriptions of the install's other state dir", () => {
  const subscribe = async (dir: string, key: { publicKey: string; privateKey: string } | null) => {
    const fake = await startFakePushService();
    fakes.push(fake);
    if (key) writeJson(join(dir, "vapid.json"), key);
    writeJson(join(dir, "push-subscriptions.json"), [{ ...fake.subscription, device_id: null }]);
    return fake;
  };
  const endpoints = (dir: string) => (JSON.parse(readFileSync(join(dir, "push-subscriptions.json"), "utf8")) as { endpoint: string }[]).map((s) => s.endpoint);

  it("leave out another spelling of an endpoint retired here", async () => {
    const { active, sibling } = install();
    const fake = await subscribe(sibling, webpush.generateVAPIDKeys());
    writeJson(join(sibling, "push-subscriptions.json"), [{ ...fake.subscription, endpoint: `${fake.subscription.endpoint}#other`, device_id: null }]);
    const retiredHash = createHash("sha256").update(fake.subscription.endpoint).digest("base64url");
    writeJson(join(active, "push-retired.json"), [{ hash: retiredHash, at: 1, owner: "device-a" }]);
    mergeSiblingState(active, sibling, at(0));
    expect(existsSync(join(active, "push-subscriptions.json")) ? endpoints(active) : []).toEqual([]);
  });

  it("do not come back after a goodbye here when the other dir writes its list again", async () => {
    const { active, sibling } = install();
    const fake = await subscribe(sibling, webpush.generateVAPIDKeys());
    const legacy = `${fake.subscription.endpoint}#legacy`;
    writeJson(join(sibling, "push-subscriptions.json"), [{ ...fake.subscription, endpoint: legacy, device_id: null }]);
    mergeSiblingState(active, sibling, at(0));
    createPushService({ stateDir: active, loopbackHttp: true }).unsubscribe(legacy);
    createPushService({ stateDir: sibling, loopbackHttp: true }).subscribe({ ...fake.subscription, endpoint: `${fake.subscription.endpoint}-other` }, undefined, null);
    mergeSiblingState(active, sibling, at(1));
    expect(endpoints(active)).toEqual([`${fake.subscription.endpoint}-other`]);
  });

  it("bring their key along where this dir has none", async () => {
    const { active, sibling } = install();
    const key = webpush.generateVAPIDKeys();
    const fake = await subscribe(sibling, key);
    mergeSiblingState(active, sibling, at(0));
    expect(JSON.parse(readFileSync(join(active, "vapid.json"), "utf8"))).toEqual(key);
    expect(await createPushService({ stateDir: active, loopbackHttp: true }).sendTest(fake.subscription.endpoint)).toEqual({ ok: true });
    expect(fake.received[0]).toMatchObject({ vapidKey: key.publicKey, vapidValid: true });
  });

  it("are signed with the key they were made for beside this dir's own, and taken over once", async () => {
    const { active, sibling } = install();
    const theirs = webpush.generateVAPIDKeys(), mine = webpush.generateVAPIDKeys();
    const there = await subscribe(sibling, theirs), here = await subscribe(active, mine);
    mergeSiblingState(active, sibling, at(0));
    expect(JSON.parse(readFileSync(join(active, "vapid.json"), "utf8"))).toEqual(mine);
    expect(JSON.parse(readFileSync(join(active, PUSH_EXTRA_KEYS), "utf8")).keys).toEqual([{ ...theirs, endpoints: [there.subscription.endpoint] }]);
    const push = createPushService({ stateDir: active, loopbackHttp: true });
    await push.sendTest(there.subscription.endpoint);
    await push.sendTest(here.subscription.endpoint);
    expect(there.received[0]).toMatchObject({ vapidKey: theirs.publicKey, vapidValid: true });
    expect(here.received[0]).toMatchObject({ vapidKey: mine.publicKey, vapidValid: true });
    push.unsubscribe(there.subscription.endpoint);
    mergeSiblingState(active, sibling, at(1));
    expect(endpoints(active)).toEqual([here.subscription.endpoint]);
  });
});

describe("push keys of the install's other state dir", () => {
  it("never replace a damaged key file of this dir", async () => {
    const { active, sibling } = install();
    const fake = await startFakePushService();
    fakes.push(fake);
    writeFileSync(join(active, "vapid.json"), "{}\n");
    writeJson(join(sibling, "vapid.json"), webpush.generateVAPIDKeys());
    writeJson(join(sibling, "push-subscriptions.json"), [{ ...fake.subscription, device_id: null }]);
    quiet(() => mergeSiblingState(active, sibling, at(0)));
    expect(readFileSync(join(active, "vapid.json"), "utf8")).toBe("{}\n");
  });

  it("leave a subscription whose key is missing to a later merge, once the key is back", () => {
    const { active, sibling } = install();
    const subscription = { endpoint: "https://push.example/e", keys: { p256dh: "p", auth: "a" }, device_id: null };
    writeJson(join(sibling, "push-subscriptions.json"), [subscription]);
    writeFileSync(join(sibling, "vapid.json"), "{}\n");
    mergeSiblingState(active, sibling, at(0));
    expect(existsSync(join(active, "push-subscriptions.json"))).toBe(false);
    writeJson(join(sibling, "vapid.json"), webpush.generateVAPIDKeys());
    mergeSiblingState(active, sibling, at(1));
    expect((JSON.parse(readFileSync(join(active, "push-subscriptions.json"), "utf8")) as { endpoint: string }[]).map((e) => e.endpoint)).toEqual([subscription.endpoint]);
  });

  it("stay with each subscription when it moves on again, from a dir that took it over", async () => {
    const { active, sibling } = install();
    const first = webpush.generateVAPIDKeys(), own = webpush.generateVAPIDKeys();
    const fake = await startFakePushService();
    fakes.push(fake);
    writeJson(join(sibling, "vapid.json"), webpush.generateVAPIDKeys());
    writeJson(join(sibling, PUSH_EXTRA_KEYS), { keys: [{ ...first, endpoints: [fake.subscription.endpoint] }] });
    writeJson(join(sibling, "push-subscriptions.json"), [{ ...fake.subscription, device_id: null }]);
    writeJson(join(active, "vapid.json"), own);
    mergeSiblingState(active, sibling, at(0));
    await createPushService({ stateDir: active, loopbackHttp: true }).sendTest(fake.subscription.endpoint);
    expect(fake.received[0]).toMatchObject({ vapidKey: first.publicKey, vapidValid: true });
  });
});

describe("the install's other state dir", () => {
  it("is the other default dir, unless it is a link to this one or this one is a custom dir", () => {
    const { root, active: legacy, sibling: next } = install();
    const env = { XDG_CONFIG_HOME: root };
    expect(siblingStateDir(legacy, env)).toBe(next);
    expect(siblingStateDir(next, env)).toBe(legacy);
    expect(siblingStateDir(join(root, "custom"), env)).toBeNull();
    const linked = join(root, "linked-config");
    symlinkSync(root, linked);
    expect(realpathSync(siblingStateDir(realpathSync(legacy), { XDG_CONFIG_HOME: linked })!)).toBe(realpathSync(next));
    rmSync(legacy, { recursive: true });
    expect(siblingStateDir(next, env)).toBeNull();
    symlinkSync(next, legacy);
    expect(siblingStateDir(next, env)).toBeNull();
  });
});
