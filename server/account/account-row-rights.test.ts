import { describe, expect, test } from "bun:test";
import { dispatchMutationRegistered } from "../dispatch-routes.ts";
import { MACHINE_PROXY_PATH } from "../machine-api.ts";
import { accountRouteAction, accountRowMay, type AccountCaller, type RowAction, type RowVerdict } from "./account-row-rights.ts";

const self: AccountCaller = { rowId: "row-self", key: "k-self", state: "live", mayRevoke: (id) => id === "row-self" || id === "row-newer" };
const held: AccountCaller = { ...self, state: "hold" };

describe("S2-26 what an account-joined row may do (T36, T37, T40, R3 to R10)", () => {
  test.each([
    ["T36: an account-joined row can sign only its own remove, without a hold blocking leave", [
      [self, { action: "remove", key: "k-self" }, { ok: true }],
      [held, { action: "remove", key: "k-self" }, { ok: true }],
      [self, { action: "remove", key: "k-newer" }, { refused: "not_yours" }],
      [self, { action: "add" }, { refused: "not_yours" }],
    ]],
    ["T37: ordered row Revoke works and Revoke all remains local for both row types", [
      [self, { action: "revoke", rowId: "row-self" }, { ok: true }],
      [held, { action: "revoke", rowId: "row-self" }, { ok: true }],
      [self, { action: "revoke", rowId: "row-newer" }, { ok: true }],
      [self, { action: "revoke", rowId: "row-other" }, { refused: "older_device" }],
      [self, { action: "revoke_all" }, { refused: "local_required" }],
    ]],
    ["T40: the route policy refuses an account-joined link", [[self, { action: "link" }, { refused: "link_not_owner" }]]],
    ["R3: account-joined label is writable only on self", [
      [self, { action: "label", rowId: "row-self" }, { ok: true }],
      [self, { action: "label", rowId: "row-other" }, { refused: "not_yours" }],
    ]],
    ["R4: account-joined cannot start or cancel pairing", [
      [self, { action: "pair_start" }, { refused: "member_required" }],
      [self, { action: "pair_cancel" }, { refused: "member_required" }],
    ]],
    ["R5: account-joined cannot enroll, approve or change relay account", [
      [self, { action: "enroll" }, { refused: "member_required" }],
      [self, { action: "approve" }, { refused: "member_required" }],
      [self, { action: "relay_account" }, { refused: "member_required" }],
    ]],
    ["R6: records: its own leave, and a block or lift only of a key newer than its own", [
      [self, { action: "block", targetNewer: true }, { ok: true }],
      [self, { action: "block", targetNewer: false }, { refused: "older_device" }],
      [self, { action: "lift", targetNewer: true }, { ok: true }],
      [self, { action: "lift", targetNewer: false }, { refused: "older_device" }],
      [held, { action: "block", targetNewer: true }, { refused: "join_hold" }],
    ]],
    ["R7: account-joined local machine stays usable without cross-PC routing", [
      [self, { action: "route", machine: "local" }, { ok: true }],
      [self, { action: "route", machine: "other-pc" }, { refused: "local_only" }],
    ]],
    ["R8 and R10: lock, unlock and the other screen acts are local only",
      (["lock", "unlock", "leave_account", "forget", "confirm"] as const).map((action) => [self, { action }, { refused: "local_required" }] as const)],
    ["R9: push ends with the row and webhook is refused", [
      [self, { action: "push_subscribe" }, { ok: true }],
      [self, { action: "webhook" }, { refused: "member_required" }],
    ]],
  ] as readonly (readonly [string, readonly (readonly [AccountCaller, RowAction, RowVerdict])[]])[])("%s", (_name, checks) => {
    for (const [caller, action, expected] of checks) expect(accountRowMay(caller, action)).toEqual(expected);
  });
});

describe("S2-26 representative account route mappings (R1 to R10)", () => {
  test.each(["cancel", "release"])("turn/%s is an exact, registered drive action on the account and PC transports", (verb) => {
    const path = `pane/turn/${verb}`;
    expect([dispatchMutationRegistered("POST", `/api/${path}`), accountRouteAction("POST", `/api/${path}`), MACHINE_PROXY_PATH.test(path), MACHINE_PROXY_PATH.test(`${path}/extra`)])
      .toEqual([true, { action: "drive" }, true, false]);
  });

  test("R1 to R10: the routes map to their actions; unregistered routes have no action", () => {
    const cases: [string, string, RowAction | null][] = [
      ["PATCH", "/api/devices/aaaaaaaaaaaaaaaa", { action: "label", rowId: "aaaaaaaaaaaaaaaa" }],
      ["DELETE", "/api/devices/aaaaaaaaaaaaaaaa", { action: "revoke", rowId: "aaaaaaaaaaaaaaaa" }],
      ["POST", "/api/devices/revoke-all", { action: "revoke_all" }],
      ["POST", "/api/devices/pair/start", { action: "pair_start" }],
      ["POST", "/api/devices/pair/cancel", { action: "pair_cancel" }],
      ["POST", "/api/account/link", { action: "link" }],
      ["POST", "/api/account/enroll", { action: "enroll" }],
      ["POST", "/api/account/relay-account", { action: "relay_account" }],
      ["POST", "/api/alerts/webhook", { action: "webhook" }],
      ["GET", "/api/machines/other-pc/api/sessions", { action: "route", machine: "other-pc" }],
      ["GET", "/api/machines/local/api/sessions", { action: "route", machine: "local" }],
      ["POST", "/api/push/subscribe", { action: "push_subscribe" }],
      ["GET", "/api/sessions", null],
    ];
    for (const [method, path, action] of cases) expect({ method, path, action: accountRouteAction(method, path) }).toEqual({ method, path, action });
  });
});
