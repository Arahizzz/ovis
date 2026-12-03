import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

/** Whether `path` lies strictly inside `root` (or equals `root` when `allowEqual` is true). */
export function isPathInside(root: string, path: string, allowEqual = false): boolean {
  const child = relative(root, path);
  return (allowEqual ? true : child !== "") && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

/** Reads a regular file of at most `maxBytes` through one descriptor; returns null if unreadable, not a file, or oversized. */
export function readBoundedSync(path: string, maxBytes: number, flags: number | string = "r"): Buffer | null {
  let fd: number;
  try { fd = openSync(path, flags); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > maxBytes ? null : buffer.subarray(0, length);
  } catch { return null; }
  finally { closeSync(fd); }
}

/** Fields of Linux `/proc/<pid>/stat` after `(comm)`, or null when unreadable. */
export function readProcStatFields(pid: number): string[] | null {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(") ");
    return close < 0 ? null : text.slice(close + 2).split(" ");
  } catch { return null; }
}

/** A Linux process's live argv from `/proc/<pid>/cmdline`, or null when unreadable or non-Linux. */
export function readProcCmdline(pid: number): string[] | null {
  if (process.platform !== "linux") return null;
  try {
    const words = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    if (words.at(-1) === "") words.pop();
    return words;
  } catch { return null; }
}

/** Inserts or refreshes `key` in a bounded Map, evicting the oldest entry past `max`. */
export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

/** All values passed to `--name value` or `--name=value` in `argv` before `--`. */
export function flagValues(argv: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === "--") break;
    if (word === name) values.push(argv[++i] ?? "");
    else if (word.startsWith(`${name}=`)) values.push(word.slice(name.length + 1));
  }
  return values;
}

/** A canonical regular JSONL file inside the canonical session store, never a link out or FIFO. */
export function transcriptInStore(path: string, sessionDir: string): string | null {
  return authorizedTranscript(path, sessionDir)?.path ?? null;
}

/**
 * transcriptInStore, with what it authorized: the store's real path (`root`) and the identity of the
 * very file it opened there (`identity`, dev:ino), so a caller can hold later reads to that file.
 */
export function authorizedTranscript(path: string, sessionDir: string): { path: string; root: string; identity: string } | null {
  let canonical: string;
  let root: string;
  try {
    canonical = realpathSync(path);
    root = realpathSync(sessionDir);
  } catch { return null; }
  if (!isPathInside(root, canonical)) return null;
  if (!canonical.endsWith(".jsonl")) return null;
  let fd: number | undefined;
  try {
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NONBLOCK);
    // exact: Windows' file indexes do not fit a number
    const stat = fstatSync(fd, { bigint: true });
    return stat.isFile() ? { path: canonical, root, identity: `${stat.dev}:${stat.ino}` } : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const absent = (error: unknown): boolean => error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";

/**
 * A reported session not written yet. Only an absent JSONL file whose
 * nearest existing ancestor is a directory inside the resolved store counts; dangling links never do.
 */
export function unwrittenSession(path: string, sessionDir: string): { id: string; path: string } | null {
  if (!isAbsolute(path) || !path.endsWith(".jsonl")) return null;
  let root: string;
  try { root = realpathSync(sessionDir); } catch { return null; }
  try {
    lstatSync(path);
    return null;
  } catch (error) { if (!absent(error)) return null; }
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      const real = realpathSync(dir);
      if (!statSync(real).isDirectory()) return null;
      if (!isPathInside(root, real, true)) return null;
      return { id: basename(path, ".jsonl"), path: join(real, relative(dir, path)) };
    } catch (error) {
      if (!absent(error) || dirname(dir) === dir) return null;
      // A dangling link is not a directory still to come: the agent cannot write through it.
      try { lstatSync(dir); return null; } catch (missing) { if (!absent(missing)) return null; }
    }
  }
}
