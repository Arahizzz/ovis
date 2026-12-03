import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signAccountRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { mergeAccountState } from "./account-merge.ts";
import { phone } from "./pairing.test-helpers.ts";
import { REMOVAL_FILE } from "./removal-evidence.ts";

const temps = tempTracker("ovis-account-merge-");
afterEach(() => temps.cleanup());
const pair = () => [temps.make(), temps.make()] as const;
const put = (at: string, file: string, value: unknown) => writeFileSync(join(at, file), JSON.stringify(value), { mode: 0o600 });
const EMPTY_REMOVAL = { v: 1, markers: [], revokes: [], unrevokes: [] };

describe("merging two folders' account state fails closed on what it cannot trust (T28, T48, S19)", () => {
  test.each([
    ["unsupported removal evidence form", (a: string, s: string) => { put(s, REMOVAL_FILE, { ...EMPTY_REMOVAL, v: 2 }); return () => expect(existsSync(join(a, REMOVAL_FILE))).toBe(false); }],
    ["malformed held list", (a: string, s: string) => { put(a, "account-held.json", { keys: [], full: false }); put(s, "account-held.json", { keys: "everyone", full: "no" }); return () => expect(JSON.parse(readFileSync(join(a, "account-held.json"), "utf8"))).toEqual({ keys: [], full: false }); }],
    ["malformed waiting list", (_a: string, s: string) => { put(s, "account-pending.json", { not: "a list" }); return () => {}; }],
    ["missing sibling removal evidence beside device journal", (a: string, s: string) => { put(a, REMOVAL_FILE, EMPTY_REMOVAL); put(s, "device-journal.json", { v: 1, next_seq: 1, entries: [], seen: {}, open: [], trimmed: 0 }); return () => expect(existsSync(join(s, REMOVAL_FILE))).toBe(false); }],
  ] as const)("T28, S19: %s is refused without rewriting state", (_name, setup) => {
    const [active, sibling] = pair();
    const check = setup(active, sibling);
    expect(mergeAccountState(active, sibling)).not.toBeNull();
    check();
  });

  test("T41, T48: a waiting signed removal one folder counted is waiting in both after the merge", () => {
    const [active, sibling] = pair();
    const waiting = { v: 1, kind: "remove", id: "a".repeat(32), account: "acct_1", key: "k", signer: "s", issued_at: "2026-10-01T00:00:00.000Z", signature: "" };
    put(active, "account-pending.json", []);
    put(sibling, "account-pending.json", [waiting]);
    expect(mergeAccountState(active, sibling)).toBeNull();
    for (const at of [active, sibling]) expect(JSON.parse(readFileSync(join(at, "account-pending.json"), "utf8"))).toEqual([waiting]);
  });

  test("S17-4, S19: two different waiting records under one id fail the merge closed", async () => {
    const [active, sibling] = pair();
    const { keys, spki: key } = await phone();
    const pending = { v: 1, kind: "remove", id: "a".repeat(32), account: "acct_1", key, signer: key } as const;
    put(active, "account-pending.json", [await signAccountRecord({ ...pending, issued_at: "2026-10-01T00:00:00.000Z" }, keys.privateKey)]);
    put(sibling, "account-pending.json", [await signAccountRecord({ ...pending, issued_at: "2026-10-02T00:00:00.000Z" }, keys.privateKey)]);
    put(active, "account-held.json", { keys: [key], full: false });
    put(sibling, REMOVAL_FILE, EMPTY_REMOVAL);
    const snapshot = () => [active, sibling].map((at) => readdirSync(at).sort().map((f) => [f, readFileSync(join(at, f), "utf8")]));
    const before = snapshot();
    expect(mergeAccountState(active, sibling)).toEqual(expect.stringContaining("conflicting records with the same id"));
    expect(snapshot()).toEqual(before);
  });

  test.skipIf(process.platform === "win32")("T28, S19: sibling removal evidence the evidence reader would refuse is refused by the merge too", () => {
    const [active, sibling] = pair();
    put(active, REMOVAL_FILE, EMPTY_REMOVAL);
    put(sibling, REMOVAL_FILE, EMPTY_REMOVAL);
    chmodSync(join(sibling, REMOVAL_FILE), 0o666);
    expect(mergeAccountState(active, sibling)).not.toBeNull();
  });
});
