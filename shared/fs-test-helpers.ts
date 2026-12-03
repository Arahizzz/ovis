import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Creates a fresh temporary directory under `tmpdir()`. */
export function tempDir(prefix = "ovis-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Runs `fn` with a fresh temporary directory and removes it afterwards (sync or async). */
export function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T>;
export function withTempDir<T>(fn: (dir: string) => T): T;
export function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T>;
export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T;
export function withTempDir<T>(
  prefixOrFn: string | ((dir: string) => T | Promise<T>),
  maybeFn?: (dir: string) => T | Promise<T>,
): T | Promise<T> {
  const prefix = typeof prefixOrFn === "string" ? prefixOrFn : "ovis-test-";
  const fn = typeof prefixOrFn === "function" ? prefixOrFn : maybeFn!;
  const dir = mkdtempSync(join(tmpdir(), prefix));
  let isAsync = false;
  try {
    const result = fn(dir);
    if (result instanceof Promise) {
      isAsync = true;
      return result.finally(() => rmSync(dir, { recursive: true, force: true }));
    }
    return result;
  } finally {
    if (!isAsync) rmSync(dir, { recursive: true, force: true });
  }
}

/** Tracks temporary directories created during a suite for `afterEach` / `afterAll` cleanup. */
export function tempTracker(prefix = "ovis-test-") {
  const dirs: string[] = [];
  return {
    make(subPrefix = prefix): string {
      const dir = mkdtempSync(join(tmpdir(), subPrefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
    },
  };
}

/** Writes relative file paths under `root`, creating parent directories automatically. */
export function writeFiles(root: string, files: Record<string, string | Uint8Array>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/** Temporarily patches `process.env` keys and restores their exact previous state afterwards. */
export function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T>;
export function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T;
export function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T | Promise<T>): T | Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = (): void => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let isAsync = false;
  try {
    const result = fn();
    if (result instanceof Promise) {
      isAsync = true;
      return result.finally(restore);
    }
    return result;
  } finally {
    if (!isAsync) restore();
  }
}

/** Temporarily overrides properties on `globalThis` and restores original descriptors afterwards. */
export function stubGlobals<T>(patch: Record<PropertyKey, unknown>, fn: () => Promise<T>): Promise<T>;
export function stubGlobals<T>(patch: Record<PropertyKey, unknown>, fn: () => T): T;
export function stubGlobals<T>(patch: Record<PropertyKey, unknown>, fn: () => T | Promise<T>): T | Promise<T> {
  const descriptors = new Map<PropertyKey, PropertyDescriptor | undefined>();
  for (const key of Reflect.ownKeys(patch)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: patch[key], configurable: true, writable: true });
  }
  const restore = (): void => {
    for (const [key, desc] of descriptors) {
      if (desc === undefined) delete (globalThis as Record<PropertyKey, unknown>)[key];
      else Object.defineProperty(globalThis, key, desc);
    }
  };
  let isAsync = false;
  try {
    const result = fn();
    if (result instanceof Promise) {
      isAsync = true;
      return result.finally(restore);
    }
    return result;
  } finally {
    if (!isAsync) restore();
  }
}
