import { rmSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeName as Runtime } from "../../shared/machines.ts";
import { readJsonSync, writeTextAtomic } from "../fs-json.ts";

export function runtimeFile(port: number): string {
  return `runtime-${port}.json`;
}

export interface SavedRuntime {
  runtime: Runtime;
  previous: Runtime | null;
  id?: string;
  previous_detected?: boolean;
}

export function readSavedRuntime(stateDir: string, port: number): SavedRuntime | null {
  const value = readJsonSync(join(stateDir, runtimeFile(port)));
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const known = (input: unknown): Runtime | null => input === "herdr" || input === "herdr-core" || input === "alt-runtime" ? input : null;
  const runtime = known(record["runtime"]);
  if (runtime === null) return null;
  return { runtime, previous: known(record["previous"]), ...(typeof record["id"] === "string" ? { id: record["id"] } : {}), ...(record["previous_detected"] === true ? { previous_detected: true } : {}) };
}

/**
 * The temporary file has a name nobody can guess and is created afresh (`wx`), so nothing placed
 * there beforehand, a link included, is written through.
 */
export function saveRuntime(stateDir: string, port: number, saved: SavedRuntime): void {
  writeTextAtomic(join(stateDir, runtimeFile(port)), `${JSON.stringify(saved)}\n`, { exclusive: true });
}

export function restoreRuntime(stateDir: string, port: number, id: string): boolean {
  const saved = readSavedRuntime(stateDir, port);
  if (saved?.id !== id || saved.previous === null) return false;
  if (saved.previous_detected) rmSync(join(stateDir, runtimeFile(port)), { force: true });
  else saveRuntime(stateDir, port, { runtime: saved.previous, previous: null });
  return true;
}
