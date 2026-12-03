import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { answerKeys, parseInteractivePrompt } from "../prompt.ts";
import { promptTailIsActive } from "./live.ts";
import { registry } from "./registry.ts";
import { KEY, parsedByPublicPrompt } from "./shared.ts";

const readFixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const screen = (step: string, width: "wide" | "narrow") => readFixture(`omp-handoff-18.8.7-${step}-${width}.txt`);
const ask = (name: string) => readFixture(`omp-ask-18.12.6-${name}.txt`);
const preset = (name: string) => readFixture(`omp-ask-18.14.0-${name}.txt`);
const approval = (name: string) => readFixture(`omp-approval-${name}.txt`);
const shaped = (name: string) => approval(`18.13.2-shape-${name}`);
const gapAsk = (shape: string) => readFixture(`omp-ask-18.13.2-shape-${shape}.txt`);

const STATUS_ROW_RE = /\n ?(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \S+|π) · ⬢ [^\n]*/u;
const SHAPES = ["box", "claude", "pi", "borderless", "rule", "field", "rail"] as const;
const BASH_LABELS = ["Approve", "Approve bash for this session", "Deny"];

const parse = (text: string) => parseInteractivePrompt("omp", text);
const card = (text: string) => { const p = parse(text); return p && { kind: p.kind, title: p.title, question: p.question, options: p.options, multi_select: p.multi_select }; };
const labels = (p: ReturnType<typeof parse>) => p?.options.map((o) => o.label);
const steps = (p: ReturnType<typeof parse>, index: number) => answerKeys(p!, { option_index: index });
const redraw = (shown: string, match: string, text: string) => shown.split("\n").map((line) => {
  if (!line.includes(match)) return line;
  const drawn = `${line[0]} ${text}`;
  return drawn + " ".repeat(Math.max(1, [...line].length - 1 - [...drawn].length)) + line.at(-1);
}).join("\n");
const hintOf = (shown: string) => shown.split("\n").find((line) => / approve \u00b7 /.test(line))!.slice(2).trim().replace(/[\u2502|]$/, "").trim();

describe("omp Ask panels (#1644, #3282)", () => {
  it("keeps cards above status rows, clipped narrow hints, gap shapes, and Nerd Font parity, rejecting output or empty boxes", () => {
    for (const name of ["single-120", "single-60", "multi-120", "submit-60"]) {
      const shown = ask(name);
      expect(shown, name).toMatch(STATUS_ROW_RE);
      expect(card(shown), name).not.toBeNull();
      expect(card(shown), name).toEqual(card(shown.replace(STATUS_ROW_RE, "")));
    }
    expect(card(ask("single-120"))?.question).toBe("Which route should carry the fictional session?");
    expect(card(ask("multi-120"))).toMatchObject({ question: "Which synthetic targets should be checked?", multi_select: true });

    const multi60 = ask("multi-60");
    expect(multi60).toContain("␣ toggle · ⏎ next · ↑/↓ move · ⇥/←/→ question · ⎋ cance…");
    expect(card(multi60)).toMatchObject({ question: "Which synthetic targets should be checked?", multi_select: true, options: [{ label: "Desktop" }, { label: "Phone" }, { label: "Tablet" }] });
    expect(card(multi60)).toEqual(card(multi60.replace(STATUS_ROW_RE, "")));

    const box = "\n╭────────╮\n│        │\n╰────────╯";
    for (const name of ["single-120", "submit-60"]) {
      const shown = ask(name), row = shown.match(STATUS_ROW_RE)![0], old = shown.replace(STATUS_ROW_RE, "").replace(/\n+$/, "") + box;
      expect([parse(`${old}${row}\n`), parse(`${old}\n π · ⬢ Ask fixture · 🗑 …/home/fixture · ◫ 5.7%/131K ⟲\n`)], name).toEqual([null, null]);
    }
    const single = ask("single-120"), moved = single.replace(STATUS_ROW_RE, "\n Fixture output after the panel.$&"), unbordered = single.replace(/\n╰─+╯(?=\n ?(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] |π ))/u, "");
    expect([moved !== single, unbordered !== single, parse(ask("settled-60")), parse(moved), parse(unbordered)]).toEqual([true, true, null, null, null]);

    for (const shape of ["rule", "field", "rail"]) {
      const shown = gapAsk(shape);
      expect(shown, shape).toMatch(/╯\n\n ?(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \S+|π) · /u);
      expect(card(shown), shape).toMatchObject({ question: "Which route should carry the fictional session?", options: [{ label: "Local socket" }, { label: "Remote relay" }] });
      const at = shown.lastIndexOf("╯\n\n") + 2, gapped = (rows: string) => shown.slice(0, at) + rows + shown.slice(at + 1);
      expect([gapped("\n"), parse(gapped(" Fixture output after the panel.\n")), parse(gapped("\n\n"))], shape).toEqual([shown, null, null]);
    }

    for (const state of ["multi", "single", "review"]) {
      const nerdText = preset(`nerd-${state}`), nerd = parse(nerdText);
      expect(parse(preset(`unicode-${state}`)), state).not.toBeNull();
      expect(card(nerdText), state).toEqual(card(preset(`unicode-${state}`)));
      const parsed = parsedByPublicPrompt.get(nerd!)!;
      expect([promptTailIsActive(parsed, nerdText), promptTailIsActive(parsed, `${nerdText.trimEnd()}\n Fixture output after the panel.\n`)], state).toEqual([true, false]);
    }
    const keys = (name: string, choice: Parameters<typeof answerKeys>[1]) => answerKeys(parse(preset(name))!, choice);
    expect(keys("nerd-multi", { option_indices: [0, 2] })).toEqual(keys("unicode-multi", { option_indices: [0, 2] }));
    expect(keys("nerd-single", { option_index: 1 })).toEqual(keys("unicode-single", { option_index: 1 }));
    expect(keys("nerd-review", { option_index: 0 })).toEqual(keys("unicode-review", { option_index: 0 }));
    expect(card(preset("nerd-multi"))).toMatchObject({ question: "Which synthetic targets should be checked?", multi_select: true, options: [{ label: "Desktop" }, { label: "Phone" }, { label: "Tablet" }] });
  });
});

describe("omp tool approval (#2059)", () => {
  it("reads 18.10/18.13 panels, grants, narrow/scrolling details, and active tail checks", () => {
    for (const name of ["18.10.4-unicode-wide", "18.10.4-nerd-wide", "18.10.4-ascii-wide", "18.10.4-unicode-narrow"]) {
      const prompt = parse(approval(name));
      expect(prompt, name).toMatchObject({ kind: "approval", title: "Allow tool: bash", question: "Allow tool: bash", body: "Command: ls -la", options: [{ label: "Approve", description: null }, { label: "Deny", description: null }], multi_select: false });
      expect([prompt!.own_text?.labels, steps(prompt, 0), steps(prompt, 1)], name).toEqual([{ 0: { key: "Approve" }, 1: { key: "Deny" } }, [{ keys: ["ctrl+q"] }], [{ keys: [KEY.escape] }]]);
    }
    for (const name of ["18.13.2-unicode-wide", "18.13.2-nerd-wide", "18.13.2-ascii-wide"]) {
      const prompt = parse(approval(name));
      expect(prompt, name).toMatchObject({ kind: "approval", title: "Allow tool: bash", body: "Command: ls -la", options: [{ label: "Approve" }, { label: "Approve bash for this session" }, { label: "Deny" }] });
      expect([steps(prompt, 0), steps(prompt, 1), steps(prompt, 2)], name).toEqual([[{ keys: ["ctrl+q"] }], [{ keys: [KEY.down] }, { keys: [KEY.enter] }], [{ keys: [KEY.escape] }]]);
    }
    for (const name of ["18.10.4-unicode-wide", "18.13.2-unicode-wide", "18.13.2-ascii-wide", "18.13.2-unicode-narrow"]) {
      const shown = approval(name), parsed = parsedByPublicPrompt.get(parse(shown)!)!;
      expect([promptTailIsActive(parsed, shown), promptTailIsActive(parsed, `${shown.trimEnd()}\n Fixture output after the panel.\n`)], name).toEqual([true, false]);
    }

    const grants = approval("18.13.2-unicode-wide-grants"), whole = redraw(grants, "│ Path: notes/fixture.txt ", "Path: notes/fixture.txt"), prompt = parse(whole);
    expect([grants.includes("│ Path: notes/fixture.txt · Content: fictional … "), parse(grants)]).toEqual([true, null]);
    expect(prompt).toMatchObject({ title: "Allow tool: write" });
    expect(prompt!.body!.split("\n")).toEqual(["Reason: target not yet approved", "Path: notes/fixture.txt", expect.stringMatching(/^Folder: \/fixture\/.*\/cwd\/notes$/)]);
    expect(labels(prompt)).toEqual([expect.stringMatching(/^Approve Directory: \/fixture\/.*\/notes$/), "Approve File", "Approve Once", "Deny"]);
    expect([steps(prompt, 0), steps(prompt, 1), steps(prompt, 2), steps(prompt, 3)]).toEqual([[{ keys: [KEY.up] }, { keys: [KEY.up] }, { keys: [KEY.enter] }], [{ keys: [KEY.up] }, { keys: [KEY.enter] }], [{ keys: ["ctrl+q"] }], [{ keys: [KEY.escape] }]]);
    for (const box of ["☑", "\uf14a"]) { const ticked = redraw(whole, "Remember across sessions", `  ${box} Remember across sessions`); expect([ticked !== whole, parse(ticked)], box).toEqual([true, null]); }

    const narrow = approval("18.13.2-unicode-narrow"), narrowPrompt = parse(narrow);
    expect(narrow).toContain("│ ↑/↓ choose · ⏎ select · Ctrl+⏎/Ctrl+Q approve · ⎋ de… │");
    expect([labels(narrowPrompt), steps(narrowPrompt, 0), steps(narrowPrompt, 1), steps(narrowPrompt, 2)]).toEqual([BASH_LABELS, [{ keys: ["ctrl+q"] }], [{ keys: [KEY.down] }, { keys: [KEY.enter] }], [{ keys: [KEY.down] }, { keys: [KEY.down] }, { keys: [KEY.enter] }]]);
    for (const drawn of ["↑/↓ choose · ⏎ select · Ctrl+⏎/Ctr…", "↑/↓ choose · ⏎ select · ⏎ approve · ⎋ de…"]) expect(parse(redraw(narrow, hintOf(narrow), drawn)), drawn).toBeNull();
    const command = narrow.split("\n").find((l) => l.includes("Command: ls -la"))!, tall = narrow.replace(command, Array.from({ length: 8 }, () => command).join("\n"));
    expect(parsedByPublicPrompt.get(parse(tall)!)).toMatchObject({ approvalCommand: null, approvalHeldOnly: true });
    expect([labels(parse(tall)), parse(narrow.replace(command, Array.from({ length: 7 }, () => command).join("\n"))) !== null]).toEqual([["Approve", "Deny"], true]);
  });

  it("handles keycaps, custom bindings, summarized calls, countdown stability, and refuses ambiguous/trailing hints", () => {
    const nerd10 = approval("18.10.4-nerd-wide"), hint10 = hintOf(nerd10);
    for (const [drawn, approve, deny] of [["\u{f0634} \u{f0311}/\u{f0634} Q approve · \u{f12b7} deny", "ctrl+q", KEY.escape], ["⌃⏎/⌃Q approve · ⎋ deny", "ctrl+q", KEY.escape], ["Ctrl+A approve · Ctrl+C deny", "ctrl+a", "ctrl+c"]] as const) {
      const p = parse(redraw(nerd10, hint10, drawn));
      expect([steps(p, 0), steps(p, 1)], drawn).toEqual([[{ keys: [approve] }], [{ keys: [deny] }]]);
    }
    for (const drawn of ["Ctrl+⏎ approve · ⎋ deny", "⌥⇧A approve · Ctrl+C deny", "⏎ approve · Ctrl+J deny", "Ctrl+Q/⏎ approve · Ctrl+M deny", "Ctrl+Q approve · Ctrl+⏎ deny", "Ctrl+Q approve · ⇧⏎ deny", "Ctrl+Q approve · Ctrl+I deny"]) {
      expect(parse(redraw(nerd10, hint10, drawn)), drawn).toBeNull();
    }

    const nerd13 = approval("18.13.2-nerd-wide"), mac = parse(redraw(nerd13, hintOf(nerd13), "↑/↓ choose · \u{f0311} select · \u{f0634} \u{f0311}/\u{f0634} Q approve · \u{f12b7} deny · \u{f0634} O details · type to deny and steer"));
    expect([labels(mac), steps(mac, 0), steps(mac, 1), steps(mac, 2)]).toEqual([BASH_LABELS, [{ keys: ["ctrl+q"] }], [{ keys: [KEY.down] }, { keys: [KEY.enter] }], [{ keys: [KEY.escape] }]]);

    const uni13 = approval("18.13.2-unicode-wide"), uni13Hint = hintOf(uni13), old = approval("18.10.4-unicode-wide");
    for (const approve of ["Ctrl+⏎", "Ctrl+M"]) {
      const own = parse(redraw(uni13, uni13Hint, `↑/↓ choose · ⏎ select · ${approve} approve · ⎋ deny · Ctrl+O details · type to deny and steer`));
      expect([steps(own, 0), steps(own, 2)], approve).toEqual([[{ keys: [KEY.enter] }], [{ keys: [KEY.escape] }]]);
    }
    for (const deny of ["Ctrl+M", "Ctrl+J", "Ctrl+⏎", "⇧⏎", "Ctrl+I", "Ctrl+H"]) {
      const own = parse(redraw(uni13, uni13Hint, `↑/↓ choose · ⏎ select · Ctrl+Q approve · ${deny} deny · Ctrl+O details · type to deny and steer`));
      expect([steps(own, 0), steps(own, 2)], deny).toEqual([[{ keys: ["ctrl+q"] }], [{ keys: [KEY.down] }, { keys: [KEY.down] }, { keys: [KEY.enter] }]]);
    }
    for (const [shown, drawn] of [
      [old, "⌘⏎ approve · ⎋ deny"], [old, "Ctrl+PgDn approve · ⎋ deny"], [old, "Ctrl+⏎/Ctrl+Q approve · ⎋ deny · ↑/↓ scroll"], [old, "Ctrl+⏎/Ctrl+Q approve · ⎋ d…"], [old, "Ctrl+Q approve · Ctrl+Q deny"],
      [uni13, "⏎ deny and send · Ctrl+⏎/Ctrl+Q approve · ⎋ deny · Ctrl+O details"], [uni13, "↑/↓ choose · ⏎ select · Ctrl+⏎/Ctrl+Q approve · ⎋ deny · Ctrl+O details · PgUp/PgDn scroll · type to deny and steer"],
      [uni13, "j/k choose · ⏎ select · Ctrl+⏎/Ctrl+Q approve · ⎋ deny"], [uni13, "↑/↓ choose · ⏎ select · ⏎ approve · ⎋ deny"], [uni13, "↑/↓ choose · ⏎ select · Ctrl+Q approve · ↓ deny"], [uni13, "↑/↓ choose · Ctrl+M select · Ctrl+Q approve · ⎋ deny"],
    ] as const) expect(parse(redraw(shown, hintOf(shown), drawn)), drawn).toBeNull();
    expect([parse(redraw(uni13, "│   Deny ", "  Reject")), parse(redraw(uni13, "│ ❯ Approve ", "  Approve"))]).toEqual([null, null]);
    for (const later of [" Fixture output after the panel.", "π Fixture output after the panel.", "x 1s unrelated output"]) expect([parse(`${old.trimEnd()}\n${later}\n`), parse(`${uni13.trimEnd()}\n${later}\n`)], later).toEqual([null, null]);

    for (const name of ["18.10.4-unicode-wide", "18.13.2-unicode-wide"]) {
      const shown = approval(name);
      for (const detail of ["Command: echo harmless …", "Command: echo harmless … +1 line in the tool call", "Content: 40 lines in the tool call", "Command: echo […120ch elided…]", `Command: ${"x".repeat(60)}…`, "Pattern: foo() · Replacement: bar() · +1 more op · Paths: src/app.ts", "+2 more ops"]) {
        const parsed = parse(redraw(shown, "│ Command: ls -la ", detail));
        if (name.startsWith("18.13") && detail.startsWith("Command: ")) expect(parsedByPublicPrompt.get(parsed!), `${name} ${detail}`).toMatchObject({ approvalCommand: null, approvalHeldOnly: true });
        else expect(parsed, `${name} ${detail}`).toBeNull();
      }
      const other = parse(redraw(shown, "│ Command: ls -la ", "Command: rm -r notes"));
      expect([other?.body, other?.id !== parse(shown)?.id], name).toEqual(["Command: rm -r notes", true]);
    }
    const box = uni13.split("\n").find((l) => /^╰─+╯$/.test(l))!, ticked13 = uni13.replace(box, `╰─── elapsed 3.0s ${"─".repeat([...box].length - 19)}╯`);
    expect([ticked13 !== uni13, parse(ticked13)?.id]).toEqual([true, parse(uni13)?.id]);
    const ticked10 = (s: number) => old.replace(/Allow tool: bash ─{7}/, `Allow tool: bash (${s}s) ─`);
    expect([ticked10(29) !== old, parse(ticked10(29))?.title, parse(ticked10(28))?.id]).toEqual([true, "Allow tool: bash", parse(ticked10(29))?.id]);
  });
});

describe("omp tool approval over composer shapes and /handoff", () => {
  it("reads every composer shape, IME/cursor/statusless/live variants, and rejects drafts/output/unknown composers", () => {
    for (const name of [...SHAPES, "band-minimal", "box-minimal", "box-ascii", "claude-ascii", "box-narrow"]) {
      const shown = shaped(name), prompt = parse(shown), parsed = parsedByPublicPrompt.get(prompt!)!;
      expect(prompt, name).toMatchObject({ kind: "approval", title: "Allow tool: bash", body: "Command: ls -la", options: [{ label: "Approve" }, { label: "Approve bash for this session" }, { label: "Deny" }] });
      expect([steps(prompt, 0), steps(prompt, 1), steps(prompt, 2), promptTailIsActive(parsed, shown), promptTailIsActive(parsed, `${shown.trimEnd()}\n Fixture output after the composer.\n`)], name)
        .toEqual([[{ keys: ["ctrl+q"] }], [{ keys: [KEY.down] }, { keys: [KEY.enter] }], name === "box-narrow" ? [{ keys: [KEY.down] }, { keys: [KEY.down] }, { keys: [KEY.enter] }] : [{ keys: [KEY.escape] }], true, false]);
    }
    const box = shaped("box"), row = box.split("\n").find((l) => /^╰─ +─╯$/u.test(l))!, field = shaped("field"), cap = field.split("\n").find((l) => /^▐ +▌$/u.test(l))!;
    for (const [name, shown] of [["box", box.replace(row, `│\n╰${"─".repeat([...row].length - 2)}╯`)], ["field", field.replace(cap, "▐")]] as const) {
      expect([shown !== shaped(name), labels(parse(shown))], name).toEqual([true, BASH_LABELS]);
    }
    for (const [name, empty, drawn] of [
      ["band-minimal", /\n╰─(\n?)$/u, "\n╰─ ▏$1"], ["box", /\n╰─   /u, "\n╰─ ▏ "], ["box-ascii", /\n\+-   /u, "\n+- | "], ["claude", /\n❯\n/u, "\n❯ ▏\n"], ["claude-ascii", /\n❯\n/u, "\n❯ |\n"],
      ["rule", /\n❯\n/u, "\n❯ ▏\n"], ["borderless", /\n❯\n/u, "\n❯ ▏\n"], ["pi", /(\n─+)\n\n(─+\n)/u, "$1\n ▏\n$2"], ["field", /\n▐  /u, "\n▐ ▏"], ["rail", /\n▎\n/u, "\n▎ ▏\n"],
    ] as readonly [string, RegExp, string][]) {
      const shown = shaped(name).replace(empty, drawn);
      expect([shown !== shaped(name), labels(parse(shown))], name).toEqual([true, BASH_LABELS]);
    }
    const statusless = (name: string) => shaped(name).trimEnd().replace(/\n\n?[^\n]*$/u, "\n");
    for (const name of ["claude", "rule", "pi", "field", "rail"]) expect(labels(parse(statusless(name))), name).toEqual(BASH_LABELS);
    expect([labels(parse(shaped("band-minimal").replace(/\n[^\n]*(\n╰─\n?)$/u, "\n$1"))), parse(statusless("borderless"))]).toEqual([BASH_LABELS, null]);
    for (const r of [`${"─".repeat(100)}◀ ⬢ Shape fixture`, `${"-".repeat(100)}< [M] Shape fixture`]) expect(labels(parse(shaped("band-minimal").replace(/\n[^\n]*(\n╰─\n?)$/u, `\n${r}$1`))), r).toEqual(BASH_LABELS);
    const live = approval("18.13.2-box-live");
    expect(live).toMatch(/\n╭── .* ──╮\n╰─ +─╯\n/u);
    expect(parse(live)).toMatchObject({ kind: "approval", title: "Allow tool: bash", body: "Command: ls -la .", options: [{ label: "Approve" }, { label: "Approve bash for this session" }, { label: "Deny" }] });

    expect([parse(box.replace(row, `╰─ ls${row.slice(5)}`)), parse(box.replace(row, `│  first line${" ".repeat([...row].length - 14)}│\n${row}`))]).toEqual([null, null]);
    for (const [name, empty, draft] of [
      ["band-minimal", /\n╰─\n?$/u, "\n╰─ ls\n"], ["claude", /\n❯\n/u, "\n❯ ls\n"], ["rule", /\n❯\n/u, "\n❯ ls\n"], ["borderless", /\n❯\n/u, "\n❯ ls\n"],
      ["pi", /(\n─+)\n\n(─+\n)/u, "$1\n ls\n$2"], ["field", /\n▐( +)▌\n/u, "\n▐ ls$1▌\n"], ["rail", /\n▎\n/u, "\n▎ ls\n"],
    ] as const) { const shown = shaped(name), drafted = shown.replace(empty, draft); expect([drafted !== shown, parse(drafted)], name).toEqual([true, null]); }
    for (const name of [...SHAPES, "band-minimal"]) expect(parse(`${shaped(name).trimEnd()}\n Fixture output after the composer.\n`), name).toBeNull();
    for (const rows of ["┃ ⬢ Shape fixture\n┃", "╭custom-extension╮\n╰─   ─╯", "+not a frame╮\n╰─   ─╯"]) { const other = box.replace(/\n╭.*╮\n╰─ +─╯/u, `\n${rows}`); expect([other !== box, parse(other)], rows).toEqual([true, null]); }
    const panel = box.trimEnd().split("\n").slice(0, -2).join("\n");
    for (const tail of ["❯\nThis is later command output", "fixture@host:~/repo\n╰─", "-rw-r--r-- 1 fixture fixture 0 notes\n╰─", "-rw-r--r--\n❯", "-\n❯\n-", "-\n\n-"]) expect(parse(`${panel}\n${tail}\n`), tail).toBeNull();
  });

  it("reads /handoff generating screens via omp-handoff, keeps stable id across spinner ticks, and rejects settled/trailing screens", () => {
    for (const width of ["wide", "narrow"] as const) {
      for (const step of ["generating", "generating-args"]) {
        const prompt = parse(screen(step, width));
        expect(prompt, `${step} ${width}`).toMatchObject({ agent: "omp", kind: "menu", question: "Generating handoff…", options: [{ label: "Cancel", description: null }], multi_select: false, custom_option_index: null });
        expect([prompt!.own_text, answerKeys(prompt!, { option_index: 0 })], `${step} ${width}`).toEqual([{ title: { key: "Handoff" }, labels: { 0: { key: "Cancel" } } }, [{ keys: [KEY.escape] }]]);
      }
      for (const step of ["empty", "cancelled", "done"]) expect(parse(screen(step, width)), `${step} ${width}`).toBeNull();
    }
    const reader = registry.readerFor("omp-handoff"), wide = screen("generating", "wide");
    expect([reader?.reread, reader?.parse(wide, { agent: "omp", omoAsk: null, omoTrusted: true, omoOpen: [], sent: null, working: false })?.responder]).toEqual(["before-commit", "omp-handoff"]);
    const turned = wide.replace("⠙ Generating", "⠹ Generating"), moved = wide.replace(/(Generating handoff… \(⎋ to cancel\)\n)/, "$1 Fixture answer for the handoff recording.\n");
    expect([turned !== wide, parse(turned)?.id, moved !== wide, parse(moved)]).toEqual([true, parse(wide)?.id, true, null]);
  });
});
