import { describe, expect, test } from "bun:test";
import { testTerminal, type TestTerminal } from "./ghostty/testTerminal.test-support.ts";
import { FrameGate } from "./inputRow.ts";
import { createSecretScreen } from "./secretScreen.ts";

const parse = (term: TestTerminal, data: string): Promise<void> => new Promise((resolve) => term.write(data, resolve));
const SETUP = "\x1b[?1049h\x1b[?7l";
const frame = (cols: number, rows: string[], [row, col]: [number, number]): string =>
  `\x1b[?2026h\x1b[?25l${rows.map((text, i) => `\x1b[${i + 1};1H${text.padEnd(cols)}`).join("")}\x1b[${row + 1};${col + 1}H\x1b[?25h\x1b[?2026l`;
const GIT = "Password for 'https://alice@github.com':";
const SUDO = "[sudo] password for alice:";

interface ScreenEnv {
  term: TestTerminal;
  screen: ReturnType<typeof createSecretScreen>;
  draw: (rows: string[], cursor: [number, number], opts?: { cols?: number; prefix?: string; pane?: string; settled?: boolean | "reflow" }) => Promise<string | null>;
  write: (bytes: string, pane?: string) => Promise<string | null>;
}

async function withScreen(
  opts: { cols?: number; rows?: number; scrollback?: number; attached?: boolean; knownCursor?: boolean },
  fn: (env: ScreenEnv) => Promise<void>,
): Promise<void> {
  const cols = opts.cols ?? 80;
  const term = await testTerminal({ cols, rows: opts.rows ?? 10, scrollback: opts.scrollback ?? 0 });
  if (opts.attached !== false) await parse(term, SETUP);
  const screen = createSecretScreen(term, () => opts.knownCursor ?? true);
  try {
    await fn({
      term, screen,
      draw: async (rows, cursor, o = {}) => {
        await parse(term, (o.prefix ?? "") + frame(o.cols ?? term.cols, rows, cursor));
        return screen.read(o.pane ?? "a", o.settled);
      },
      write: async (bytes, pane = "a") => { await parse(term, bytes); return screen.read(pane); },
    });
  } finally { term.dispose(); }
}

async function withGated(
  opts: { attached?: boolean; geom?: boolean; dismiss: (gate: FrameGate, stamp: ReturnType<FrameGate["enqueue"]>) => boolean | "reflow" },
  fn: (ctx: { gate: FrameGate; output: (bytes: string) => Promise<string | null> }) => Promise<void>,
): Promise<void> {
  await withScreen({ attached: opts.attached ?? true }, async ({ term, screen }) => {
    const gate = new FrameGate(), geom = opts.geom ?? true;
    const output = async (bytes: string) => {
      const stamp = gate.enqueue(bytes, geom);
      await parse(term, bytes);
      gate.settle(stamp, geom);
      return screen.read("a", opts.dismiss(gate, stamp));
    };
    await fn({ gate, output });
  });
}

describe("read off libghostty's screen", () => {
  test("sudo's pwfeedback stars leave it asking until the cursor leaves its line", () =>
    withScreen({}, async ({ draw }) => {
      expect(await draw(["$ sudo true", `${SUDO} `, ""], [1, 27])).toBe(SUDO);
      expect(await draw(["$ sudo true", `${SUDO} ***`, ""], [1, 30])).toBe(SUDO);
      expect(await draw(["$ sudo true", `${SUDO} ***`, ""], [2, 0])).toBeNull();
    }));

  test("a prompt asks while the cursor is on its line, and is answered once the cursor has left it", () =>
    withScreen({}, async ({ draw }) => {
      expect(await draw(["$ git push", `${GIT} `, "", ""], [1, 41])).toBe(GIT);
      expect(await draw(["$ git push", `${GIT} `, "", ""], [2, 0])).toBeNull();
      expect(await draw(["$ git push", `${GIT} `, `${GIT} `, ""], [2, 41])).toBe(GIT);
      expect(await draw(["a", "b", "c", "d", "e", "f", "g", "h", "$ git push", `${GIT} `], [9, 41])).toBe(GIT);
      expect(await draw(["b", "c", "d", "e", "f", "g", "h", "$ git push", `${GIT} `, ""], [9, 0])).toBeNull();
    }));

  test("an unsettled redraw can reveal a prompt but cannot dismiss it, and mirrored prompts wait for settled screens", async () => {
    await withScreen({}, async ({ draw, screen }) => {
      expect(await draw([GIT], [0, GIT.length], { settled: false })).toBe(GIT);
      expect(await draw(["", ""], [0, 0], { settled: false })).toBe(GIT);
      expect(await draw([GIT, ""], [1, 0], { settled: false })).toBe(GIT);
      expect(screen.read("a")).toBeNull();
    });
    await withScreen({ knownCursor: false }, async ({ draw, screen }) => {
      expect(await draw([GIT, ""], [1, 0], { settled: false })).toBe(GIT);
      expect(await draw(["", ""], [0, 0], { settled: false })).toBe(GIT);
      expect(screen.read("a")).toBeNull();
    });
  });

  test("a split core history paint keeps an unanswered prompt, but unframed live output can dismiss it", () =>
    withGated({ attached: false, dismiss: (g, s) => g.canDismissPrompt(s, "core") }, async ({ gate, output }) => {
      expect(await output("Password:")).toBe("Password:");
      gate.reset();
      expect(await output("\x1b[?1049l\x1b[3J\x1b[H\x1b[2J\x18\x1b[!p\x1b[?2026lold history\r\n")).toBe("Password:");
      expect(await output("\x1b[H\x1b[2JPassword:\x1b[?9001l")).toBe("Password:");
      expect(await output("\x1b[?2026h\r\nDone")).toBeNull();
    }));

  test("a resize reflow cannot dismiss a prompt unless the program printed past it", async () => {
    await withGated({ dismiss: (g, s) => g.canDismissPrompt(s, "terminal") }, async ({ gate, output }) => {
      expect(await output(frame(80, [GIT], [0, GIT.length]))).toBe(GIT);
      gate.resized(); gate.reflowed();
      expect(await output("\x1b[H\x1b[2J")).toBe(GIT);
      expect(await output(frame(80, ["", ""], [0, 0]))).toBe(GIT);
      expect(await output(frame(80, ["Done", ""], [1, 0]))).toBeNull();
    });
    await withGated({ dismiss: (g, s) => g.canDismissPrompt(s, "terminal") || (g.reflowing && "reflow") }, async ({ gate, output }) => {
      const reflow = (rows: string[], cursor: [number, number]) => { gate.resized(); gate.reflowed(); return output(frame(80, rows, cursor)); };
      expect(await output(frame(80, [GIT, ""], [0, GIT.length]))).toBe(GIT);
      expect(await reflow([GIT, "", ""], [1, 0])).toBe(GIT);
      expect(await reflow(["", "", ""], [0, 0])).toBe(GIT);
      expect(await reflow([GIT, "Cancelled>", ""], [1, 10])).toBeNull();
      expect(await output(frame(80, [`${SUDO} ***`, ""], [0, 30]))).toBe(SUDO);
      expect(await reflow([`${SUDO} ***`, "Cancelled>", ""], [1, 10])).toBeNull();
    });
  });

  test("plain shell and demo output can dismiss prompts before grid agreement or after resize", async () => {
    await withGated({ attached: false, geom: false, dismiss: (g, s) => g.canDismissPrompt(s, "terminal") }, async ({ output }) => {
      expect(await output("\r\nPassword:")).toBe("Password:");
      expect(await output("\r\n\x1b[38;5;214mrelease\x1b[0m $ ")).toBeNull();
    });
    await withGated({ attached: false, dismiss: (g, s) => g.canDismissPrompt(s, "demo") }, async ({ gate, output }) => {
      expect(await output(frame(80, [GIT], [0, GIT.length]))).toBe(GIT);
      gate.resized();
      expect(await output("\x1b[?2026h\x1b[H\x1b[2J")).toBe(GIT);
      expect(await output(`${GIT}\x1b[?2026l`)).toBe(GIT);
      gate.resized();
      expect(await output("\r\nrelease $ ")).toBeNull();
    });
  });

  test("a prompt printed with its line break asks, and pane state is isolated per pane id", async () => {
    await withScreen({}, async ({ draw }) => {
      expect(await draw(["$ ./setup.sh", "Password:", "", ""], [2, 0])).toBe("Password:");
      expect(await draw(["$ ./setup.sh", "Password:", "", ""], [2, 0])).toBe("Password:");
    });
    await withScreen({}, async ({ term, draw }) => {
      expect(await draw(["$ ./setup.sh", "Password: ", "", ""], [1, 10])).toBe("Password:");
      term.reset();
      expect(await draw(["$ ./setup.sh", "Password:", "", ""], [2, 0], { prefix: SETUP, pane: "b" })).toBe("Password:");
    });
  });

  test("an answered prompt stays answered across redraws, resizes, scroll-offs and line edits above it", async () => {
    await withScreen({}, async ({ term, draw }) => {
      expect(await draw(["$ git push", `${GIT} `, "", ""], [1, 41], { prefix: SETUP })).toBe(GIT);
      expect(await draw(["$ git push", `${GIT} `, "", ""], [2, 0])).toBeNull();
      await parse(term, "\x1bc");
      expect(await draw(["$ git push", `${GIT} `, "", ""], [2, 0], { prefix: SETUP })).toBeNull();
      expect(await draw(["$ git push", `${GIT} `, "", ""], [2, 0], { prefix: SETUP })).toBeNull();
    });
    await withScreen({}, async ({ term, draw }) => {
      const cmd = "alice@laptop:~/work/some-project (main)$ git push";
      expect(await draw([cmd, "Password: ", "", ""], [1, 10])).toBe("Password:");
      expect(await draw([cmd, "Password: ", "", ""], [2, 0])).toBeNull();
      term.resize(40, 10);
      expect(await draw([cmd.slice(0, 40), cmd.slice(40), "Password: ", "", ""], [3, 0])).toBeNull();
    });
    await withScreen({ rows: 2 }, async ({ draw }) => {
      expect(await draw(["$ sudo true", "Password: "], [1, 10])).toBe("Password:");
      expect(await draw(["Password: ", ""], [1, 0])).toBeNull();
    });
    await withScreen({ rows: 3 }, async ({ draw }) => {
      expect(await draw(["Password: ", "Password: ", "Password: "], [2, 10])).toBe("Password:");
      expect(await draw(["Password: ", "Password: ", ""], [2, 0])).toBeNull();
    });
    await withScreen({}, async ({ draw }) => {
      expect(await draw(["[0] 0:bash*                                                  12:34", "$ git push", `${GIT} `, ""], [2, 41])).toBe(GIT);
      expect(await draw(["[0] 0:bash*                                                  12:34", "$ git push", `${GIT} `, ""], [3, 0])).toBeNull();
      expect(await draw(["[0] 0:bash*                                                  12:35", "$ git push", `${GIT} `, ""], [3, 0])).toBeNull();
    });
  });

  test("distinguishes repeated prompts printed below answered ones, except two-row wrapped redraws", async () => {
    await withScreen({}, async ({ draw }) => {
      expect(await draw(["$ ./ask", "Password: ", "", "", ""], [1, 10])).toBe("Password:");
      expect(await draw(["$ ./ask", "Password: ", "Password:", "", ""], [3, 0])).toBe("Password:");
      expect(await draw(["$ ./ask", "Password: ", "Password:", "", ""], [3, 0])).toBe("Password:");
    });
    await withScreen({}, async ({ draw }) => {
      expect(await draw(["$ ./ask", "Password: ", "", "", "", ""], [1, 10])).toBe("Password:");
      expect(await draw(["$ ./ask", "Password: ", "Password: ", "", "", ""], [2, 10])).toBe("Password:");
      expect(await draw(["$ ./ask", "Password: ", "Password: ", "", "", ""], [3, 0])).toBeNull();
      expect(await draw(["$ ./ask", "Password: ", "Password: ", "Password:", "", ""], [4, 0])).toBe("Password:");
    });
    await withScreen({ cols: 30 }, async ({ draw }) => {
      const [first, second] = [GIT.slice(0, 30), GIT.slice(30)];
      expect(await draw(["$ git push", first, `${second} `, "", "", "", ""], [2, 11])).toBe(GIT);
      expect(await draw(["$ git push", first, `${second} `, "", "", "", ""], [3, 0])).toBeNull();
      expect(await draw(["$ git push", first, `${second} `, first, second, "", ""], [5, 0])).toBeNull();
    });
    await withScreen({}, async ({ draw }) => {
      expect(await draw(["$ ./ask", "Password: ", "", "", ""], [1, 10])).toBe("Password:");
      expect(await draw(["$ ./ask", "Password: ", "", "", ""], [2, 0])).toBeNull();
      expect(await draw(["$ ./ask", "Password: ", "Wrong.", "", ""], [3, 0])).toBeNull();
      expect(await draw(["$ ./ask", "Password: ", "Wrong.", "Password:", ""], [4, 0])).toBe("Password:");
    });
  });

  test("a row is read at the pane's current width after narrowing", async () => {
    const listing = ["-rw-r--r-- 1 alice alice  48213 Nov 11 10:02 quarterly-report-final.pdf", "-rw-r--r-- 1 alice alice   1178 Nov 11 10:02 notes-from-the-planning-call.txt"];
    await withScreen({ rows: 8 }, async ({ term, draw }) => {
      expect(await draw(["$ ls -l", "total 56", ...listing, "$ cd work", "$ git status -s", "$ "], [6, 2])).toBeNull();
      term.resize(40, 8);
      const narrow = [listing[0]!.slice(0, 40), listing[0]!.slice(40), listing[1]!.slice(0, 40), listing[1]!.slice(40)];
      expect(await draw([...narrow, "$ cd work", "$ git status -s", "$ sudo true", `${SUDO} `], [7, 27])).toBe(SUDO);
      expect(await draw([...narrow.slice(1), "$ cd work", "$ git status -s", "$ sudo true", `${SUDO} `, ""], [7, 0])).toBeNull();
    });
    await withScreen({ rows: 6 }, async ({ term, draw }) => {
      expect(await draw(["$ git push", `${GIT} `], [1, 41])).toBe(GIT);
      term.resize(30, 6);
      expect(await draw(["$ git push", GIT.slice(0, 30), `${GIT.slice(30)} `], [2, 11])).toBe(GIT);
    });
  });

  test("raw program byte streams: top-clipped lines, wrapped prompts, erased wraps, 132-col mode and unknown cursor", async () => {
    await withScreen({ cols: 40, rows: 8, scrollback: 2000, attached: false }, async ({ write }) => {
      expect(await write(`$ cat notes\r\nremote: ${"x".repeat(267)}\r\n$ sudo -k true\r\n${SUDO} `)).toBe(SUDO);
      expect(await write("\r\n")).toBeNull();
    });
    await withScreen({ cols: 30, attached: false }, async ({ write }) => {
      expect(await write(`$ git push\r\n${GIT} `)).toBe(GIT);
      expect(await write("\n")).toBeNull();
    });
    await withScreen({ cols: 40, attached: false }, async ({ write }) => {
      expect(await write(`$ git push\r\n${GIT} `)).toBe(GIT);
      expect(await write("\r\n")).toBeNull();
    });
    await withScreen({ cols: 9, attached: false }, async ({ write }) => {
      expect(await write("Password: ")).toBe("Password:");
      expect(await write("\r\x1b[K")).toBeNull();
    });
    await withScreen({ cols: 20, attached: false }, async ({ write }) => {
      expect(await write(`${"x".repeat(20)}more\r\x1b[2KPassword: `)).toBe("Password:");
    });
    await withScreen({ cols: 40, attached: false }, async ({ write }) => {
      const long = "Password for 'https://alice@git.example.com':";
      expect(await write(`\x1b[?40h\x1b[?3h$ git push\r\n${long} `)).toBe(long);
    });
    await withScreen({ knownCursor: false }, async ({ draw }) => {
      expect(await draw(["$ git push", `${GIT} `, "", ""], [1, 41])).toBe(GIT);
      expect(await draw(["$ git push", `${GIT} `, "", ""], [2, 0])).toBe(GIT);
    });
  });
});
