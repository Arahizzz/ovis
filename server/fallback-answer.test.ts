import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InteractivePrompt } from "../shared/protocol.ts";
import { agentPickerOwnsScreen } from "./dialogs/fallback.ts";
import { handlePromptRequest, parseFallbackPrompt } from "./prompt.ts";
import * as recordCards from "./record-cards.ts";
import { withEnv, withFakeUnixRpc } from "./server-test-helpers.ts";

interface Pane { agent: string; screen: string; sent: string[]; front?: string[]; onRead?: () => void }

async function withPane(agent: string, status: string, screen: string, run: (pane: Pane) => Promise<void>): Promise<void> {
  const pane: Pane = { agent, screen, sent: [] };
  await withFakeUnixRpc((req) => {
    if (req.method === "session.snapshot") return { result: { snapshot: { panes: [{ pane_id: "p_1", agent: pane.agent, agent_status: status }], layouts: [] } } };
    if (req.method === "pane.read") { pane.onRead?.(); return { result: { read: { text: pane.screen } } }; }
    if (req.method === "pane.process_info") return { result: { process_info: { shell_pid: 4100, foreground_process_group_id: pane.front ? 4100 : 4545, foreground_processes: pane.front ? [{ pid: 4100, name: pane.front[0]!.replace(/^-/, ""), argv: pane.front }] : [] } } };
    if (req.method === "pane.get") return { result: { pane: { pane_id: "p_1" } } };
    if (req.method === "agent.get") return { result: { agent: {} } };
    if (req.method !== "pane.send_keys" && req.method !== "pane.send_text") throw new Error(`unexpected fixture RPC: ${req.method}`);
    const p = (req.params ?? {}) as { keys?: string[]; text?: string };
    pane.sent.push(...(p.keys ?? [`text:${p.text}`]));
    return { result: {} };
  }, (rpc) => withEnv({ HERDR_SOCKET: rpc.socketPath }, () => run(pane)), { prefix: "herdr-fallback-answer-" });
}

async function card(): Promise<InteractivePrompt | null> {
  const url = new URL("http://127.0.0.1/api/pane/prompt?pane_id=p_1");
  return ((await (await handlePromptRequest(new Request(url), url, {}))!.json()) as { prompt: InteractivePrompt | null }).prompt;
}
async function answer(promptId: string, choice: { option_index: number }, signal?: AbortSignal): Promise<{ status: number; code?: string }> {
  const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
  const res = (await handlePromptRequest(new Request(url, { method: "POST", signal, body: JSON.stringify({ pane_id: "p_1", prompt_id: promptId, ...choice }) }), url, {}))!;
  return { status: res.status, code: ((await res.json()) as { error?: { code: string } }).error?.code };
}

const labels = (p: InteractivePrompt) => p.options.map((o) => o.label);
const recorded = (name: string) => readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), "utf8");
const recordedTurn = (agent: string, name: string) =>
  (JSON.parse(readFileSync(join(import.meta.dir, `fixtures/record-cards/${agent}.json`), "utf8")) as { turns: { turn: string; screen: string; command?: string }[] }).turns.find((r) => r.turn === name)!;

test.each([
  ["copilot", "copilot-1.0.109-trust-logo-a", "Do you trust the files in this folder?"],
  ["copilot", "copilot-1.0.109-ask-32s", "Which color?"],
  ["grok", "grok-1.0.77-ask", "┃  Option A or option B?"],
])("answers %s's fallback card on a screen that stands still (%s)", async (agent, name, question) => {
  await withPane(agent, "blocked", recorded(name), async (pane) => {
    const prompt = (await card())!;
    expect([prompt.fallback, prompt.question]).toEqual([true, question]);
    expect(await answer(prompt.id, { option_index: labels(prompt).indexOf("Enter") })).toEqual({ status: 200, code: undefined });
    expect(pane.sent).toEqual(["enter"]);
  });
});

test.each([[200, true], [409, false]] as const)("a card read from Copilot's record answers with %i when its request is still open: %p", async (status, open) => {
  const turn = recordedTurn("copilot", "short-a1"), request = { id: "events.jsonl\0request-1", command: turn.command! };
  let reads = 0;
  const spy = spyOn(recordCards, "recordRequest").mockImplementation(async () => (reads++ < 2 || open ? request : null));
  try {
    await withPane("copilot", "blocked", turn.screen, async (pane) => {
      const prompt = (await card())!;
      expect(prompt.body).toContain(turn.command!);
      expect((await answer(prompt.id, { option_index: labels(prompt).indexOf("Yes") })).status).toBe(status);
      expect([pane.sent.length > 0, reads >= 3]).toEqual([open, true]);
    });
  } finally { spy.mockRestore(); }
});

test("answers agy questions and approvals, gating on idle shell and cursor movement during record lookup", async () => {
  const ask = recorded("agy-1.5.6-ask");
  for (const front of [undefined, ["agy"]] as const) {
    await withPane("agy", "blocked", ask, async (pane) => {
      if (front) pane.front = [...front];
      const prompt = (await card())!;
      expect([prompt.fallback, prompt.question]).toEqual([undefined, "Which file would you like to create?"]);
      expect(await answer(prompt.id, { option_index: 0 })).toEqual({ status: 200, code: undefined });
      expect(pane.sent).toEqual(["enter"]);
    });
  }

  const stale = `${ask.trimEnd().split("\n").slice(0, -1).join("\n")}\n${" ".repeat(20)}cat notes \u00b7 high\n`;
  await withPane("agy", "blocked", stale, async (pane) => {
    const live = (await card())!;
    expect(live.question).toBe("Which file would you like to create?");
    pane.front = ["-zsh"];
    expect([await card(), (await answer(live.id, { option_index: 0 })).status, pane.sent]).toEqual([null, 409, []]);
  });

  const short = recordedTurn("agy", "short-a1");
  await withPane("agy", "blocked", short.screen, async (pane) => {
    pane.front = ["-zsh"]; expect(await card()).toBeNull();
    pane.front = ["agy"]; const p = (await card())!;
    expect([p.kind, p.fallback]).toEqual(["approval", undefined]);
    pane.front = ["-zsh"]; expect([(await answer(p.id, { option_index: 0 })).status, pane.sent]).toEqual([409, []]);
    pane.front = ["agy"]; const again = (await card())!;
    expect([again.kind, await answer(again.id, { option_index: 0 }), pane.sent]).toEqual(["approval", { status: 200, code: undefined }, ["enter"]]);
  });

  const moved = short.screen.replace("> 1. Yes, run command", "  1. Yes, run command").replace("  2. Yes, and always allow in this", "> 2. Yes, and always allow in this");
  expect(moved).not.toBe(short.screen);
  let onLookup: (() => void) | null = null;
  const spy = spyOn(recordCards, "recordRequest").mockImplementation(async () => { onLookup?.(); return { id: "agy\0step-1", command: short.command! }; });
  try {
    await withPane("agy", "blocked", short.screen, async (pane) => {
      pane.front = ["agy"];
      const prompt = (await card())!;
      expect(prompt.body).toBe(short.command!);
      onLookup = () => { pane.screen = moved; };
      expect([(await answer(prompt.id, { option_index: 0 })).status, pane.sent]).toEqual([409, []]);
    });
  } finally { spy.mockRestore(); }
});

test.each([
  ["Copilot's waiting timer", "copilot", recorded("copilot-1.0.109-ask-32s"), recorded("copilot-1.0.109-ask-36s")],
  ["Copilot's animated logo", "copilot", recorded("copilot-1.0.109-trust-logo-a"), recorded("copilot-1.0.109-trust-logo-b")],
  ["Grok's status line", "grok", recorded("grok-1.0.77-ask"), recorded("grok-1.0.77-ask").replace("7.4s ⇣21.5k [stop]", "9.1s ⇣22.0k [stop]")],
])("keeps the card and takes its answer while %s redraws", async (_what, agent, before, after) => {
  expect(after).not.toBe(before);
  await withPane(agent, "blocked", before, async (pane) => {
    const prompt = (await card())!;
    pane.screen = after;
    expect((await card())!.id).toBe(prompt.id);
    expect(await answer(prompt.id, { option_index: labels(prompt).indexOf("Enter") })).toEqual({ status: 200, code: undefined });
    expect(pane.sent).toEqual(["enter"]);
  });
});

test.each([
  ["the question", "Which color?", "Which size?"],
  ["an option", "   blue", "   green"],
  ["a number that is no time", "Copilot v1.0.109", "Copilot v1.0.110"],
  ["the words of its waiting row", "○ Asking user Waiting for response", "○ Running shell Waiting for response"],
])("still refuses a Copilot answer when %s changed under the card", async (_what, from, to) => {
  const screen = recorded("copilot-1.0.109-ask-32s");
  expect(screen).toContain(from);
  await withPane("copilot", "blocked", screen, async (pane) => {
    const prompt = (await card())!;
    pane.screen = recorded("copilot-1.0.109-ask-36s").replace(from, to);
    expect([await answer(prompt.id, { option_index: labels(prompt).indexOf("Enter") }), pane.sent]).toEqual([{ status: 409, code: "prompt_changed" }, []]);
  });
});

const SWAPPED_MARKS: [string, [string, string], [string, string]][] = [
  ["a heavy rule", ["\u2503 \u2588 Delete", "\u2503 \u2591 Keep"], ["\u2503 \u2591 Delete", "\u2503 \u2588 Keep"]],
  ["a double frame", ["\u2551 \u2588 Delete \u2551", "\u2551 \u2591 Keep \u2551"], ["\u2551 \u2591 Delete \u2551", "\u2551 \u2588 Keep \u2551"]],
  ["a tree guide", ["\u251c \u2588 Delete", "\u2514 \u2591 Keep"], ["\u251c \u2591 Delete", "\u2514 \u2588 Keep"]],
  ["the row's end", ["Delete \u2588", "Keep \u2591"], ["Delete \u2591", "Keep \u2588"]],
  ["two glyphs", ["\u2588\u2588 Delete", "\u2591\u2591 Keep"], ["\u2591\u2591 Delete", "\u2588\u2588 Keep"]],
  ["a column rule", ["\u2588 \u2502 Delete", "\u2591 \u2502 Keep"], ["\u2591 \u2502 Delete", "\u2588 \u2502 Keep"]],
];
test.each([
  ...([["\u2591", "\u2588"], ["\u2591\u2591", "\u2588\u2588"], ["\u28c0", "\u28ff"]] as const).map(([h, f]) => ["copilot", `${h}/${f}`, [`${h} Delete`, `${f} Keep`], [`${f} Delete`, `${h} Keep`]] as const),
  ...(["maki", "kimi"] as const).map((agent) => [agent, "spinners", ["\u280b Delete", "\u280f Keep"], ["\u280f Delete", "\u280b Keep"]] as const),
  ...SWAPPED_MARKS.flatMap(([shape, before, after]) => ["copilot", "claude"].map((agent) => [agent, shape, before, after] as const)),
])("refuses %s's answer once a menu selection (%s) moved", async (agent, _shape, before, after) => {
  const menu = (rows: readonly [string, string]) => `Remove the staging database?\n\n${rows[0]}\n${rows[1]}\n\n\u2191/\u2193 to move \u00b7 enter to choose\n`;
  await withPane(agent, "blocked", menu(before), async (pane) => {
    const prompt = (await card())!;
    pane.screen = menu(after);
    expect(parseFallbackPrompt(agent, pane.screen).id).not.toBe(prompt.id);
    expect([await answer(prompt.id, { option_index: labels(prompt).indexOf("Enter") }), pane.sent]).toEqual([{ status: 409, code: "prompt_changed" }, []]);
  });
});

test("refuses key when screen changes or answer aborts before key, and reads drawing glyphs outside banner", async () => {
  const screen = recorded("copilot-1.0.109-ask-32s");
  const id = (opt: string) => parseFallbackPrompt("copilot", screen.replace("   blue", `   ${opt}`)).id;
  expect(id("./\u2588.txt")).not.toBe(id("./\u2591.txt"));
  expect(id("blue \u2588")).not.toBe(id("blue \u2591"));

  await withPane("copilot", "blocked", screen, async (pane) => {
    const prompt = (await card())!;
    let reads = 0;
    pane.onRead = () => { if (++reads === 2) pane.screen = screen.replace("Which color?", "Which size?"); };
    expect([await answer(prompt.id, { option_index: labels(prompt).indexOf("Enter") }), reads >= 2, pane.sent]).toEqual([{ status: 409, code: "prompt_changed" }, true, []]);
  });

  await withPane("copilot", "blocked", screen, async (pane) => {
    const prompt = (await card())!;
    const given = new AbortController(); let reads = 0;
    pane.onRead = () => { if (++reads === 2) given.abort(); };
    expect([await answer(prompt.id, { option_index: labels(prompt).indexOf("Enter") }, given.signal), pane.sent]).toEqual([{ status: 409, code: "prompt_changed" }, []]);
  });
});

test("stabilizes timers/spinners across Hermes, Muse, Maki, Kimi, Dsh, and Grok without masking real text changes", () => {
  for (const [agent, from, to] of [
    ["hermes", "\u2753 Which color?", "\u2753 Which size?"],
    ["muse", "Request user input Color", "Request user input Size"],
    ["maki", "bash> List directory contents", "bash> Remove directory contents"],
    ["kimi", "Using Shell (ls -la)", "Using Shell (rm -rf .)"],
    ["dsh-tui", "Checking with you", "Deleting for you"],
  ] as const) {
    const [before, after] = ["a", "b"].map((f) => recorded(`lab-${agent}-waiting-${f}`)) as [string, string];
    expect(after).not.toBe(before);
    expect(parseFallbackPrompt(agent, after).id).toBe(parseFallbackPrompt(agent, before).id);
    if (agent === "muse") expect(parseFallbackPrompt(agent, after.replace("\u25c7 Request", "\u25c6 Request")).id).toBe(parseFallbackPrompt(agent, before).id);
    expect(after.split(from).length).toBe(2);
    expect(parseFallbackPrompt(agent, after.replace(from, to)).id).not.toBe(parseFallbackPrompt(agent, before).id);
  }

  for (const [agent, row, second] of [
    ["maki", "\u280f bash> List directory contents", "\u280b read> Read notes.txt"],
    ["kimi", "\u280b Using Shell (ls -la)", "\u2819 Using ReadFile (notes.txt)"],
  ] as const) {
    const screen = recorded(`lab-${agent}-waiting-a`), line = screen.split("\n").find((l) => l.trimStart().startsWith(row))!;
    const twice = screen.replace(line, `${line}\n${line.replace(row, second)}`);
    const turned = twice.replace(row, `\u2839${row.slice(1)}`).replace(second, `\u283c${second.slice(1)}`);
    expect(turned).not.toBe(twice);
    expect(parseFallbackPrompt(agent, turned).id).toBe(parseFallbackPrompt(agent, twice).id);
  }

  const makiPad = recorded("lab-maki-waiting-a").replace("[BUILD]../scratch", "[BUILD]        /home/me/scratch");
  expect(makiPad).toContain("\u2807 [BUILD]        /home");
  expect(parseFallbackPrompt("maki", makiPad.replace("\u2807 [BUILD]", "\u2819 [BUILD]")).id).toBe(parseFallbackPrompt("maki", makiPad).id);

  for (const name of ["long-a1", "phone-a1"] as const) {
    const screen = recordedTurn("grok", name).screen, row = screen.split("\n").find((l) => l.includes("[↓][stop]"))!;
    const ticked = row.replace(/(\d+)s ⇣([\d.]+)k/u, (_a, s: string, t: string) => `${Number(s) + 3}s ⇣${(Number(t) + 0.4).toFixed(1)}k`).replace("0.0s", "0.3s");
    expect(ticked).not.toBe(row);
    expect(parseFallbackPrompt("grok", screen.replace(row, ticked)).id).toBe(parseFallbackPrompt("grok", screen).id);
    expect(parseFallbackPrompt("grok", screen.replace(row, row.replace("◆ Run", "◆ Remove"))).id).not.toBe(parseFallbackPrompt("grok", screen).id);
  }

  const muse = recordedTurn("muse", "long-a1").screen, mRow = muse.split("\n").find((l) => l.includes("· esc to interrupt)"))!;
  const mTicked = mRow.replace(/\((\d+)s · /u, (_a, s: string) => `(${Number(s) + 7}s · `).replace(/[◆◈◇]/u, "◇");
  expect(mTicked).not.toBe(mRow);
  expect(parseFallbackPrompt("muse", muse.replace(mRow, mTicked)).id).toBe(parseFallbackPrompt("muse", muse).id);
  expect(parseFallbackPrompt("muse", muse.replace(mRow, mRow.replace("Calling tools", "Deleting files"))).id).not.toBe(parseFallbackPrompt("muse", muse).id);

  const [hBefore, hAfter] = ["a", "b"].map((f) => recorded(`lab-hermes-waiting-${f}`)) as [string, string];
  const at = (time: string) => parseFallbackPrompt("hermes", hBefore.replace("( 57.9s", time)).id;
  expect([at("(  5.3s"), at("(  5.2s"), parseFallbackPrompt("hermes", hBefore.replace("\u2193 34 tok)", "\u2193 1.2K tok)")).id]).toEqual([at("( 57.9s"), at("( 57.9s"), at("( 57.9s")]);
  expect(parseFallbackPrompt("hermes", hAfter).id).toBe(parseFallbackPrompt("hermes", hBefore).id);
  expect(parseFallbackPrompt("hermes", hAfter.replace("\u2500 Use your tool for asking...", "\u2500 Delete the staging data...")).id).not.toBe(parseFallbackPrompt("hermes", hBefore).id);
  expect(parseFallbackPrompt("hermes", hAfter.replace("\u2624 gpt-6-luna \u2502", "\u2624 gpt-6-sol \u2502")).id).not.toBe(parseFallbackPrompt("hermes", hBefore).id);
});

test.each([
  ["copilot", "short-d", "No, and tell Copilot what to do differently (Esc to stop)", ["esc"]],
  ["letta", "short-d", "No, and tell Letta Code what to do differently", ["esc"]],
  ["grok", "short-d", "No, reject", ["text:4"]],
  ["grok", "phone-a1", "No, reject", ["text:3"]],
])("refuses %s's recorded approval (%s) from its card with the key that refuses", async (agent, name, refusal, keys) => {
  await withPane(agent, "blocked", recordedTurn(agent, name).screen, async (pane) => {
    const prompt = (await card())!;
    expect(labels(prompt)).toContain(refusal);
    expect(await answer(prompt.id, { option_index: labels(prompt).indexOf(refusal) })).toEqual({ status: 200, code: undefined });
    expect(pane.sent).toEqual(keys);
  });
});

test("scopes Grok's refusal row to the permission panel and detects pickers vs composers", async () => {
  const alike = recorded("grok-1.0.77-ask").replace("┃  Option A or option B?", "┃  ›  Run setup?").replace(/1 \(○\) Option A[^\n]*/u, "1 (●) Yes, proceed").replace(/2 \(○\) Option B[^\n]*/u, "2 (○) No, reject (type to add feedback)");
  expect([alike.includes("No, reject"), labels(parseFallbackPrompt("grok", alike))]).toEqual([true, ["Enter", "Esc"]]);

  const above = recordedTurn("grok", "phone-a1").screen.replace("  ┃\n  ┃  ›", "  ┃  2 (○) No, reject (type to add feedback)\n\n  ┃\n  ┃  ›");
  await withPane("grok", "blocked", above, async (pane) => {
    const prompt = (await card())!;
    expect([await answer(prompt.id, { option_index: labels(prompt).indexOf("No, reject") }), pane.sent]).toEqual([{ status: 200, code: undefined }, ["text:3"]]);
  });

  for (const [name, picker] of [
    ["devin-3000.12.43-trust", true], ["copilot-1.0.109-trust-logo-a", true], ["agy-1.5.6-trust", true],
    ["devin-3000.12.43-composer", false], ["copilot-1.0.109-composer", false], ["grok-1.0.77-composer", false],
  ] as const) expect(agentPickerOwnsScreen(recorded(name))).toBe(picker);

  for (const head of ["↑↓ sel", "↑↓ select ·", "↑↓ select · "]) {
    const lines = recorded("devin-3000.12.43-trust").split("\n"), at = lines.findIndex((l) => l.includes("↑↓ select")), hint = lines[at]!, cut = hint.indexOf(head) + head.length;
    lines.splice(at, 1, hint.slice(0, cut), hint.slice(cut));
    expect(agentPickerOwnsScreen(lines.join("\n"))).toBe(true);
  }
  expect(agentPickerOwnsScreen(recorded("devin-3000.12.43-trust").replace(/ ↑↓ select .*/, " up/down to move · en\nter to select"))).toBe(true);
});

test.each([
  ["agy", "blocked", "agy-1.5.20-trust", "/home/user/projects/new-app"],
  ["agy", "blocked", "agy-1.5.6-trust", "/home/user/scratch/agy"],
  ["devin", "idle", "devin-3000.12.43-trust", "~/scratch/devin"],
])("offers %s's folder trust as a trust card and trusts with Enter (%s, %s)", async (agent, status, name, folder) => {
  await withPane(agent, status, recorded(name), async (pane) => {
    const prompt = (await card())!;
    expect([prompt.fallback, prompt.own_text?.question, Object.values(prompt.own_text?.labels ?? {}), prompt.default_option_index, prompt.body?.split("\n")[0]])
      .toEqual([undefined, { key: "Trust this folder?" }, [{ key: "Trust this folder" }, { key: "Cancel (exit)" }], 0, folder]);
    expect([await answer(prompt.id, { option_index: 0 }), pane.sent]).toEqual([{ status: 200, code: undefined }, ["enter"]]);
    expect([await card(), (await answer(prompt.id, { option_index: 0 })).status, pane.sent]).toEqual([null, 409, ["enter"]]);
    pane.screen = ""; expect((await card())?.own_text?.question).not.toEqual({ key: "Trust this folder?" });
    pane.screen = recorded(name); expect((await card())?.own_text?.question).toEqual({ key: "Trust this folder?" });
  });
});

test("handles wrapped folder trust, shell-guarded trust, non-trust fallbacks, idle non-pickers, and Copilot boxed menus", async () => {
  for (const [agent, status, screen, folder] of [
    ["agy", "blocked", recorded("agy-1.5.20-trust").replace("contents of this project?", "contents of this\nproject?").replace("enter Confirm", "enter Con\n  firm").replace("/home/user/projects/new-app", "/home/user/My \nProject"), "/home/user/My\nProject"],
    ["devin", "idle", recorded("devin-3000.12.43-trust").replace("authors of this directory?", "authors of\n   this directory?").replace("↵ confirm ·", "↵ con\n firm ·").replace("\n ~/scratch/devin\n", "\n ~/My \n Project\n"), "~/My\nProject"],
  ] as const) {
    await withPane(agent, status, screen, async () => {
      const prompt = (await card())!;
      expect([prompt.own_text?.question, prompt.body?.startsWith(`${folder}\n`)]).toEqual([{ key: "Trust this folder?" }, true]);
    });
  }

  for (const [agent, name] of [["agy", "agy-1.5.20-trust"], ["devin", "devin-3000.12.43-trust"]] as const) {
    await withPane(agent, "blocked", recorded(name), async (pane) => {
      const live = (await card())!;
      pane.front = ["bash", "-il"];
      expect([await card(), (await answer(live.id, { option_index: 0 })).status, pane.sent]).toEqual([null, 409, []]);
    });
  }
  await withPane("devin", "idle", `${recorded("devin-3000.12.43-trust").trimEnd()}\nuser@host:~/scratch/devin$ \n`, async (pane) => {
    pane.front = ["bash"]; expect(await card()).toBeNull();
  });

  for (const screen of [recorded("agy-1.5.20-color-scheme"), recorded("agy-1.5.20-trust").replace("enter Confirm", "space Toggle")]) {
    await withPane("agy", "blocked", screen, async () => { expect((await card())!.fallback).toBe(true); });
  }
  for (const [agent, screen] of [["devin", recorded("devin-3000.12.43-composer")], ["claude", recorded("devin-3000.12.43-trust")]] as const) {
    await withPane(agent, "idle", screen, async () => { expect(await card()).toBeNull(); });
  }

  for (const [name, question, rows] of [
    ["copilot-1.0.109-run-command", "Do you want to run this command?", ["Yes", "No, and tell Copilot what to do differently (Esc to stop)"]],
    ["copilot-1.0.109-trust-logo-a", "Do you trust the files in this folder?", ["Yes", "Yes, and remember this folder for future sessions", "No (Esc)"]],
  ] as const) {
    await withPane("copilot", "blocked", recorded(name), async (pane) => {
      const prompt = (await card())!;
      expect([prompt.question, labels(prompt)]).toEqual([question, [...rows, "Enter", "Esc"]]);
      expect([await answer(prompt.id, { option_index: 0 }), pane.sent]).toEqual([{ status: 200, code: undefined }, ["text:1"]]);
    });
  }
});
