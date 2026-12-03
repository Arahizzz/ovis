import { describe, expect, it } from "bun:test";
import { checkClientId, checkEntry, checkIssuer, checkPortalAuth, NO_PORTAL_AUTH } from "./portal.ts";

const WALLET = "0x52908400098527886E0F7030069857D2E4169EE7";
const problem = (checked: object) => "problem" in checked ? checked.problem : null;

describe("an allow-list entry", () => {
  it.each([
    ["credential", [["  Alice Smith  ", "Alice Smith"], ["-bob", "-bob"], ["x".repeat(256), "x".repeat(256)]], "name", ["", "   ", "x".repeat(257), "tab\tinside", "line\nbreak", "\u0085", "김철수", "café"]],
    ["siwe", [[` ${WALLET} `, WALLET], [WALLET.toLowerCase(), WALLET.toLowerCase()]], "wallet", ["", "0x1234", WALLET.slice(2), `${WALLET}0`, `0x${"g".repeat(40)}`, `${WALLET} ${WALLET}`]],
    ["oidc", [[" Me@Example.COM ", "me@example.com"], ["@Example.com", "@example.com"], ["sub:AbC123", "sub:AbC123"], ["SUB: AbC123 ", "sub:AbC123"], ["sub:Me@Example.com", "sub:Me@Example.com"]], "principal", ["", "me", "example.com", "@", "me@", "a@b@c.example", "me @example.com", "me@exa mple.com", "sub:", "sub:   ", "me@exämple.com", "안녕@example.com", "sub:\u0001"]],
  ] as const)("validates %s entries and refuses invalid ones", (kind, valid, expectedProblem, refused) => {
    for (const [input, entry] of valid) expect(checkEntry(kind, input)).toEqual({ entry });
    for (const input of refused) expect(problem(checkEntry(kind, input))).toBe(expectedProblem);
  });
});

describe("the identity provider", () => {
  it("validates issuer URLs and client IDs", () => {
    for (const [input, issuer] of [
      [" https://accounts.google.com/ ", "https://accounts.google.com"],
      ["https://login.example.com/tenant-1/v2.0", "https://login.example.com/tenant-1/v2.0"],
      ["https://sso.example.com:8443", "https://sso.example.com:8443"],
    ] as const) expect(checkIssuer(input)).toEqual({ issuer });
    for (const bad of ["", "accounts.google.com", "http://accounts.google.com", "ftp://x.example", "https://", "https://user:pass@x.example", "https://x.example?a=1", "https://x.example/?", "https://x.example#frag", "https://x.example/#", "https://x .example", "https://exämple.com", `https://x.example/${"a".repeat(2048)}`]) {
      expect(problem(checkIssuer(bad))).toBe("issuer");
    }
    expect(checkClientId(" 123-abc.apps.googleusercontent.com ")).toEqual({ clientId: "123-abc.apps.googleusercontent.com" });
    for (const bad of ["", "  ", "two words", "x".repeat(257), "id\u0001"]) expect(problem(checkClientId(bad))).toBe("client_id");
  });
});

describe("a sign-in, as a request or the saved state says it", () => {
  const oidc = { method: "oidc", allow: ["Me@Example.com", "me@example.com", "@example.com", "sub:A", "sub:a"], issuer: "https://accounts.google.com/", client_id: "client-1" };

  it("normalizes none, credential, siwe, and oidc sign-ins", () => {
    for (const unset of [undefined, null, { method: "none" }, { method: "none", allow: ["alice"], issuer: "https://x.example", client_id: "c" }]) {
      expect(checkPortalAuth(unset)).toEqual({ auth: NO_PORTAL_AUTH });
    }
    expect([
      checkPortalAuth({ method: "credential" }),
      checkPortalAuth({ method: "credential", allow: [" alice ", "Alice", "alice", "bob smith"], issuer: "https://x.example", client_id: "c" }),
      checkPortalAuth({ method: "siwe", allow: [WALLET, WALLET.toLowerCase()] }),
      checkPortalAuth(oidc),
    ]).toEqual([
      { auth: { method: "credential", allow: [], issuer: null, client_id: null } },
      { auth: { method: "credential", allow: ["alice", "Alice", "bob smith"], issuer: null, client_id: null } },
      { auth: { method: "siwe", allow: [WALLET], issuer: null, client_id: null } },
      { auth: { method: "oidc", allow: ["me@example.com", "@example.com", "sub:A", "sub:a"], issuer: "https://accounts.google.com", client_id: "client-1" } },
    ]);
  });

  it("refuses invalid siwe, oidc, and non-sign-in inputs", () => {
    for (const [input, expected] of [
      [{ method: "siwe" }, "no_wallet"], [{ method: "siwe", allow: [] }, "no_wallet"],
      [{ ...oidc, allow: [] }, "no_principal"], [{ ...oidc, issuer: "http://accounts.google.com" }, "issuer"],
      [{ ...oidc, issuer: undefined }, "issuer"], [{ ...oidc, client_id: null }, "client_id"],
      [{ ...oidc, allow: ["not-an-email"] }, "principal"],
      ...["credential", 7, [], { method: "saml" }, { method: "credential", allow: "alice" }, { method: "credential", allow: [1] }, { allow: ["alice"] }].map((x) => [x, "invalid"] as const),
    ] as const) expect(problem(checkPortalAuth(input))).toBe(expected);
  });
});
