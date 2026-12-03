import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AtomicWriteOptions {
  /** File mode for the staged file (default 0o600). */
  mode?: number;
  /** Create parent directory with mode 0o700 before staging (default true). */
  mkdir?: boolean;
  /** Open staged file with `flag: "wx"` (default false). */
  exclusive?: boolean;
}

/** Atomically writes text to `path` via a sibling temporary file and rename, removing the temp file on failure. */
export function writeTextAtomic(path: string, text: string, options: AtomicWriteOptions = {}): void {
  const { mode = 0o600, mkdir = true, exclusive = false } = options;
  if (mkdir) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, text, exclusive ? { mode, flag: "wx" } : { mode });
    renameSync(temp, path);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

/** Atomically writes JSON to `path` via a sibling temporary file and rename. */
export function writeJsonAtomic(
  path: string,
  value: unknown,
  options: AtomicWriteOptions & { pretty?: boolean } = {},
): void {
  const { pretty = false, ...rest } = options;
  const text = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
  writeTextAtomic(path, text, rest);
}

/** Reads and parses a JSON file, returning `null` if missing, unreadable, or invalid JSON. */
export function readJsonSync<T = unknown>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Reads and parses a JSON file, returning `undefined` on ENOENT and rethrowing other read or parse errors. */
export function readJsonOrUndefined(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
