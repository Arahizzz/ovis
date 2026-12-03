import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { OPENCODE_SKILL_ACCEPT_KEY, OPENCODE_SKILL_ACCEPT_WAIT_MS, OPENCODE_SKILL_ROW_WAIT_MS, skillAccepted, skillRowSelected, skillTokens, typeWithSkills, type SkillAttachIo } from "./opencode-skill-attach.ts";

const readFix = (file: string) => readFileSync(join(import.meta.dir, "fixtures", file), "utf8");
const fixture = (width: "narrow" | "wide") => readFix(`opencode-autocomplete-2.0.32-skill-${width}.txt`);
const ansi = (name: "first-selected" | "second-selected" | "third-selected" | "accepted" | "closed") => readFix(`opencode-autocomplete-2.0.32-ansi-${name}.ansi`);
const narrow = (name: "first-selected" | "second-selected" | "third-selected" | "accepted" | "closed") => readFix(`opencode-autocomplete-2.0.32-ansi-narrow-${name}.ansi`);
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;:]*m/gu, "");
const withoutDropdown = (screen: string) => screen.split("\n").filter((line) => !/^ *┃ .* ┃$/u.test(stripAnsi(line).trimEnd())).join("\n");
const AGENT = "                      ┃  Build · MiniMax M3.1 Flash Free OpenCode";
const MODEL_ONLY = " \u2503 MiniMax M3.1 Flash Free";
const ACCEPT = `keys:${OPENCODE_SKILL_ACCEPT_KEY}`;
const samePadding = (screen: string) => screen.replaceAll("\u001b[38;2;238;238;238m", "\u001b[38;2;255;255;255m");
const noBold = (screen: string) => screen.replace(/\u001b\[1m/gu, "");
const plainSpaced = () => noBold(ansi("accepted")).replace("157;124;216", "238;238;238");
const acceptedTwo = () => ansi("accepted").replace("@effect", "@effect-two");
const replaceInput = (screen: string, next: string) =>
  screen.split("\n").map((line) => /┃ {2}@effect$/u.test(stripAnsi(line).trimEnd()) ? line.replace("@effect", next) : line).join("\n");
const acceptedVariation = (kind: string) => {
  const screen = ansi("accepted");
  if (kind === "redrawn agent") return screen.replace("Build", " Build ").replace("MiniMax M3.1 Flash Free", "another model");
  if (kind === "bordered content") return `┃ unrelated content ┃\n${screen}`;
  return noBold(screen);
};

function pane(screens: (writes: string[]) => string): SkillAttachIo & { writes: string[] } {
  const writes: string[] = [];
  let clock = 0;
  return {
    writes,
    sendText: async (text) => { writes.push(`text:${text}`); },
    sendKeys: async (keys) => { writes.push(`keys:${keys.join(",")}`); },
    screen: async () => screens(writes),
    wait: async (ms) => { clock += ms; },
    now: () => clock,
  };
}

function reads(screens: (read: number, writes: string[]) => string): SkillAttachIo & { writes: string[] } {
  let read = 0;
  return pane((writes) => screens(read++, writes));
}

function simulatedInput(screen: (now: number) => string, afterTab: string, before = ansi("first-selected")): SkillAttachIo & { writes: string[]; input: () => string; entered: () => boolean } {
  let input = "", entered = false;
  const io = pane((writes) => writes.includes(ACCEPT) ? screen(io.now()) : before);
  return {
    ...io, input: () => input, entered: () => entered,
    sendText: async (text, guard) => { await io.sendText(text, guard); input += text.replace(/^\u001b\[200~/u, "").replace(/\u001b\[201~$/u, ""); },
    sendKeys: async (keys, guard) => { await io.sendKeys(keys, guard); if (keys.includes(OPENCODE_SKILL_ACCEPT_KEY)) input = afterTab; if (keys.includes("Enter")) entered = true; },
  };
}

const run = (text: string, skills: string[], io: SkillAttachIo) => typeWithSkills(text, skills, () => true, io, async () => {});
const promptText = (r: Awaited<ReturnType<typeof typeWithSkills>>) => r.prompt.map((p) => "typed" in p ? p.typed : p.pasted).join("");

async function expectSubmitChanged(
  text: string, skills: string[], io: ReturnType<typeof simulatedInput>,
  opts: { input?: string; writes?: string[]; message?: string } = {},
) {
  let recorded: Awaited<ReturnType<typeof typeWithSkills>> | undefined;
  const delivery = run(text, skills, io).then(async (result) => { recorded = result; await io.sendKeys(["Enter"], () => true); });
  await expect(delivery).rejects.toMatchObject({ code: "submit_changed", ...(opts.message ? { message: expect.stringContaining(opts.message) } : {}) });
  if (opts.input !== undefined) expect(io.input()).toBe(opts.input);
  if (opts.writes) expect(io.writes).toEqual(opts.writes);
  expect([recorded, io.entered()]).toEqual([undefined, false]);
}

describe("skillRowSelected, skillAccepted and skillTokens", () => {
  const mutate = (width: "narrow" | "wide", edit: (lines: string[], row: number) => void): string => {
    const lines = fixture(width).split("\n");
    edit(lines, lines.findIndex((line) => line.includes("┃ @effect ")));
    return lines.join("\n");
  };

  it("reads selection from recorded ANSI colours, single-row boxes, narrow recordings, and closed screens", () => {
    expect([skillRowSelected(ansi("first-selected"), "effect"), skillRowSelected(ansi("first-selected"), "effect-two")]).toEqual([true, false]);
    expect([skillRowSelected(ansi("second-selected"), "effect"), skillRowSelected(replaceInput(ansi("second-selected"), "@effect-two"), "effect-two")]).toEqual([false, true]);
    expect([skillRowSelected(ansi("third-selected"), "effect"), skillRowSelected(replaceInput(ansi("third-selected"), "@effect-two"), "effect-two")]).toEqual([false, false]);
    expect(skillRowSelected(ansi("closed"), "effect")).toBe(false);

    expect([skillRowSelected(narrow("first-selected"), "effect"), skillRowSelected(narrow("second-selected"), "effect"), skillRowSelected(narrow("third-selected"), "effect")]).toEqual([true, false, false]);
    expect([skillAccepted(narrow("accepted"), "effect", MODEL_ONLY), skillAccepted(narrow("closed"), "effect", MODEL_ONLY)]).toEqual([true, false]);

    const single = ansi("first-selected").split("\n").filter((l) => !/@effect-two|effect\.ts/u.test(stripAnsi(l))).join("\n");
    expect([skillRowSelected(single, "effect"), skillRowSelected(stripAnsi(single), "effect")]).toEqual([true, true]);

    expect(skillRowSelected("┃ @effect Apply  skill ┃\n┃ @effect", "effect")).toBe(false);
    expect(skillRowSelected("┃ @effect file ┃\n┃\n┃ @effect\n┃\n┃ x\n╹▀▀▀▀", "effect")).toBe(false);
    expect(skillRowSelected(fixture("wide").split("\n").filter((l) => !/┃.*┃$/u.test(l.trimEnd())).join("\n"), "effect")).toBe(false);
  });

  it.each(["narrow", "wide"] as const)("refuses uncoloured, mismatched, non-skill, misaligned, or incomplete boxes (%s)", (width) => {
    const screen = fixture(width);
    expect([skillRowSelected(screen, "effect"), skillRowSelected(screen, "eff"), skillRowSelected(screen, "later")]).toEqual([false, false, false]);
    expect(skillRowSelected(mutate(width, (l, r) => { [l[r], l[r + 1]] = [l[r + 1]!, l[r]!]; }), "effect")).toBe(false);
    expect(skillRowSelected(mutate(width, (l, r) => { l[r] = l[r]!.replace(/skill ┃/u, " file ┃"); }), "effect")).toBe(false);
    expect(skillRowSelected(mutate(width, (l, r) => { l[r] = l[r]!.replace(/@effect .* ┃$/u, (m) => `${"@effect file".padEnd(m.length - 2)} ┃`); }), "effect")).toBe(false);
    expect(skillRowSelected(mutate(width, (l, r) => { l[r + 1] = `${l[r + 1]!.trimEnd().slice(0, -1).trimEnd()} ┃`; }), "effect")).toBe(false);
    expect(skillRowSelected(mutate(width, (l, r) => { l.splice(r + 3, 1); }), "effect")).toBe(false);
    expect(skillRowSelected(mutate(width, (l) => { l.forEach((line, i) => { if (line.includes("╹")) l[i] = ""; }); }), "effect")).toBe(false);
    expect(skillRowSelected(mutate(width, (l) => { const at = l.findIndex((line) => line.includes("╹▀")); l[at] = `${l[at]!.slice(0, l[at]!.indexOf("╹"))}╹▀`; }), "effect")).toBe(false);
  });

  it("recognizes skillAccepted variations, resizes, emoji offsets, and rejects plain/switched screens", () => {
    expect(skillAccepted(withoutDropdown(ansi("first-selected")), "effect", AGENT)).toBe(false);
    expect(skillAccepted(narrow("accepted").replace("MiniMax M3.1 Flash Free", "Another Model"), "effect", MODEL_ONLY)).toBe(true);
    expect([skillAccepted(narrow("accepted"), "effect", AGENT), skillAccepted(ansi("accepted"), "effect", MODEL_ONLY), skillAccepted(ansi("accepted").replace("Build", "Plan "), "effect", AGENT)]).toEqual([true, true, false]);
    for (const kind of ["redrawn agent", "bordered content", "no bold"]) expect(skillAccepted(acceptedVariation(kind), "effect", AGENT)).toBe(true);
    expect([skillAccepted(stripAnsi(ansi("accepted")), "effect", AGENT), skillAccepted(noBold(ansi("closed")), "effect", AGENT)]).toEqual([false, false]);
    expect([skillAccepted(ansi("accepted"), "effect", AGENT), skillAccepted(ansi("closed"), "effect", AGENT), skillAccepted(ansi("first-selected"), "effect", AGENT)]).toEqual([true, false, false]);
    const bold = "\u001b[1m\u001b[38;2;157;124;216m\u001b[48;2;30;30;30m@effect";
    expect(ansi("accepted").includes(bold)).toBe(true);
    expect(skillAccepted(ansi("accepted").replace(bold, `😀 ${bold}`), "effect", AGENT)).toBe(true);

    expect(skillTokens("@effect apply it @other and @effect again, mail@effect", ["effect", "review"])).toEqual(["effect"]);
    expect(skillTokens("@review then @effect", ["effect", "review"])).toEqual(["review", "effect"]);
  });
});

describe("typeWithSkills", () => {
  it.each([
    ["wrapped after typed prefix", "hello @effect go", () => {
      const before = replaceInput(ansi("first-selected"), "hello @effect");
      const after = acceptedTwo().split("\n").flatMap((l) => /┃ {2}@effect-two$/u.test(stripAnsi(l).trimEnd()) ? [l.replace(/@effect-two.*$/u, "hello\u001b[0m"), l] : [l]).join("\n");
      return simulatedInput(() => after, "hello @effect-two ", before);
    }, "hello @effect-two "],
    ["wrapped skill name without bold", "@effect go", () => {
      const tab = "@effect\u001b[0m\u001b[38;2;238;238;238m\u001b[48;2;30;30;30m \u001b[0m";
      const after = noBold(ansi("accepted")).split("\n").flatMap((l) => l.includes(tab)
        ? [l.replace(tab, "@effect\u001b[0m\u001b[38;2;255;255;255m\u001b[48;2;30;30;30m \u001b[0m"), l.replace("@effect", "-two")] : [l]).join("\n");
      return simulatedInput(() => after, "@effect-two ");
    }, "@effect-two "],
    ["wrong accepted skill", "@effect go", () => simulatedInput(() => acceptedTwo(), "@effect-two "), "@effect-two "],
    ["bold agent switch with same padding colour", "@effect go", () => simulatedInput(() => samePadding(ansi("accepted")).replace("Build", "Plan "), "@effect ", samePadding(ansi("first-selected"))), "@effect "],
    ["no-bold agent switch with same padding colour", "@effect go", () => simulatedInput(() => noBold(samePadding(ansi("accepted")).replace("Build", "Plan ")), "@effect ", samePadding(ansi("first-selected"))), "@effect "],
  ] as const)("refuses submit_changed before recording or Enter: %s", async (_label, text, makeIo, expectedInput) => {
    await expectSubmitChanged(text, ["effect"], makeIo(), { input: expectedInput });
  });

  it.each([
    ["deadline read", (now: number) => now >= OPENCODE_SKILL_ACCEPT_WAIT_MS ? withoutDropdown(ansi("first-selected")).replace("Build", "Plan ") : withoutDropdown(ansi("first-selected")), false, "@effect"],
    ["first read exhausting budget", (now: number) => now >= OPENCODE_SKILL_ACCEPT_WAIT_MS ? withoutDropdown(ansi("first-selected")).replace("Build", "Plan ") : withoutDropdown(ansi("first-selected")), true, "@effect"],
    ["hidden by model-only then settles on other agent", (now: number) => now === 0 || now >= 100 ? ansi("accepted").replace("Build", "Plan ") : narrow("accepted"), false, "@effect "],
    ["hidden by model-only until deadline", (now: number) => now === 0 ? ansi("accepted").replace("Build", "Plan ") : narrow("accepted"), false, "@effect "],
    ["only after first model-only read", (now: number) => now === 0 ? narrow("accepted") : ansi("accepted").replace("Build", "Plan "), false, "@effect "],
  ] as const)("refuses timed/model-only agent switch (%s) with no remainder or Enter", async (_label, screenFn, spendFirst, afterTab) => {
    const io = simulatedInput(screenFn, afterTab);
    if (spendFirst) {
      const read = io.screen;
      let spent = false;
      io.screen = async () => { if (io.writes.includes(ACCEPT) && !spent) { spent = true; await io.wait(OPENCODE_SKILL_ACCEPT_WAIT_MS); } return read(); };
    }
    await expectSubmitChanged("@effect go", ["effect"], io, { writes: ["text:@effect", ACCEPT], message: JSON.stringify("Plan") });
  });

  it.each([
    ["confirmed switch before later skill tokens", "@effect @effect-two go", ["effect", "effect-two"], ansi("accepted").replace("Build", "Plan ")],
    ["confirmed switch with plain token", "@effect go", ["effect"], withoutDropdown(ansi("first-selected")).replace("Build", "Plan ")],
    ["confirmed switch with styled token and separator", "@effect go", ["effect"], ansi("accepted").replace("Build", "Plan ")],
  ] as const)("stops on %s", async (_label, text, skills, after) => {
    const io = pane((writes) => writes.includes(ACCEPT) ? after : ansi("first-selected"));
    await expect(run(text, [...skills], io)).rejects.toMatchObject({ code: "submit_changed" });
    expect(io.writes).toEqual(["text:@effect", ACCEPT]);
  });

  it.each([
    ["earlier token space on partial redraw", "@a.ts @effect go", () => {
      const before = replaceInput(ansi("first-selected"), "@a.ts @effect");
      return simulatedInput((now) => now === 0 ? plainSpaced().replace("@effect", "@a.ts") : withoutDropdown(before), "@a.ts @effect", before);
    }, "@a.ts @effect go", { missed: ["effect"] }],
    ["delayed unconfirmed separator redraw", "@effect go", () => simulatedInput((now) => now < 200 ? withoutDropdown(ansi("first-selected")) : plainSpaced(), "@effect "), "@effect go", { missed: ["effect"] }],
    ["observed separator through partial redraw", "@effect go", () => simulatedInput((now) => now === 0 ? plainSpaced() : withoutDropdown(ansi("first-selected")), "@effect "), "@effect go", { missed: ["effect"] }],
    ["narrow redraw with matching padding colour", "@effect go", () => simulatedInput(() => samePadding(narrow("accepted")), "@effect ", samePadding(ansi("first-selected"))), "@effect go", { attached: ["effect"] }],
    ["model-only wait ending on blank redraw", "@effect go", () => simulatedInput((now) => now >= OPENCODE_SKILL_ACCEPT_WAIT_MS ? "" : samePadding(narrow("accepted")), "@effect ", samePadding(ansi("first-selected"))), "@effect go", {}],
  ] as const)("preserves input-record parity: %s", async (_label, text, makeIo, expectedInput, expected) => {
    const io = makeIo();
    const result = await run(text, ["effect"], io);
    expect(result).toMatchObject(expected);
    expect(io.input()).toBe(expectedInput);
    expect(promptText(result)).toBe(io.input());
  });

  it.each([
    ["bold matching padding", () => pane((w) => w.includes(ACCEPT) ? samePadding(ansi("accepted")) : samePadding(ansi("first-selected"))), true],
    ["no-bold matching padding", () => pane((w) => w.includes(ACCEPT) ? noBold(samePadding(ansi("accepted"))) : samePadding(ansi("first-selected"))), true],
    ["transient agent row settling back", () => { const s = [ansi("accepted").replace("Build", "Plan "), ansi("accepted")]; return pane((w) => w.includes(ACCEPT) ? s.shift() ?? ansi("accepted") : ansi("first-selected")); }, false],
    ["transient other agent before model-only redraw", () => { const s = [ansi("accepted").replace("Build", "Plan "), withoutDropdown(ansi("first-selected")), narrow("accepted")]; return pane((w) => w.includes(ACCEPT) ? s.shift() ?? narrow("accepted") : ansi("first-selected")); }, false],
    ["resize wide -> narrow", () => simulatedInput(() => narrow("accepted"), "@effect ", ansi("first-selected")), false],
    ["resize narrow -> wide", () => simulatedInput(() => ansi("accepted"), "@effect ", narrow("first-selected")), false],
    ["model-only redraw with changed model", () => pane((w) => w.includes(ACCEPT) ? narrow("accepted").replace("MiniMax M3.1 Flash Free", "Another Model") : narrow("first-selected")), false],
  ] as const)("attaches @effect cleanly: %s", async (_label, makeIo, checkWrites) => {
    const io = makeIo();
    expect(await run("@effect go", ["effect"], io)).toEqual({ attached: ["effect"], missed: [], prompt: [{ typed: "@effect " }, { pasted: "go" }] });
    if (checkWrites) expect(io.writes).toEqual(["text:@effect", ACCEPT, "text:\u001b[200~go\u001b[201~"]);
    if ("input" in io && typeof io.input === "function") expect(io.input()).toBe("@effect go");
  });

  it.each(["blank redraw", "open dropdown", "plain token", "input space"])("delivers the rest as plain text after an unconfirmed Tab with %s", async (kind) => {
    const screen = kind === "blank redraw" ? "" : kind === "open dropdown" ? ansi("first-selected") : kind === "plain token" ? withoutDropdown(ansi("first-selected")) : plainSpaced();
    const io = pane((w) => w.includes(ACCEPT) ? screen : ansi("first-selected"));
    const inserted = kind === "input space";
    expect(await run("@effect go", ["effect"], io)).toEqual({ attached: [], missed: ["effect"], prompt: [{ typed: inserted ? "@effect " : "@effect" }, { pasted: inserted ? "go" : " go" }] });
    expect(io.writes).toEqual(["text:@effect", ACCEPT, `text:\u001b[200~${inserted ? "" : " "}go\u001b[201~`]);
  });

  it.each(["redrawn agent", "bordered content", "no bold"])("records the inserted space exactly once with %s", async (kind) => {
    const io = pane((w) => w.includes(ACCEPT) ? acceptedVariation(kind) : ansi("first-selected"));
    expect(await run("@effect", ["effect"], io)).toMatchObject({ attached: ["effect"], missed: [], prompt: [{ typed: "@effect " }] });
    expect(io.writes).toEqual(["text:@effect", ACCEPT]);
  });

  it("handles happy-path attachment, unrecognized tokens, trailing mentions, second-row accept, and re-validation/cancellation", async () => {
    // Happy path + trailing @file mention
    const happyIo = () => pane((w) => w.at(-1) === "text:@effect" ? ansi("first-selected") : w.at(-1) === ACCEPT ? ansi("accepted") : "");
    const io1 = happyIo();
    expect(await run("@effect apply it", ["effect"], io1)).toEqual({ attached: ["effect"], missed: [], prompt: [{ typed: "@effect " }, { pasted: "apply it" }] });
    expect(io1.writes).toEqual(["text:@effect", ACCEPT, "text:\u001b[200~apply it\u001b[201~"]);

    const io2 = happyIo();
    const { prompt } = await run("@effect see @src/app.ts", ["effect"], io2);
    expect([io2.writes.at(-1), prompt.at(-1)]).toEqual(["text:\u001b[200~see @src/app.ts \u001b[201~", { pasted: "see @src/app.ts " }]);

    // Unrecognized token + trailing unrecognized space
    const io3 = pane(() => "");
    expect(await run("please @effect apply it", ["effect"], io3)).toEqual({ attached: [], missed: ["effect"], prompt: [{ pasted: "please " }, { typed: "@effect" }, { pasted: " apply it" }] });
    expect(io3.writes).toEqual(["text:\u001b[200~please \u001b[201~", "text:@effect", "text:\u001b[200~ apply it\u001b[201~"]);
    expect(io3.now()).toBeGreaterThanOrEqual(OPENCODE_SKILL_ROW_WAIT_MS);
    const io4 = pane(() => "");
    await run("run @effect", ["effect"], io4);
    expect(io4.writes.at(-1)).toBe("text: ");

    // Box closed or selection moved before Tab, and post-Tab unattached
    for (const next of [ansi("closed"), ansi("second-selected")]) {
      const io = reads((r) => r === 0 ? ansi("first-selected") : next);
      expect(await run("@effect apply it", ["effect"], io)).toMatchObject({ attached: [], missed: ["effect"] });
      expect(io.writes).not.toContain(ACCEPT);
    }
    const io5 = pane((w) => w.at(-1) === "text:@effect" ? ansi("first-selected") : w.at(-1) === ACCEPT ? withoutDropdown(ansi("first-selected")) : "");
    expect(await run("@effect apply it", ["effect"], io5)).toMatchObject({ attached: [], missed: ["effect"] });

    // Non-first selected row accepted
    const io6 = pane((w) => w.at(-1) === "text:@effect-two" ? replaceInput(ansi("second-selected"), "@effect-two") : w.at(-1) === ACCEPT ? acceptedTwo() : "");
    expect(await run("@effect-two go", ["effect-two"], io6)).toMatchObject({ attached: ["effect-two"], missed: [] });
    expect(io6.writes).toContain(ACCEPT);

    // Revalidate stops before second write, first-check failure writes nothing, cancelled sender writes nothing
    const io7 = pane((w) => w.at(-1) === "text:@effect" ? ansi("first-selected") : "");
    let checks = 0;
    await expect(typeWithSkills("@effect apply it", ["effect"], () => true, io7, async () => { if (++checks === 2) throw Object.assign(new Error("changed"), { code: "pending_target_changed" }); })).rejects.toMatchObject({ code: "pending_target_changed" });
    expect(io7.writes).toEqual(["text:@effect"]);

    const io8 = pane(() => fixture("wide"));
    await expect(typeWithSkills("please @effect", ["effect"], () => true, io8, async () => { throw new Error("session changed"); })).rejects.toThrow("session changed");
    expect(io8.writes).toEqual([]);

    const io9 = pane(() => fixture("wide"));
    await expect(typeWithSkills("@effect apply it", ["effect"], () => false, io9, async () => {})).rejects.toMatchObject({ code: "cancelled" });
    expect(io9.writes).toEqual([]);
  });
});
