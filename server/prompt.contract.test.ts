import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeApprovals } from "./approvals/claude.ts";
import { ApprovalHub } from "./approvals/hub.ts";
import { createServer } from "./index.ts";
import { herdrRpc } from "./herdr/client.ts";
import { handlePromptRequest } from "./prompt.ts";
import { startFakePushService } from "./push.fake.ts";
import { withTestServer } from "./server-test-helpers.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-prompt-"));
let server: { port: number; stop: () => void };
const workspaces: string[] = [];

const rawScript = (body: string) =>
  `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");\n`
  + `const [out, spec] = process.argv.slice(2);\n`
  + `const cls = (lines) => process.stdout.write("\\u001b[2J\\u001b[H" + lines.join("\\r\\n"));\n`
  + `process.stdin.setRawMode(true); process.stdin.resume();\n${body}\nwriteFileSync(out, "");\n`;

const SCRIPTS = {
  "menu.js": rawScript(`
    const { head, rows, drift } = JSON.parse(spec); let c = 0;
    const draw = () => cls([...head, "", ...rows.map((r, i) => " " + (i === c ? "❯" : " ") + " " + r), "", " Enter to confirm · Esc to cancel"]);
    process.stdin.on("data", (ch) => { const d = ch.toString("utf8");
      if (/\\u001b[\\[O]B/.test(d)) c = Math.min(rows.length - 1, c + 1 + (drift ? 1 : 0));
      if (/\\u001b[\\[O]A/.test(d)) c = Math.max(0, c - 1);
      if (d.includes("\\r")) appendFileSync(out, rows[c] + "\\n");
      if (d.includes("~")) appendFileSync(out, "input drained\\n");
      draw();
    }); draw();`),
  "tick.js": rawScript(`
    const frames = ["✢", "✳", "✶", "✻", "✽"]; let tick = 0;
    const draw = () => cls([frames[tick % frames.length] + " Tempering… (" + (55 + tick) + "s · ↓ " + (10 + tick / 10).toFixed(1) + "k tokens)", "", "Which environment?", "", "  1. Staging", "  2. Production", "", "Enter a number, or Esc to cancel"]);
    process.stdin.on("data", (ch) => { const k = ch.toString("utf8"); if (k === "1" || k === "2") appendFileSync(out, (k === "1" ? "Staging" : "Production") + "\\n"); });
    setInterval(() => { tick += 1; draw(); }, 200); draw();`),
  "approval.js": rawScript(`
    const { head, rows, bare } = JSON.parse(spec); let c = 0;
    const draw = () => cls([...(bare ? [] : ["─".repeat(40)]), ...(head.length ? head : [" Bash command", "", "   pwd", ""]), " Do you want to proceed?", ...rows.map((r, i) => " " + (i === c ? "❯" : " ") + " " + (i + 1) + ". " + r), "", " Esc to cancel"]);
    process.stdin.on("data", (ch) => { const d = ch.toString("utf8");
      if (/\\u001b[\\[O]B/.test(d)) c = Math.min(rows.length - 1, c + 1);
      if (/\\u001b[\\[O]A/.test(d)) c = Math.max(0, c - 1);
      const digit = /^[1-9]$/.test(d) ? Number(d) - 1 : -1;
      if (digit >= 0 && digit < rows.length) appendFileSync(out, rows[digit] + "\\n");
      else if (d.includes("\\r")) appendFileSync(out, rows[c] + "\\n");
      draw();
    }); draw();`),
  "question.js": rawScript(`
    const { question, options } = JSON.parse(spec);
    cls(["☐ Color", "", question, "", ...options.map((l, i) => (i === 0 ? "❯ " : "  ") + (i + 1) + ". " + l), "  " + (options.length + 1) + ". Type something.", "─".repeat(28), "  " + (options.length + 2) + ". Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"]);
    process.stdin.on("data", (ch) => { const d = ch.toString("utf8"), k = d.replace(/~/g, "");
      if (k !== "") appendFileSync(out, JSON.stringify(k) + "\\n");
      if (d.includes("~")) appendFileSync(out, "input drained\\n");
    });`),
  "pi-menu.js": rawScript(`
    const { title, rows } = JSON.parse(spec); let c = 0;
    const draw = () => cls([...Array.from({ length: 10 }, (_, i) => "earlier line " + i), "", " " + title, "", ...rows.map((r, i) => (i === c ? " \\u2192 " : "   ") + r), "", " \\u2191\\u2193 navigate  enter select  escape/ctrl+c cancel", "\\u2500".repeat(40), "/tmp/app", "0.0%/215k (auto)                                   some-model \\u2022 medium"]);
    process.stdin.on("data", (ch) => { const d = ch.toString("utf8");
      if (/\\u001b\\[\\[?B/.test(d)) c = Math.min(rows.length - 1, c + 1);
      if (/\\u001b\\[\\[?A/.test(d)) c = Math.max(0, c - 1);
      if (d.includes("\\r")) appendFileSync(out, rows[c] + "\\n");
      draw();
    }); draw();`),
  "model.js": rawScript(`
    const { models, current, shown } = JSON.parse(spec); let c = current, from = 0, taken = null;
    const draw = () => {
      if (taken !== null) return void cls(["❯ /model", "  ⎿  Set model to " + taken + " for this session only", "", "─".repeat(60), "❯ ", "─".repeat(60), "  [" + taken + "] │ app git:(main)"]);
      if (c < from) from = c; if (c >= from + shown) from = c - shown + 1;
      const below = models.length - from - shown;
      const rows = models.slice(from, from + shown).map(([n, said], i) => {
        const r = from + i, mark = r === c ? "❯" : i === 0 && from > 0 ? "↑" : i === shown - 1 && below > 0 ? "↓" : " ";
        return "  " + mark + " " + (r + 1 + ".").padEnd(3) + " " + (n + (r === current ? " ✔" : "")).padEnd(21) + "  " + said;
      });
      cls(["❯ /model", "", "─".repeat(100), "  Select model", "  Switch between Claude models. Your pick becomes the default for new sessions.", "", ...rows, ...(below > 0 ? ["     … +" + below + " model" + (below === 1 ? "" : "s")] : []), "", "  ◐ Medium effort (default) ←/→ to adjust", "", "  Enter to set as default · s to use this session only · Esc to cancel"]);
    };
    process.stdin.on("data", (ch) => {
      if (taken !== null) return void appendFileSync(out, "stray: " + JSON.stringify(ch.toString("utf8")) + "\\n");
      for (const k of ch.toString("utf8").match(/\\u001b[\\[O][AB]|\\r|s/g) ?? []) {
        if (taken !== null) break;
        if (k.endsWith("B")) c = Math.min(models.length - 1, c + 1); else if (k.endsWith("A")) c = Math.max(0, c - 1);
        else { appendFileSync(out, (k === "s" ? "session: " : "default: ") + models[c][0] + "\\n"); taken = models[c][0]; }
      } draw();
    }); draw();`),
  "screens.js": rawScript(String.raw`
    const cfg = JSON.parse(readFileSync(spec, "utf8")); let frame = cfg.frames[0], swap = cfg.swap, c = 0;
    const rows = () => frame.lines.join("\n").match(/\{\d+\}/g).length;
    const draw = () => cls(frame.lines.map((l) => l.replace(/\{(\d+)\}/, (_, r) => Number(r) === c ? frame.mark : " ")));
    const later = () => { if (existsSync(out + ".go")) draw(); else setTimeout(later, 20); };
    process.stdin.on("data", (ch) => { const d = ch.toString("utf8");
      const k = /\u001b[\[O]B/.test(d) ? "down" : /\u001b[\[O]A/.test(d) ? "up" : d === "\r" ? "enter" : d === "\t" ? "tab" : "text:" + d;
      if (k === "down") c = Math.min(rows() - 1, c + 1); if (k === "up") c = Math.max(0, c - 1);
      if (swap && k.split(":")[0] === swap) { frame = cfg.frames[1]; swap = null; c = 0; }
      appendFileSync(out, k + "\n");
      if (cfg.hold) later(); else draw();
    }); draw();`),
  "codex-lists.js": rawScript(`
    const MODELS = [["GPT-6.1-Sol (default)", "Latest workhorse model."], ["GPT-6-Astra", "Frontier intelligence."], ["GPT-6-Luna", "Fast and affordable."]];
    const LEVELS = [["Low", "Lighter reasoning"], ["Medium (default)", "Everyday tasks"], ["High", "Complex problems"]];
    let model = null, c = 1, taken = null;
    const draw = () => {
      if (taken !== null) return void cls(["• Model changed to " + taken + " for this session only", "", "› Ask Codex to do anything"]);
      const rows = model === null ? MODELS : LEVELS, w = Math.max(...rows.map(([n], r) => n.length + (r === 1 ? 10 : 0)));
      cls(["  >_ OpenAI Codex (v0.160.1)", "", "  " + (model === null ? "Select Model and Effort" : "Select Reasoning Level for " + model), "", "", ...rows.map(([n, s], r) => (r === c ? "›" : " ") + " " + (r + 1) + ". " + (n + (r === 1 ? " (current)" : "")).padEnd(w) + "  " + s), "", model === null ? "  enter select · esc back" : "  enter default · s session · esc back"]);
    };
    process.stdin.on("data", (ch) => {
      if (taken !== null) return void appendFileSync(out, "stray: " + JSON.stringify(ch.toString("utf8")) + "\\n");
      for (const k of ch.toString("utf8").match(/\\u001b[\\[O][AB]|\\r|s/g) ?? []) {
        const rows = model === null ? MODELS : LEVELS;
        if (k.endsWith("B")) c = Math.min(rows.length - 1, c + 1); else if (k.endsWith("A")) c = Math.max(0, c - 1);
        else if (model === null) { if (k === "s") { appendFileSync(out, "ignored: s\\n"); continue; } model = MODELS[c][0].replace(" (default)", ""); appendFileSync(out, "opened: " + model + "\\n"); c = 1; }
        else { taken = model + " " + LEVELS[c][0]; appendFileSync(out, (k === "s" ? "session: " : "default: ") + taken + "\\n"); break; }
      } draw();
    }); draw();`),
};

interface Menu { pane: string; log: string }
type PromptCard = { id: string; kind: string; title: string; question: string; body: string | null; fallback?: true; options: { label: string }[] };
interface Frame { lines: string[]; mark: string }

const base = () => `http://localhost:${server.port}`;
const chosen = (target: Menu) => readFileSync(target.log, "utf8").split("\n").filter(Boolean);

async function poll<T>(ms: number, check: () => Promise<T | null | undefined> | T | null | undefined, label?: string): Promise<T | null> {
  for (const deadline = performance.now() + ms; performance.now() < deadline;) {
    const value = await check();
    if (value !== null && value !== undefined) return value;
    await Bun.sleep(50);
  }
  if (label) throw new Error(label);
  return null;
}

async function spawnMenu(opts: { label: string; script: string; agent?: string; state?: string; spec?: unknown; specFile?: boolean }): Promise<Menu> {
  const agent = opts.agent ?? "claude";
  const bin = join(root, agent);
  if (!existsSync(bin)) { copyFileSync(process.execPath, bin); chmodSync(bin, 0o755); }
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>(
    "workspace.create", { label: `ovis-test-prompt-${opts.label}`, cwd: root, focus: false },
  );
  workspaces.push(created.workspace.workspace_id);
  const log = join(root, `${opts.label}.log`);
  let specArg = "";
  if (opts.spec !== undefined) {
    if (opts.specFile) { const path = join(root, `${opts.label}.json`); writeFileSync(path, JSON.stringify(opts.spec)); specArg = ` '${path}'`; }
    else specArg = ` '${JSON.stringify(opts.spec)}'`;
  }
  await herdrRpc("pane.send_text", { pane_id: created.root_pane.pane_id, text: `exec '${bin}' '${join(root, opts.script)}' '${log}'${specArg}\n` });
  await poll(10_000, () => existsSync(log) ? true : null);
  expect(existsSync(log)).toBe(true);
  await herdrRpc("pane.report_agent", { pane_id: created.root_pane.pane_id, source: "manual", agent, state: opts.state ?? "blocked" });
  return { pane: created.root_pane.pane_id, log };
}

const menu = (label: string, head: string[], rows: string[], drift = false, script = "menu.js", extra: Record<string, unknown> = {}) =>
  spawnMenu({ label, script, spec: { head, rows, drift, ...extra } });
const confirmed = async (target: Menu) => (await poll(2_000, () => { const c = chosen(target); return c.length ? c : null; })) ?? [];
const shownPrompt = async (target: Menu): Promise<PromptCard | null> =>
  (await (await fetch(`${base()}/api/pane/prompt?pane_id=${encodeURIComponent(target.pane)}`)).json() as { prompt: PromptCard | null }).prompt;
const card = async (target: Menu): Promise<PromptCard> => (await poll(5_000, () => shownPrompt(target), "no card within 5s"))!;
const answer = (target: Menu, promptId: string, optionIndex: number) => fetch(`${base()}/api/pane/prompt/answer`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ pane_id: target.pane, prompt_id: promptId, option_index: optionIndex }),
});

async function choicesBeforeBarrier(target: Menu): Promise<string[]> {
  await herdrRpc("pane.send_text", { pane_id: target.pane, text: "~" });
  for (const deadline = performance.now() + 2_000; performance.now() < deadline;) {
    const entries = chosen(target), mark = entries.indexOf("input drained");
    if (mark !== -1) return entries.slice(0, mark);
    await Bun.sleep(10);
  }
  throw new Error(`Pane ${target.pane} did not acknowledge the input barrier`);
}

async function keys(target: Menu): Promise<string[]> {
  let seen = chosen(target);
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(100);
    const now = chosen(target);
    if (now.length === seen.length) return now;
    seen = now;
  }
  return seen;
}

let trust: Menu, guessed: Menu, drifting: Menu, ticking: Menu, twin: Menu;

beforeAll(async () => {
  server = createServer({ port: 0, stateDir: join(root, "push") });
  for (const [name, src] of Object.entries(SCRIPTS)) writeFileSync(join(root, name), src);
  trust = await menu("trust", [" Accessing workspace:", "", " Quick safety check: Is this a project you created or one you trust?"], ["No, exit", "Yes, I trust this folder"]);
  guessed = await menu("guessed", ["─".repeat(35), " Trust?"], ["Yes, trust and enable all hooks", "Yes, trust this folder", "No, exit"]);
  drifting = await menu("drifting", [" Accessing workspace:", "", " Quick safety check: Is this a project you created or one you trust?"], ["No, exit", "Yes, I trust this folder", "Yes, and enable its hooks"], true);
  ticking = await menu("ticking", [], [], false, "tick.js");
  twin = await menu("twin", [" Run the migration again?"], ["Yes, run it", "No, stop"]);
}, 30_000);

afterAll(async () => {
  server?.stop();
  for (const id of workspaces) await herdrRpc("workspace.close", { workspace_id: id }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

describe("answers to Claude's unnumbered menus", () => {
  it("moves the cursor to the row answered, then confirms it", async () => {
    const prompt = await card(trust);
    expect(prompt.options.map((o) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect([(await answer(trust, prompt.id, 1)).status, await confirmed(trust)]).toEqual([200, ["Yes, I trust this folder"]]);
  });

  it.each([
    ["row the card does not show", () => guessed, 2],
    ["cursor moved past the row meanwhile", () => drifting, undefined],
  ] as const)("confirms nothing when %s", async (_desc, getMenu, expectedLen) => {
    const target = getMenu(), prompt = await card(target);
    if (expectedLen !== undefined) expect(prompt.options).toHaveLength(expectedLen);
    expect([(await answer(target, prompt.id, 1)).status, await choicesBeforeBarrier(target)]).toEqual([409, []]);
  });

  it("refuses the id of a menu already answered once the same menu is asked again", async () => {
    const prompt = await card(twin);
    expect([(await answer(twin, prompt.id, 0)).status, await confirmed(twin)]).toEqual([200, ["Yes, run it"]]);
    const again = await card(twin);
    expect(again.options).toEqual(prompt.options);
    expect(again.id).not.toBe(prompt.id);
    expect([(await answer(twin, prompt.id, 0)).status, await choicesBeforeBarrier(twin)]).toEqual([409, ["Yes, run it"]]);
  });

  it("takes an answer to a fallback card whose screen only ticked since it was read", async () => {
    const prompt = await card(ticking);
    expect([prompt.fallback, prompt.options.map((o) => o.label)]).toEqual([true, ["Staging", "Production", "Enter", "Esc"]]);
    const later = await poll(4_000, async () => { const c = await card(ticking); return c.body !== prompt.body ? c : null; });
    expect(later!.body).not.toBe(prompt.body);
    expect(later!.id).toBe(prompt.id);
    expect([(await answer(ticking, prompt.id, 1)).status, await confirmed(ticking)]).toEqual([200, ["Production"]]);
  });
});

describe("answer buttons on a question's alert (#2916)", () => {
  it("carries the card's id and options, and its button's answer goes through as the card's would", async () => {
    const device = await startFakePushService();
    try {
      await withTestServer({ stateDir: join(root, "push-buttons"), machines: false, pushLoopbackHttp: true, alertTiming: { short: 0, long: 0, longTurn: 0 } }, async (h) => {
        expect((await h.fetch("/api/push/subscribe", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription: device.subscription, alerts: { input: true, done: "off" } }),
        })).status).toBe(204);
        const asked = await menu("push-buttons", [], ["Yes", "No"], false, "approval.js");
        const question = (push: (typeof device.received)[number]) => push.payload.pane_id === asked.pane && push.payload.prompt_id !== undefined;
        const alert = () => device.received.find(question);
        for (let i = 0; i < 20 && !alert(); i++) {
          await herdrRpc("pane.report_agent", { pane_id: asked.pane, source: "manual", agent: "claude", state: "idle" });
          await herdrRpc("pane.report_agent", { pane_id: asked.pane, source: "manual", agent: "claude", state: "blocked" });
          await device.waitFor(question, "the question's alert", 1_000).catch(() => undefined);
        }
        const payload = alert()!.payload, shown = await card(asked);
        expect([payload.prompt_id, shown.kind, payload.actions]).toEqual([shown.id, "approval", [{ option_index: 0, label: "Yes" }, { option_index: 1, label: "No" }]]);
        expect(payload.body).toContain("Do you want to proceed?");
        expect(payload.body).toContain("pwd");
        const response = await h.fetch("/api/pane/prompt/answer", {
          method: "POST", headers: { "content-type": "application/json", "x-herdr-machine": "1" },
          body: JSON.stringify({ pane_id: asked.pane, prompt_id: payload.prompt_id, option_index: payload.actions![1]!.option_index }),
        });
        expect([response.status, await confirmed(asked)]).toEqual([200, ["No"]]);
      });
    } finally { device.stop(); }
  }, 30_000);
});

describe("a Claude command approval its PermissionRequest hook holds", () => {
  const ROWS = ["Yes", "Yes, and always allow pwd in this project", "No"];
  const DASH = "╌".repeat(40);
  const BASH = [" Bash command", " Print the working folder", DASH, " pwd", DASH];
  const ALLOW = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
  let hooks: ApprovalHub;
  const holding: (() => void)[] = [];

  beforeAll(() => { hooks = new ApprovalHub(join(root, "approval hooks"), [claudeApprovals], { onHeld: () => holding.shift()?.() }); });
  afterAll(() => hooks.stop());

  function launched(target: Menu): { command: string; args: string[] } {
    const args = hooks.launchArgs("claude", target.pane, undefined, "2.1.330")!;
    return (JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")) as { hooks: { PermissionRequest: { hooks: { command: string; args: string[] }[] }[] } }).hooks.PermissionRequest[0]!.hooks[0]!;
  }
  async function asksTool(target: Menu | { command: string; args: string[] }, toolName: string, toolInput: Record<string, unknown>) {
    const hook = "pane" in target ? launched(target) : target;
    const held = new Promise<void>((resolve) => holding.push(resolve));
    const relay = Bun.spawn([hook.command, ...hook.args], {
      stdin: new Blob([JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: toolName, tool_input: toolInput })]), stdout: "pipe",
    });
    await held;
    return { answer: async () => JSON.parse(await new Response(relay.stdout).text()) as unknown };
  }
  const asks = (target: Menu | { command: string; args: string[] }, command: string, description?: string) => asksTool(target, "Bash", { command, description });
  const route = async (path: string, init?: RequestInit) => { const url = new URL(path, "http://localhost"); return (await handlePromptRequest(new Request(url, init), url, { approvals: hooks }))!; };
  const read = async (target: Menu) => (await poll(5_000, async () =>
    (await (await route(`/api/pane/prompt?pane_id=${encodeURIComponent(target.pane)}`)).json() as { prompt: { id: string; title: string; body: string | null } | null }).prompt, "no card within 5s"))!;
  const post = (target: Menu, promptId: string, optionIndex: number) => route("/api/pane/prompt/answer", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pane_id: target.pane, prompt_id: promptId, option_index: optionIndex }),
  });

  it("answers only the held request its card showed, with no key, and a card read on the screen alone with keys", async () => {
    const asked = await menu("hooked", BASH, ROWS, false, "approval.js");
    const relay = await asks(asked, "pwd");
    const bound = await read(asked);
    expect(bound.body).toBe("pwd");
    const [screenId, heldId] = bound.id.split(".");
    expect(heldId).toMatch(/^[0-9a-f]{16}$/);
    expect([(await post(asked, `${screenId}.${"0".repeat(16)}`, 0)).status, (await post(asked, bound.id, 0)).status, await relay.answer(), (await post(asked, bound.id, 0)).status])
      .toEqual([409, 200, ALLOW, 409]);
    const plain = await read(asked);
    expect([plain.id.includes("."), plain.body, (await post(asked, plain.id, 2)).status, await confirmed(asked)]).toEqual([false, "Print the working folder\npwd", 200, ["No"]]);
  }, 30_000);

  it("builds the card of a dialog that says the command requires approval from the held request", async () => {
    const command = "find /usr/share/doc -maxdepth 2 -type f -name *.gz -newer /etc/hostname -size +1k";
    const marked = await menu("hooked-marked", [
      " Bash command", ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below', " List the newest docs",
      DASH, " │ find /usr/share/doc -maxdepth 2 -type f", " │ -name *.gz -newer /etc/hostname -size +1k", DASH, " This command requires approval", "",
    ], ROWS, false, "approval.js");
    const relay = await asks(marked, command, "List the newest docs");
    const c = await read(marked);
    expect([c.id.includes("."), c.title, c.body]).toEqual([true, "Bash command", `List the newest docs\n${command}`]);
    expect([(await post(marked, c.id, 0)).status, await relay.answer(), chosen(marked)]).toEqual([200, ALLOW, []]);
  }, 30_000);

  it("builds the card from the held request while the dialog's command is off the screen, and sends none of its other options as keys", async () => {
    const tall = await menu("hooked-tall", [" │ cat <<EOF > notes.txt", " │ line 2", " │ EOF", DASH], ROWS, false, "approval.js", { bare: true });
    const relay = await asks(tall, "cat <<EOF > notes.txt\nline 2\nEOF");
    const c = await read(tall);
    expect([c.id.includes("."), c.body]).toEqual([true, "cat <<EOF > notes.txt\nline 2\nEOF"]);
    expect([(await post(tall, c.id, 1)).status, (await post(tall, c.id, 0)).status, await relay.answer(), chosen(tall)]).toEqual([409, 200, ALLOW, []]);
  }, 30_000);

  it("takes another option of a card built on a held request as keys, its dialog being that request's command", async () => {
    const whole = await menu("hooked-whole", BASH, ROWS, false, "approval.js");
    const relay = await asks(whole, "pwd");
    const c = await read(whole);
    expect([c.id.includes("."), (await post(whole, c.id, 1)).status, await confirmed(whole)]).toEqual([true, 200, [ROWS[1]!]]);
    hooks.forget(whole.pane);
    expect(await relay.answer()).toEqual({});
  }, 30_000);

  it("binds no card to a dialog whose command only starts as the held one's, or that is not a Bash command's", async () => {
    for (const [label, panel] of [
      ["hooked-longer", [" Bash command", " Print the working folder", DASH, " pwd; touch extra.txt", DASH]],
      ["hooked-file", [" Create file", " notes.md", DASH, " pwd", DASH]],
    ] as const) {
      const dialog = await menu(label, [...panel], ROWS, false, "approval.js");
      const held = await asks(dialog, "pwd");
      const c = await read(dialog);
      expect(c.id, label).not.toContain(".");
      expect(c.body, label).not.toBe("pwd");
      expect([(await post(dialog, c.id, 0)).status, await confirmed(dialog)], label).toEqual([200, ["Yes"]]);
      hooks.forget(dialog.pane);
      expect(await held.answer(), label).toEqual({});
    }
  }, 30_000);

  it("answers Claude's one question its hook holds as that request's input, with no key", async () => {
    const asked = await menu("hooked-question", [], [], false, "question.js", { question: "Which color?", options: ["Red", "Blue"] });
    const hook = launched(asked), before = await read(asked);
    expect(before.id).not.toContain(".");
    const input = { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Red", description: "Choose red" }, { label: "Blue", description: "Choose blue" }], multiSelect: false }] };
    const relay = await asksTool(hook, "AskUserQuestion", input);
    const c = await read(asked);
    expect([c.id.startsWith(`${before.id}.`), (await post(asked, c.id, 1)).status]).toEqual([true, 200]);
    expect(await relay.answer()).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...input, answers: { "Which color?": "Blue" } } } } });
    expect(await choicesBeforeBarrier(asked)).toEqual([]);
  }, 30_000);

  it("lets a card read before the hook's request came settle nothing of it, and gives the page the held request's card under another id", async () => {
    const early = await menu("hooked-early", BASH, ROWS, false, "approval.js");
    const hook = launched(early), before = await read(early);
    expect(before.id).not.toContain(".");
    const held = await asks(hook, "pwd");
    const after = await read(early);
    expect([after.id !== before.id, after.id.startsWith(`${before.id}.`), (await post(early, before.id, 0)).status, await confirmed(early)]).toEqual([true, true, 200, ["Yes"]]);
    hooks.forget(early.pane);
    expect(await held.answer()).toEqual({});
  }, 30_000);
});

describe("answers to pi's dialogs", () => {
  let select: Menu, confirm: Menu;
  beforeAll(async () => {
    select = await spawnMenu({ label: "pi-select", agent: "pi", state: "idle", script: "pi-menu.js", spec: { title: "Allow dangerous command?", rows: ["Allow once", "Always allow", "Block"] } });
    confirm = await spawnMenu({ label: "pi-confirm", agent: "pi", state: "idle", script: "pi-menu.js", spec: { title: "Clear session?", rows: ["Yes", "No"] } });
  }, 30_000);

  it.each([
    ["select", () => select, "Allow dangerous command?", ["Allow once", "Always allow", "Block"], 2, "Block"],
    ["confirm", () => confirm, undefined, ["Yes", "No"], 1, "No"],
  ] as const)("offers and answers pi's %s dialog while idle", async (_kind, getMenu, q, opts, idx, expected) => {
    const target = getMenu(), prompt = await card(target);
    if (q) expect(prompt.question).toBe(q);
    expect(prompt.options.map((o) => o.label)).toEqual([...opts]);
    expect([(await answer(target, prompt.id, idx)).status, await confirmed(target)]).toEqual([200, [expected]]);
  });
});

describe("picks from Claude Code's model list", () => {
  const MODELS: [name: string, said: string][] = [
    ["Default (recommended)", "Fable 5.1"], ["Opus 5.5", "For complex work and everyday tasks"], ["Fable 5.1", "For your toughest challenges"],
    ["Sonnet 5.5", "Most efficient for simpler tasks"], ["Haiku 4.5", "Fastest for quick answers"], ["Sonnet 5", "Efficient for routine tasks"], ["Opus 5", "Best for everyday, complex tasks"],
  ];
  let models: Menu;
  beforeAll(async () => { models = await spawnMenu({ label: "claude-model", agent: "claude", state: "idle", script: "model.js", spec: { models: MODELS, current: 1, shown: 5 } }); }, 30_000);

  it("offers the rows drawn while herdr reports the pane idle, and takes the tapped one for this session", async () => {
    const prompt = await card(models);
    expect([prompt.question, prompt.options.map((o) => o.label)]).toEqual(["Select model for this session (currently Opus 5.5). 2 more models are listed in the terminal.", MODELS.slice(0, 5).map(([n]) => n)]);
    expect([(await answer(models, prompt.id, 4)).status, await confirmed(models)]).toEqual([200, ["session: Haiku 4.5"]]);
    expect(await poll(5_000, async () => (await shownPrompt(models)) === null ? true : null)).toBe(true);
    expect(chosen(models)).toEqual(["session: Haiku 4.5"]);
  });
});

describe("an answer whose menu changes under it", () => {
  const continueMenu = (title: string, rows: string[]): Frame => ({
    mark: "›", lines: [title, "", ...rows.map((row, index) => `{${index}} ${index + 1}. ${row}`), "", "Press enter to continue"],
  });
  const resume = continueMenu("Conversation interrupted", ["Resume the task", "Start over", "Quit"]);
  const cleanup = continueMenu("Branch cleanup", ["Keep the branch", "Delete the branch", "Quit"]);
  const permission: Frame = { mark: "❯", lines: ["╭─ Permission ────────────╮", "│ Allow tool: bash", "│ rm -rf build", "│{0} Approve", "│{1} Deny", "╰─────────────────────────╯"] };
  let steady: Menu, replaced: Menu, ended: Menu, denied: Menu;

  beforeAll(async () => {
    const mk = (label: string, agent: string, spec: { frames: Frame[]; swap?: string; hold?: boolean }) => spawnMenu({ label, agent, script: "screens.js", spec, specFile: true });
    steady = await mk("codex-steady", "codex", { frames: [resume] });
    replaced = await mk("codex-replaced", "codex", { frames: [resume, cleanup], swap: "down" });
    ended = await mk("codex-ended", "codex", { frames: [resume], hold: true });
    denied = await mk("omp-denied", "omp", { frames: [permission] });
  }, 60_000);

  it.each([
    ["Codex menu", () => steady, ["Resume the task", "Start over", "Quit"], 2, ["down", "down", "enter"]],
    ["omp permission", () => denied, ["Approve", "Deny"], 1, ["down", "enter"]],
  ] as const)("moves to the chosen row of %s and confirms it", async (_kind, getMenu, opts, idx, expectedKeys) => {
    const target = getMenu(), prompt = await card(target);
    expect(prompt.options.map((o) => o.label)).toEqual([...opts]);
    expect([(await answer(target, prompt.id, idx)).status, await keys(target)]).toEqual([200, [...expectedKeys]]);
  });

  it("presses no Enter into the menu that took a Codex menu's place under its move", async () => {
    const prompt = await card(replaced);
    const response = await answer(replaced, prompt.id, 1);
    expect([response.status, ((await response.json()) as { error: { code: string } }).error.code]).toEqual([409, "prompt_changed"]);
    expect([await keys(replaced), (await card(replaced)).options.map((o) => o.label)]).toEqual([["down"], ["Keep the branch", "Delete the branch", "Quit"]]);
  });

  it("presses no Enter once herdr reports the agent back at work under its move", async () => {
    const prompt = await card(ended);
    const socket = new WebSocket(`ws://localhost:${server.port}/ws`);
    const working = new Promise<void>((resolve) => socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as { type?: string; pane_id?: string; agent_status?: string };
      if (msg.type === "pane-status" && msg.pane_id === ended.pane && msg.agent_status === "working") resolve();
    }));
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    try {
      const response = answer(ended, prompt.id, 1);
      await poll(2_000, () => chosen(ended).includes("down") ? true : null);
      const waiting = performance.now();
      expect(chosen(ended)).toEqual(["down"]);
      await herdrRpc("pane.report_agent", { pane_id: ended.pane, source: "manual", agent: "codex", state: "working" });
      await working;
      await herdrRpc("pane.report_agent", { pane_id: ended.pane, source: "manual", agent: "codex", state: "blocked" });
      expect(performance.now() - waiting).toBeLessThan(600);
      writeFileSync(`${ended.log}.go`, "");
      expect([(await response).status, await keys(ended)]).toEqual([409, ["down"]]);
    } finally { socket.close(); }
  });
});

describe("picks from Codex's model lists", () => {
  let lists: Menu;
  beforeAll(async () => { lists = await spawnMenu({ label: "codex-model", agent: "codex", state: "idle", script: "codex-lists.js" }); }, 30_000);

  it("opens a model's levels with Enter, then takes a level with s and never with the Enter that saves a default", async () => {
    const models = await card(lists);
    expect([models.question, models.options.map((o) => o.label)]).toEqual(["Select model for this session (currently GPT-6-Astra)", ["GPT-6.1-Sol (default)", "GPT-6-Astra", "GPT-6-Luna"]]);
    expect((await answer(lists, models.id, 2)).status).toBe(200);
    const levels = await poll(5_000, async () => { const p = await shownPrompt(lists); return p && p.id !== models.id ? p : null; });
    expect([levels!.question, levels!.options.map((o) => o.label)]).toEqual(["Select reasoning level for GPT-6-Luna for this session (currently Medium)", ["Low", "Medium (default)", "High"]]);
    expect([(await answer(lists, levels!.id, 2)).status, await confirmed(lists)]).toEqual([200, expect.arrayContaining(["session: GPT-6-Luna High"])]);
    expect(await poll(5_000, async () => (await shownPrompt(lists)) === null ? true : null)).toBe(true);
    expect(chosen(lists)).toEqual(["opened: GPT-6-Luna", "session: GPT-6-Luna High"]);
  });
});
