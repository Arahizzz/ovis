import { describe, expect, test } from "bun:test";
import { accountSignInRefusal } from "./account-signin.ts";

describe("S2-25 how a PC refuses an account-joined sign-in (S25)", () => {
  test("S25: an app that knows the account codes reads held with its hold state, or not_listed", () => {
    const cases = [
      [{ refused: "join_hold", seconds: null }, null, { code: "held", message: "This device waits for its join hold on this PC", hold: { reason: "join_hold", until: null } }],
      [{ refused: "join_hold", seconds: 4 }, "2026-11-20T05:00:10.000Z", { code: "held", message: "This device waits for its join hold on this PC", hold: { reason: "join_hold", until: "2026-11-20T05:00:10.000Z" } }],
      [{ refused: "not_listed" }, null, { code: "not_listed", message: "This device is not on this PC's account list" }],
      [{ refused: "catching_up" }, null, { code: "held", message: "This PC waits for the account's list before letting this device in", hold: { reason: "catching_up" } }],
      [{ refused: "expired" }, null, { code: "not_listed", message: "This device is not on this PC's account list" }],
      [{ refused: "admission" }, null, { code: "admission", message: "This PC no longer admits this device" }],
    ] as const;
    for (const [answer, until, expected] of cases) expect(accountSignInRefusal(answer, until, true)).toEqual(expected);
  });

  test("S25: an old-app hello gets today's code for the same refusal", () => {
    const waiting = { refused: "approval", request: "1".repeat(32) } as const;
    expect(accountSignInRefusal(waiting, null, false).code).toBe("internal_error");
    expect(accountSignInRefusal(waiting, null, true).hold).toEqual({ reason: "catching_up" });
    for (const answer of [{ refused: "join_hold", seconds: null }, { refused: "not_listed" }] as const) {
      expect(accountSignInRefusal(answer, null, false)).toEqual({ code: "auth_failed", message: "auth_failed" });
    }
  });
});
