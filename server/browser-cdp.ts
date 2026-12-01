/**
 * `ovis-server browser-cdp --endpoint <url> --token-file <path> -- <command…>`: starts the browser MCP server an agent is
 * given for the desktop app's built-in browser (shared/browser-tools.ts) on that browser's endpoint. The token is read
 * from its file here and handed on in the environment only, PLAYWRIGHT_MCP_CDP_ENDPOINT carrying it in the endpoint's
 * path (app/electron/src/browserCdp.ts): a command line, which other processes of the PC can read, never holds it.
 */
import { readFileSync } from "node:fs";
import { BROWSER_CDP_ENV } from "../shared/browser-tools.ts";

export function cdpLaunch(argv: readonly string[]): { command: [string, ...string[]]; env: Record<string, string> } | string {
  const end = argv.indexOf("--");
  const options = end < 0 ? argv : argv.slice(0, end);
  const value = (name: string) => {
    const at = options.indexOf(name);
    return at >= 0 ? options[at + 1] ?? null : null;
  };
  const endpoint = value("--endpoint"), tokenFile = value("--token-file");
  const [program, ...args] = end < 0 ? [] : argv.slice(end + 1);
  if (endpoint === null || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(endpoint) || tokenFile === null || program === undefined) {
    return "usage: ovis-server browser-cdp --endpoint http://127.0.0.1:<port> --token-file <path> -- <command…>";
  }
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch {
    return "The Ovis built-in browser is not open to this agent (its token is gone): start the agent again from Ovis.";
  }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) return "The Ovis built-in browser's token file does not hold a token.";
  return {
    command: [program, ...args],
    env: { PLAYWRIGHT_MCP_CDP_ENDPOINT: `${endpoint}/${token}`, [BROWSER_CDP_ENV.url]: endpoint, [BROWSER_CDP_ENV.tokenFile]: tokenFile },
  };
}

export async function runBrowserCdp(argv = process.argv.slice(2)): Promise<void> {
  const launch = cdpLaunch(argv);
  if (typeof launch === "string") {
    console.error(launch);
    process.exit(2);
  }
  const child = Bun.spawn(launch.command, { env: { ...process.env, ...launch.env }, stdio: ["inherit", "inherit", "inherit"] });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  process.exit(await child.exited);
}

// run from its own file (from source, server/entries.ts entryCommand); the compiled binary runs it through server/main.ts
if (import.meta.main) void runBrowserCdp();
