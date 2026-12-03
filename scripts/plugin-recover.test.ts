/**
 * The `ovis recover` command (device-row-states rows T70, R11, N6, E41, E46): lists rows waiting for a whole read,
 * releases named ones at a terminal, undoes releases, and runs `ovis logout`.
 */
import { describe, expect, test } from "bun:test";
import type { RecoveryAction } from "../shared/account-devices-api.ts";
import { runLogout, runRecover, type RecoverIo } from "./plugin-recover.ts";

const PENDING_ID = "0123456789abcdef0123456789abcdef";
const rows = [
  { id: "a1", label: "Phone", origin: { from: "remote", how: "list" }, waiting: "catching_up", last_seen_at: "2026-11-19T10:00:00Z", refusal: null },
  { id: "b2", label: "Old laptop", origin: { from: "legacy", how: "legacy" }, waiting: "catching_up", last_seen_at: null, refusal: "frozen" },
];

type IoOpts = {
  terminal?: boolean; answers?: readonly string[]; platform?: NodeJS.Platform; unreachable?: boolean; undoWarning?: string;
  writeError?: string; liftedBeforeError?: readonly string[]; releaseRows?: typeof rows; admitError?: string;
  pendingLabel?: string; pendingFingerprint?: string;
  standing?: readonly { kind: "block" | "freeze"; id: string; target: string; account: string; signer: string }[];
};

function io(opts: IoOpts = {}) {
  const sent: RecoveryAction[] = [];
  const prompts: string[] = [];
  const out: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const value: RecoverIo = {
    out: (text) => { out.push(text); },
    terminal: opts.terminal ?? true,
    platform: opts.platform ?? "linux",
    ask: async (q) => { prompts.push(q); out.push(q); return answers.shift() ?? ""; },
    send: async (req) => {
      if (opts.unreachable) throw new Error("ENOENT");
      sent.push(req);
      switch (req.act) {
        case "list": return { rows: opts.releaseRows ?? rows, standing: opts.standing, pending: [{ id: PENDING_ID, label: opts.pendingLabel ?? "New phone", fingerprint: opts.pendingFingerprint ?? "AB12-CD34" }] };
        case "release": return { released: req.rows };
        case "undo": return { releases: ["r1"], ...(opts.undoWarning ? { warning: opts.undoWarning } : {}) };
        case "admit": return opts.admitError ? { error: opts.admitError } : { admitted: "fedcba9876543210" };
        case "remove": return opts.writeError ? { error: opts.writeError } : { removed: ["a1"] };
        case "lift": return opts.writeError ? { error: opts.writeError, lifted: opts.liftedBeforeError } : { lifted: req.blocks };
        case "revoke_all": return opts.writeError ? { error: opts.writeError } : { revoked: 2 };
      }
    },
  };
  return { value, sent, prompts, text: () => out.join("") };
}

test.each([
  ["linux", false, "yes", "other", 1, 0, /terminal/i],
  ["win32", true, "yes", "desktop", 1, 0, /Windows/],
  ["linux", true, "no", "other", 0, 1, /Not queued/],
  ["linux", true, "yes", "plugin", 0, 2, /Stop Ovis.*Start Ovis/],
  ["darwin", true, "yes", "desktop", 0, 2, /Quit and reopen Ovis/],
  ["linux", true, "yes", "other", 0, 2, /Restart Ovis/],
] as const)("restamp 9: %s terminal=%p answer=%s install=%s", async (platform, terminal, answer, install, exit, requests, wording) => {
  const transcript: string[] = [];
  const sent: RecoveryAction[] = [];
  const old = "2026-10-17T12:00:00.000Z", next = "2026-10-15T12:00:00.001Z";
  const status = await runRecover(["--restamp"], {
    platform, terminal,
    out: (text) => { transcript.push(text); },
    ask: async (prompt) => { expect(transcript.join("")).toContain(`${old} -> ${next}`); expect(prompt).toContain("[y/N]"); return answer; },
    send: async (req) => {
      sent.push(req);
      if (sent.length === 1) return { confirm: "test-plan", moves: [{ old, new: next }] };
      expect(req).toEqual({ act: "restamp", confirm: "test-plan" });
      return { queued: true, install };
    },
  });
  expect([status, sent.length]).toEqual([exit, requests]);
  expect(transcript.join("")).toMatch(wording);
});

test("restamp explicitly confirms retaining independently changed times with no timestamp moves", async () => {
  const sent: RecoveryAction[] = [];
  const status = await runRecover(["--restamp"], {
    terminal: true, platform: "linux", out: () => {},
    ask: async (prompt) => { expect(prompt).toMatch(/keep.*current.*times/i); return "yes"; },
    send: async (req) => { sent.push(req); return sent.length === 1 ? { confirm: "reconcile", moves: [], reconcile: true } : { queued: true }; },
  });
  expect(status).toBe(0);
  expect(sent).toEqual([{ act: "restamp" }, { act: "restamp", confirm: "reconcile" }]);
});

test.each([
  ["T70: lists waiting rows, origins, and refusal", [], {}, 0, [{ act: "list" }], ["Phone", "a1", "remote/list", "Old laptop", "frozen"]],
  ["T70: release confirms per row and reports missing/frozen", ["--release", "a1", "b2", "zz"], { answers: ["y"] }, 1, [{ act: "list" }, { act: "release", rows: ["a1"] }], ["b2", "zz"]],
  ["T70: release declined sends nothing", ["--release", "a1"], { answers: ["n"] }, 0, [{ act: "list" }], []],
  ["T70: release without terminal answers nothing", ["--release", "a1"], { terminal: false, answers: ["y"] }, 1, [], ["terminal"]],
  ["T70: undo named row", ["--undo", "a1"], {}, 0, [{ act: "undo", rows: ["a1"] }], []],
  ["T70: undo all rows", ["--undo"], {}, 0, [{ act: "undo", rows: null }], []],
  ["R11: Windows names the desktop app", [], { platform: "win32" }, 1, [], ["desktop app"]],
  ["R11: unreachable recovery socket", [], { unreachable: true }, 1, [], ["recovery socket"]],
  ["T70: undo journal warning fails", ["--undo"], { undoWarning: "The undo was not journalled: disk full" }, 1, [{ act: "undo", rows: null }], ["The undo was not journalled: disk full"]],
  ["P22/T70: admit confirms fingerprint", ["--admit", PENDING_ID], { answers: ["y"] }, 0, [{ act: "list" }, { act: "admit", pending: PENDING_ID, fingerprint: "AB12-CD34" }], ["AB12-CD34", "New phone"]],
  ["P22: admit declined sends no admit", ["--admit", PENDING_ID], { answers: ["n"] }, 0, [{ act: "list" }], []],
  ["P22: admit without terminal sends nothing", ["--admit", PENDING_ID], { terminal: false, answers: ["y"] }, 1, [], []],
  ["T69: lift reports blocks lifted before refusal", ["--lift", "block-a", "block-b"], { answers: ["y", "y"], liftedBeforeError: ["block-a"], writeError: "block-b was not lifted" }, 1, [{ act: "lift", blocks: ["block-a", "block-b"] }], ["Lifted: block-a\n", "block-b was not lifted\n"]],
] as const)("%s", async (_name, args, opts, exit, expectedSent, contains) => {
  const run = io(opts);
  expect(await runRecover([...args], run.value)).toBe(exit);
  expect(run.sent).toEqual([...expectedSent]);
  for (const part of contains) expect(run.text()).toContain(part);
});

test("T70/E48: bare recover prints standing blocks and freezes with copyable lift commands", async () => {
  const block = "a".repeat(64), freeze = `f:${"b".repeat(64)}`;
  const run = io({ terminal: false, releaseRows: [], standing: [
    { kind: "block", id: block, target: "MFkwEwYHKoZIsame--blocked-key1", account: "acct_1", signer: "older-key" },
    { kind: "freeze", id: freeze, target: "MFkwEwYHKoZIsame---frozen-key2", account: "acct_1", signer: "service" },
  ] });
  expect(await runRecover([], run.value)).toBe(0);
  expect(run.text()).toContain(`block ${block}  key blocked-key1  signed by older-key  (ovis recover --lift ${block})\n`);
  expect(run.text()).toContain(`freeze ${freeze}  key -frozen-key2  signed by service  (ovis recover --lift ${freeze})\n`);
  expect(run.sent).toEqual([{ act: "list" }]);
});

test.each([
  ["terminal controls", "\x1b[2K\rFAKE-FAKE", "\\x1b[2K\\x0dFAKE-FAKE"],
  ["a bidi override", "Phone\u202eFAKE-FAKE", "Phone\\u202eFAKE-FAKE"],
] as const)("P22/T70: admit renders %s visibly before the real fingerprint line", async (_name, label, escaped) => {
  const run = io({ pendingLabel: label, answers: ["y"] });
  expect(await runRecover(["--admit", PENDING_ID], run.value)).toBe(0);
  expect(run.text()).not.toMatch(/[\x1b\r\u202e]/);
  expect(run.prompts[0]).toMatch(/(?:^|\n)AB12-CD34\n[^\n]*\[y\/N\] $/);
  expect(run.prompts[0]?.split("\n").slice(0, -2).join("\n")).toContain(escaped);
  expect(run.text()).toContain(`Admitted ${escaped}.`);
});

test("T70/E48: release and listing escape control, bidi, and line-separator characters", async () => {
  const rel = io({ releaseRows: rows.map((row) => row.id === "a1" ? { ...row, label: "Phone\nfake row" } : row) });
  expect(await runRecover(["--release", "a1"], rel.value)).toBe(0);
  expect(rel.prompts[0]).toMatch(/Phone\\x0afake row[^\n]*\n[^\n]*a1\n[^\n]*\[y\/N\] $/);

  const list = io({
    pendingLabel: "Phone\u061c\u200e\u200f\u2066\u2069",
    standing: [{ kind: "block", id: "block\x7f", target: "key\x9b", account: "acct_1", signer: "signer\x00" }],
    releaseRows: rows.map((row) => ({ ...row, label: `${row.label}\x1b` })),
  });
  expect(await runRecover([], list.value)).toBe(0);
  expect(list.text()).toContain("Phone\\u061c\\u200e\\u200f\\u2066\\u2069");
  expect(list.text()).toContain("block\\x7f  key key\\x9b  signed by signer\\x00");
  expect(list.text()).toContain("Old laptop\\x1b");
  expect(list.text()).not.toMatch(/[\x00\x1b\x7f\x9b\u061c\u200e\u200f\u2066\u2069]/);

  const sep = io({ releaseRows: [], pendingLabel: "Phone\u2028AB12-CD34\u2029\u200b\ufeff", pendingFingerprint: "ZZ99-YY88", answers: ["n"] });
  await runRecover(["--admit", PENDING_ID], sep.value);
  for (const ch of ["\u2028", "\u2029", "\u200b", "\ufeff"]) expect(sep.text().includes(ch)).toBe(false);

  const plain = io({ releaseRows: [], pendingLabel: "Phone AB12-CD34", pendingFingerprint: "ZZ99-YY88" });
  await runRecover([], plain.value);
  const lines = plain.text().split("\n");
  const at = lines.findIndex((line) => line.includes("Phone AB12-CD34"));
  expect(lines[at]!.includes("ZZ99-YY88")).toBe(false);
  expect(lines.slice(at + 1).some((line) => line.trim().startsWith("key ZZ99-YY88"))).toBe(true);
});

test.each([
  ["P22: admission refusal tells revoked device to pair again", "This PC refused to admit the key (locked, frozen, or its log cannot be read)", /revoked here.*pair it again at this PC's screen/i, null],
  ["P23/T70: standing safety refusal prints lift command without claiming admission", `New phone cannot be admitted while block ${"a".repeat(64)} stands: lift it first with ovis recover --lift ${"a".repeat(64)}`, null, "Admitted New phone."],
] as const)("%s", async (_name, refusal, match, absent) => {
  const run = io({ answers: ["y"], admitError: refusal });
  expect(await runRecover(["--admit", PENDING_ID], run.value)).toBe(1);
  expect(run.text()).toContain(refusal);
  if (match) expect(run.text()).toMatch(match);
  if (absent) expect(run.text()).not.toContain(absent);
});

test.each([[[] as const, 0], [["--admit"] as const, 2]] as const)("P22: recover %j lists pending devices even with no release rows", async (args, exit) => {
  const run = io({ terminal: false, releaseRows: [] });
  expect(await runRecover([...args], run.value)).toBe(exit);
  expect(run.sent).toEqual([{ act: "list" }]);
  expect(run.text()).toMatch(new RegExp(`${PENDING_ID}.*New phone.*AB12-CD34.*ovis recover --admit ${PENDING_ID}`, "s"));
  if (exit === 2) expect(run.text()).toContain("usage: ovis recover");
});

describe.each([
  { row: "T37", args: ["--remove", "key-a", "a1"], answers: ["", "y"], confirmed: { act: "remove", targets: ["a1"] }, result: /removed.*a1/i },
  { row: "T69", args: ["--lift", "block-a", "block-b"], answers: ["n", "yes"], confirmed: { act: "lift", blocks: ["block-b"] }, result: /lifted.*block-b/i },
  { row: "T70", args: ["--revoke-all"], answers: ["y"], confirmed: { act: "revoke_all" }, result: /revoked.*2/i },
] as const)("$row: $args", ({ args, answers, confirmed, result }) => {
  test("asks before sending only confirmed targets and shows the reply", async () => {
    const run = io({ answers: [...answers] });
    expect(await runRecover([...args], run.value)).toBe(0);
    expect(run.sent).toEqual([confirmed]);
    const prompts = run.prompts.filter((p) => p.includes("[y/N]"));
    expect(prompts).toHaveLength(answers.length);
    if (args[0] === "--revoke-all") expect(prompts[0]).toMatch(/every device.*this PC.*signed out/i);
    else for (const [index, target] of args.slice(1).entries()) expect(prompts[index]).toContain(target);
    expect(run.text()).toMatch(result);
  });

  test("does not write without a terminal or confirmation, and fails on server error", async () => {
    const piped = io({ terminal: false, answers: ["y", "y"] });
    expect(await runRecover([...args], piped.value)).toBe(1);
    expect(piped.sent).toEqual([]);
    expect(piped.text()).toContain("not run in a terminal");
    expect(piped.text()).not.toContain("[y/N]");

    const declined = io();
    expect(await runRecover([...args], declined.value)).toBe(0);
    expect(declined.sent).toEqual([]);

    const errored = io({ answers: [...answers], writeError: "log_unreadable" });
    expect(await runRecover([...args], errored.value)).toBe(1);
    expect(errored.text()).toContain("log_unreadable");
    expect(errored.text()).not.toMatch(result);
  });
});

describe("ovis logout", () => {
  const inAccount = async () => ({ account: "acct_1", members: 2 });
  const logout = (opts: IoOpts = {}, extra: Partial<Parameters<typeof runLogout>[0]> = {}) => {
    const at = io(opts);
    return runLogout({ ...at.value, label: "desk", account: inAccount, leave: async () => false, ...extra }).then((code) => ({ code, at }));
  };

  test("revokes all after typed yes, names short account id, and handles PC in no account", async () => {
    const ok = await logout({ answers: ["yes"] });
    expect(ok.code).toBe(0);
    expect(ok.at.sent).toEqual([{ act: "revoke_all" }]);
    expect(ok.at.prompts).toEqual(["Leave the account? Type yes: "]);
    expect(ok.at.text()).toContain("This PC (desk) is in Ovis account acct_1, with 2 devices of it.");
    expect(ok.at.text()).toContain("Left. This PC is in no account; 2 devices were revoked.");

    const short = await logout({ answers: ["no"] }, { account: async () => ({ account: "acct_0123456789abcdef", members: 1 }) });
    expect(short.at.text()).toContain("This PC (desk) is in Ovis account acct_0123456, with 1 device of it.");
    expect(short.at.text()).not.toContain("789abcdef");

    const none = await logout({}, { account: async () => ({ account: null, members: 0 }) });
    expect([none.code, none.at.text(), none.at.sent]).toEqual([0, "This PC is in no Ovis account.\n", []]);
  });

  test.each([
    ["not yes: y", { answers: ["y"] }, [], "Nothing was changed."],
    ["not yes: empty", { answers: [""] }, [], "Nothing was changed."],
    ["not yes: YES please", { answers: ["YES please"] }, [], "Nothing was changed."],
    ["no terminal", { terminal: false }, [], ""],
    ["Windows", { platform: "win32" }, [], ""],
    ["refusal", { answers: ["yes"], writeError: "log_unreadable" }, [{ act: "revoke_all" }], "Could not leave the account: log_unreadable"],
    ["unreachable", { answers: ["yes"], unreachable: true }, [], "recovery socket"],
  ] as const)("fails on %s", async (_label, opts, sent, contains) => {
    const { code, at } = await logout(opts);
    expect([code, at.sent]).toEqual([1, [...sent]]);
    if ("terminal" in opts && opts.terminal === false) expect(at.prompts).toEqual([]);
    if (contains) expect(at.text()).toContain(contains);
  });

  test("takes PC off account list only after local leave succeeds, and reports when list removal fails", async () => {
    const left: string[] = [];
    const at = io({ answers: ["yes"] });
    expect(await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async (account) => { left.push(account); return at.sent.length === 1; } })).toBe(0);
    expect(left).toEqual(["acct_1"]);
    expect(at.text()).toContain("Taken off your account's list of PCs.");

    const kept = await logout({ answers: ["yes"] });
    expect(kept.code).toBe(0);
    expect(kept.at.text()).toContain("Your account may still list this PC");

    left.length = 0;
    for (const opts of [{ answers: ["no"] }, { answers: ["yes"], writeError: "log_unreadable" }]) {
      await logout(opts, { leave: async (account) => { left.push(account); return true; } });
    }
    expect(left).toEqual([]);
  });
});
