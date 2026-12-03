import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Replaces own properties on `target` (preserving getters/setters from `overrides` when present) and returns an
 * idempotent `restore()` that puts back every original descriptor or deletes properties that did not exist before.
 */
export function stubProperties(target: object, overrides: Record<PropertyKey, unknown>): () => void {
  const keys = Reflect.ownKeys(overrides);
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(target, key)] as const);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(overrides, key)!;
    Object.defineProperty(
      target,
      key,
      "get" in desc || "set" in desc
        ? { configurable: true, enumerable: desc.enumerable ?? true, get: desc.get, set: desc.set }
        : { configurable: true, writable: true, value: desc.value },
    );
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(target, key, desc);
      else Reflect.deleteProperty(target, key);
    }
  };
}

/** Replaces properties on `globalThis` and returns an idempotent `restore()`. */
export function stubGlobals(overrides: Record<PropertyKey, unknown>): () => void {
  return stubProperties(globalThis, overrides);
}

/** Mirrors named properties from `win` (e.g. happy-dom's `page.window`) onto `globalThis` and returns `restore()`. */
export function stubWindowGlobals(win: object, keys: readonly string[]): () => void {
  const overrides: Record<string, unknown> = {};
  for (const key of keys) overrides[key] = (win as Record<string, unknown>)[key];
  return stubGlobals(overrides);
}

function withCleanup<T>(cleanup: () => void, fn: () => T): T {
  try {
    const result = fn();
    if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
      return Promise.resolve(result).finally(cleanup) as T;
    }
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Runs sync or async `fn` with `overrides` stubbed on `target`, restoring them on return or throw. */
export function withProperties<T>(target: object, overrides: Record<PropertyKey, unknown>, fn: () => T): T {
  return withCleanup(stubProperties(target, overrides), fn);
}

/** Runs sync or async `fn` with `overrides` stubbed on `globalThis`, restoring them on return or throw. */
export function withGlobals<T>(overrides: Record<PropertyKey, unknown>, fn: () => T): T {
  return withProperties(globalThis, overrides, fn);
}

/** Runs sync or async `fn` with `navigator.languages` stubbed, restoring it on return or throw. */
export function withLanguages<T>(languages: readonly string[], fn: () => T): T {
  return withProperties(navigator, { languages }, fn);
}

/** In-memory `Storage` implementation for tests that isolate `localStorage` / `sessionStorage`. */
export function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return data.size; },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    clear: () => { data.clear(); },
  };
}

/** Runs sync or async `fn` with a fresh temporary directory that is always removed afterwards. */
export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), prefix));
  return withCleanup(() => rmSync(dir, { recursive: true, force: true }), () => fn(dir));
}
