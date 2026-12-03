import { describe, expect, test } from "bun:test";
import type { AdmissionOrigin } from "../../shared/account-snapshot.ts";
import { CatchUpGate, type GatedRow } from "./catch-up-gate.ts";

const at = "2026-11-20T05:00:00.000Z";
const row = (ch: string, from?: AdmissionOrigin["from"], how?: AdmissionOrigin["how"]): GatedRow => ({
  id: ch.repeat(16), origin: from && how ? { from, how, by: null, admit_no: from === "legacy" ? 0 : 1, at } : undefined,
});
const rows: Record<string, GatedRow> = {
  code: row("a", "pc", "code"), digits: row("b", "pc", "digits"), qr: row("c", "pc", "qr"),
  confirmed: row("d", "pc", "confirmed"), linked: row("e", "remote", "link"), member: row("f", "remote", "member"),
  recover: row("1", "recover", "qr"), legacy: row("2", "legacy", "legacy"), bare: row("3"),
};
const waiting = (gate: CatchUpGate) => Object.entries(rows).filter(([, r]) => gate.waits(r)).map(([name]) => name);

describe("S2-27 devices.json rows wait for the first whole read (T41, T42, T65, T70)", () => {
  test("T41: every non-screen-paired row waits after restart or first binding, including legacy with no metadata", () => {
    let binding: string | null = "bind-1";
    const gate = new CatchUpGate(() => binding);
    expect(waiting(gate)).toEqual(["confirmed", "linked", "member", "recover", "legacy", "bare"]);
    gate.wholeRead();
    expect(waiting(gate)).toEqual([]);
    binding = "bind-2";
    expect(waiting(gate)).toEqual(["confirmed", "linked", "member", "recover", "legacy", "bare"]);
    binding = null;
    expect(waiting(gate)).toEqual([]);
  });

  test("a read that reached its last page but could widen nothing ends the wait of a credential that is this PC's own, and of no other row", () => {
    let binding: string | null = "bind-1";
    const gate = new CatchUpGate(() => binding);
    const own = (name: string, held = false) => gate.waits(rows[name]!, undefined, () => name === "linked" && !held);
    expect([own("linked"), own("member")]).toEqual([true, true]);
    gate.narrowedRead();
    expect([own("linked"), own("member"), own("linked", true), gate.waits(rows.linked!)]).toEqual([false, true, true, true]);
    gate.waitAfterLift("key", [rows.linked!.id]);
    expect(own("linked")).toBe(true);
    binding = "bind-2";
    expect(gate.waits(rows.recover!, undefined, () => true)).toBe(true);
  });

  test("T65/T70: only screen-paired rows and rows released by ovis recover get in while waiting", () => {
    const released = new Set([rows.legacy!.id]);
    const gate = new CatchUpGate(() => "bind-1", (id) => released.has(id));
    expect(waiting(gate)).toEqual(["confirmed", "linked", "member", "recover", "bare"]);
    expect(gate.waits(rows.member!)).toBe(true);
    released.add(rows.member!.id);
    expect(gate.waits(rows.member!)).toBe(false);
    released.clear();
    expect(gate.waits(rows.member!)).toBe(true);
  });

  test("T42: whole read honors guard refusals and preserves post-lift wait for screen-paired rows", () => {
    const gate = new CatchUpGate(() => "bind-1");
    gate.wholeRead([rows.linked!.id]);
    expect(waiting(gate)).toEqual(["linked"]);
    const affected = rows.digits!;
    gate.noteFreeze("block", [affected.id]);
    gate.wholeRead([affected.id]);
    gate.waitAfterLift("block", []);
    expect(gate.waits(affected)).toBe(true);
    gate.wholeRead();
    expect(gate.waits(affected)).toBe(false);
  });
});
