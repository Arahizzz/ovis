import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { VERIFY_MATRIX, applySanitizedVerifyEnv, assertSafeVerifyUrl, parseVerifyArgs, resolveTargetUrl, sanitizedVerifyEnv, selectMatrixCells } from "./verify-ui.ts";

describe("verify-ui URL and environment guards", () => {
  it("accepts loopback and own-tailnet addresses and rejects wildcard, LAN, funnel or external hosts", () => {
    const own = { tailnetSuffix: "tail0example.ts.net" } as const;
    for (const [url, host] of [
      ["http://127.0.0.1:43123/app/", "127.0.0.1"],
      ["http://localhost:5173/", "localhost"],
      ["http://[::1]:7317/", "[::1]"],
      ["http://100.64.0.1:49152/", "100.64.0.1"],
      ["http://100.101.202.45:8123/", "100.101.202.45"],
      ["https://home-server.tail0example.ts.net:17421/", "home-server.tail0example.ts.net"],
    ] as const) expect(assertSafeVerifyUrl(url, own).hostname).toBe(host);
    for (const [url, msg, opts] of [
      ["https://stranger.tail99999.ts.net/", "Refusing non-local/non-tailnet host", own],
      ["https://home-server.tail0example.ts.net:17421/", "Refusing non-local/non-tailnet host", { tailnetSuffix: null }],
      ["http://user:pass@127.0.0.1:7317/", "embedded credentials", own],
      ["http://0.0.0.0:7317/", "Refusing wildcard host", own],
      ["http://0:7317/", "Refusing wildcard host", own],
      ["http://[::]:7317/", "Refusing wildcard host", own],
      ["http://[::ffff:0.0.0.0]:7317/", "Refusing wildcard host", own],
      ["http://192.168.1.20:7317/", "Refusing non-local/non-tailnet host", own],
      ["http://100.63.255.255:7317/", "Refusing non-local/non-tailnet host", own],
      ["http://100.128.0.1:7317/", "Refusing non-local/non-tailnet host", own],
      ["https://example.com/", "Refusing non-local/non-tailnet host", own],
      ["file:///etc/passwd", "must use http: or https:", own],
    ] as const) expect(() => assertSafeVerifyUrl(url, opts)).toThrow(msg);
  });

  it("keeps --path on the base origin and blocks scheme, backslash and protocol-relative escapes", () => {
    const base = "http://127.0.0.1:9999/app/#initial";
    for (const [from, suffix, want] of [
      [base, "#settings", "http://127.0.0.1:9999/app/#settings"],
      [base, "?pane=p1", "http://127.0.0.1:9999/app/?pane=p1#initial"],
      ["http://127.0.0.1:9999/app", "files/readme", "http://127.0.0.1:9999/app/files/readme"],
    ] as const) expect(resolveTargetUrl(from, suffix)).toBe(want);
    for (const [suffix, msg] of [
      ["https://evil.example/pwn", "must be a relative path"],
      ["http://0.0.0.0:7317/", "must be a relative path"],
      ["javascript:alert(1)", "must be a relative path"],
      ["//evil.example/pwn", "must be a relative path"],
      ["/\\\\evil.example", "must not contain backslashes"],
    ] as const) expect(() => resolveTargetUrl(base, suffix)).toThrow(msg);
  });

  it("strips inherited herdr and herdr-core variables in place and refuses wildcard or LAN HOST binds", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin", HOME: "/home/tester", HERDR_SOCKET: "/run/user/1000/herdr.sock", HERDR_SOCKET_PATH: "/run/user/1000/herdr.sock",
      HERDR_SESSION: "main", HERDR_ENV: "1", HERDR_PANE_ID: "p1", HERDR_TAB_ID: "t1", HERDR_WORKSPACE_ID: "w1",
      HERDR_CONFIG_PATH: "/home/tester/.config/herdr/config.toml", HERDR_TEST_LIVE: "1", HC_SOCKET: "/run/user/1000/hc.sock",
      HC_SESSION: "default", OVIS_ALLOW_LIVE_HERDR: "1",
    };
    expect(sanitizedVerifyEnv(env, { TMPDIR: "/home/tester/.cache/ovis-tmp/qa" })).toEqual({ PATH: "/usr/bin", HOME: "/home/tester", TMPDIR: "/home/tester/.cache/ovis-tmp/qa" });
    const restore = applySanitizedVerifyEnv(env);
    for (const key of ["HERDR_SOCKET", "HC_SOCKET", "OVIS_ALLOW_LIVE_HERDR"]) expect(env[key]).toBeUndefined();
    restore();
    expect([env["HERDR_SOCKET"], env["HC_SOCKET"]]).toEqual(["/run/user/1000/herdr.sock", "/run/user/1000/hc.sock"]);
    for (const host of ["0.0.0.0", "0", "::", "::ffff:0.0.0.0", "192.168.1.10"]) expect(() => sanitizedVerifyEnv({ HOST: host })).toThrow("never 0.0.0.0");
    for (const host of ["127.0.0.1", "100.100.1.2"]) expect(sanitizedVerifyEnv({ HOST: host })["HOST"]).toBe(host);
  });

  it("parses matrix subsets, evidence paths, labels and missing flag values", () => {
    expect(selectMatrixCells(undefined).map((c) => c.id)).toEqual(VERIFY_MATRIX.map((c) => c.id));
    expect(selectMatrixCells("desktop-dark,phone-light").map((c) => c.id)).toEqual(["desktop-dark", "phone-light"]);
    expect(() => selectMatrixCells("tablet-sepia")).toThrow("Unknown matrix cell");
    const parsed = parseVerifyArgs(["--url", "http://127.0.0.1:9999/app/", "--path", "#settings", "--label", "after", "--matrix", "phone-dark", "--json"], { UI_EVIDENCE_DIR: "/tmp/ev-test" });
    expect(parsed).toMatchObject({ url: "http://127.0.0.1:9999/app/", pathSuffix: "#settings", label: "after", evidenceDir: resolve("/tmp/ev-test"), json: true });
    expect(parsed.cells.map((c) => c.id)).toEqual(["phone-dark"]);
    for (const [args, msg] of [
      [["--evidence", "--json"], "--evidence requires a value"],
      [["--url", "--json"], "--url requires a value"],
      [["--url", "http://127.0.0.1:9999/app/", "--path", "https://evil.example/"], "must be a relative path"],
    ] as const) expect(() => parseVerifyArgs([...args])).toThrow(msg);
  });
});
