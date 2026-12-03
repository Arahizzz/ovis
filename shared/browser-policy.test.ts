import { describe, expect, it } from "bun:test";
import { blockedSite, canonicalHost, decide, machineHost, ovisAt, shownAddress, type BrowserDecision, type BrowserPolicy } from "./browser-policy.ts";

const policy: BrowserPolicy = { blocked: ["bank.example", "xn--bcher-kva.example", "10.0.0.7", "[2001:db8::1]"], ovis: [{ host: "127.0.0.1", port: 7317 }, { host: "100.64.0.9", port: 7317 }] };
const reason = (d: BrowserDecision) => d.allowed ? "allowed" : d.reason;

describe("the built-in browser's decision", () => {
  it.each([
    ["https://bank.example/login", "blocked"], ["https://www.bank.example/", "blocked"], ["https://BANK.Example./", "blocked"],
    ["https://bank.example../", "blocked"], ["wss://live.bank.example/socket", "blocked"], ["http://bank.example:8080/", "blocked"],
    ["https://notbank.example/", "allowed"], ["https://bank.example.org/", "allowed"], ["https://bücher.example/", "blocked"],
    ["https://shop.xn--bcher-kva.example/", "blocked"], ["http://10.0.0.7/", "blocked"], ["http://0x0a.0.0.7/", "blocked"],
    ["http://167772167/", "blocked"], ["http://012.0.0.7/", "blocked"], ["http://[::ffff:10.0.0.7]/", "blocked"],
    ["http://[2001:0db8:0:0:0:0:0:1]/", "blocked"], ["http://10.0.0.8/", "allowed"], ["http://b.localhost:5173/", "allowed"],
    ["http://127.0.0.1:7317/api/machines", "ovis"], ["http://localhost:7317/", "ovis"], ["http://app.localhost:7317/", "ovis"],
    ["http://127.9.8.7:7317/", "ovis"], ["http://0x7f000001:7317/", "ovis"], ["http://[::1]:7317/", "ovis"],
    ["http://[::ffff:127.0.0.1]:7317/", "ovis"], ["http://0.0.0.0:7317/", "ovis"], ["ws://localhost:7317/api/terminal", "ovis"],
    ["http://100.64.0.9:7317/", "ovis"], ["http://localhost:5173/", "allowed"], ["http://100.64.0.9:5173/", "allowed"],
    ["file:///etc/passwd", "scheme"], ["chrome://settings", "scheme"], ["devtools://devtools/bundled/inspector.html", "scheme"],
    ["chrome-extension://abc/page.html", "scheme"], ["ftp://files.example/", "scheme"], ["vscode://file/x", "scheme"],
    ["mailto:a@b.example", "scheme"], ["not a url", "invalid"], ["https://user:secret@site.example/", "invalid"],
  ] as const)("decides %s -> %s", (address, expected) => expect(reason(decide(address, policy))).toBe(expected));

  it("decides blob:, filesystem:, data:, about: and javascript: by inner or frame origin", () => {
    for (const [address, expected, frame] of [
      ["blob:https://bank.example/0b6a3c2e-1111-2222-3333-444455556666", "blocked"], ["blob:https://www.bank.example./0b6a3c2e", "blocked"],
      ["filesystem:https://bank.example/temporary/a.txt", "blocked"], ["blob:http://localhost:7317/x", "ovis"],
      ["blob:null/0b6a3c2e", "invalid"], ["blob:file:///x", "scheme"], ["blob:wss://site.example/0b6a3c2e", "scheme"],
      [" blob:https://bank.example/0b6a3c2e", "blocked"], ["BLOB:https://site.example/0b6a3c2e", "allowed"],
      [" filesystem:https://site.example/temporary/a", "allowed"],
      ["data:text/html,<p>hi", "opaque"], ["about:blank", "opaque", "null"],
      ["javascript:alert(1)", "blocked", "https://bank.example"], ["about:srcdoc", "ovis", "http://localhost:7317"],
    ] as const) expect(reason(decide(address, policy, frame ?? null))).toBe(expected);
    expect(decide("blob:https://site.example/0b6a3c2e", policy)).toMatchObject({ allowed: true, origin: "https://site.example" });
    expect(decide("about:blank", policy, "https://site.example")).toMatchObject({ allowed: true, origin: "https://site.example" });
  });

  it("shows an allowed address without its query or fragment, and a blob: as its origin", () => {
    const shown = (address: string, frame: string | null = null) => {
      const d = decide(address, policy, frame);
      if (!d.allowed) throw new Error(`${address} was refused`);
      return shownAddress(d);
    };
    expect([
      shown("https://site.example/a/b?token=secret#frag"),
      shown("blob:https://site.example/0b6a3c2e"),
      shown("data:text/html,secret", "https://site.example"),
    ]).toEqual(["https://site.example/a/b", "https://site.example", "https://site.example"]);
  });
});

describe("a blocked site as typed", () => {
  it.each([
    ["bank.example", "bank.example"], ["  *.Bank.Example.  ", "bank.example"], ["https://bank.example/login?x=1", "bank.example"],
    ["bücher.example", "xn--bcher-kva.example"], ["localhost", "localhost"], ["b.localhost", "b.localhost"],
    ["127.0.0.1", "127.0.0.1"], ["0x0a.0.0.7", "10.0.0.7"], ["[2001:db8::1]", "[2001:db8::1]"],
    ["", null], ["two words", null], ["http://", null], ["custom://bücher.example/path", null],
    ["file:/tmp/a", null], ["mailto:reader@bücher.example", null], ["localhost:5173", "localhost"],
    ["bank.example:8443/login", "bank.example"], ["wss://bücher.example/", "xn--bcher-kva.example"],
  ] as const)("keeps %j as %j", (entry, expected) => expect(blockedSite(entry)).toBe(expected));

  it("blocks one loopback site without its siblings", () => {
    const sites: BrowserPolicy = { blocked: [blockedSite("a.localhost")!], ovis: [] };
    expect([reason(decide("http://a.localhost:5173/", sites)), reason(decide("http://b.localhost:5173/", sites))]).toEqual(["blocked", "allowed"]);
  });
});

describe("an Ovis server and machine host", () => {
  it("finds Ovis by address and port, and names every loopback host localhost", () => {
    expect([["127.0.0.1", 7317], ["[::1]", 7317], ["100.64.0.9", 7317], ["127.0.0.1", 7318], ["203.0.113.7", 7317]].map(([h, p]) => ovisAt(h as string, p as number, policy)))
      .toEqual([true, true, true, false, false]);
    expect(["localhost", "a.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "[::]", "0.0.0.0", "[::ffff:7f00:1]"].map((h) => machineHost(canonicalHost(h)))).toEqual(Array(8).fill("localhost"));
    expect(["10.0.0.7", "localhost.example", "[::2]"].map(machineHost)).toEqual(["10.0.0.7", "localhost.example", "[::2]"]);
  });
});
