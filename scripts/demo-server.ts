import { join } from "node:path";

export const DEMO_PREFIX = "/herdr-web-ui/demo/app/";

export interface ServeDemoOptions {
  readonly prefix?: string;
  /** Additional root-relative URL prefixes (e.g. `["/icons/"]`) served from `dir`. */
  readonly extraRoots?: readonly string[];
  /** Optional custom handler invoked before static file lookup; return null/undefined to fall through. */
  readonly handle?: (request: Request, url: URL) => Response | null | undefined | Promise<Response | null | undefined>;
  /** Extra headers merged onto every static file response. */
  readonly headers?: Record<string, string>;
  /** Optional text transform for matching relative file paths. */
  readonly transform?: (file: string, text: string) => string | null | undefined;
}

/**
 * Serves the files of `dir` on 127.0.0.1 at a free port, under `prefix` as the site serves the
 * demo: a path ending in "/" gets its index.html, and a path that does not decode or that would
 * leave `dir` is refused. A script that also needs API stand-ins or other headers passes options
 * here rather than duplicating Bun.serve (`scripts/conventions.test.ts` guards against copies).
 */
export function serveDemo(dir: string, options: ServeDemoOptions = {}): ReturnType<typeof Bun.serve> {
  const { prefix = DEMO_PREFIX, extraRoots = [], handle, headers, transform } = options;
  return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (handle) {
      const handled = await handle(request, url);
      if (handled) return handled;
    }
    const path = url.pathname;
    const extraRoot = extraRoots.find((root) => path.startsWith(root));
    if (!path.startsWith(prefix) && !extraRoot) return new Response("not found", { status: 404 });
    let file: string;
    try { file = decodeURIComponent(extraRoot ? path.slice(1) : path.slice(prefix.length)); }
    catch { return new Response("bad path", { status: 400 }); }
    if (!file || file.endsWith("/")) file += "index.html";
    if (file.split("/").includes("..") || file.includes("\\")) return new Response("bad path", { status: 400 });
    const body = Bun.file(join(dir, file));
    if (!(await body.exists())) return new Response("not found", { status: 404 });
    if (transform) {
      const replaced = transform(file, await body.text());
      if (replaced !== null && replaced !== undefined) {
        return new Response(replaced, { headers: { "content-type": body.type || "application/octet-stream", ...headers } });
      }
    }
    return headers ? new Response(body, { headers }) : new Response(body);
  } });
}
