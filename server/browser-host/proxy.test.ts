import { describe, expect, it } from "bun:test";
import { reach, type ProxyRules } from "./proxy.ts";

const rules = (resolved: Record<string, string[]>): ProxyRules => ({
  policy: () => ({ blocked: ["bank.example"], ovis: [{ host: "localhost", port: 7420 }, { host: "100.64.0.9", port: 443 }] }),
  ownAddresses: () => ["192.168.1.20"],
  resolve: async (host) => resolved[host] ?? [],
});

describe("where the server browser's proxy connects", () => {
  it("connects to the address it checked, never one resolved again", async () => {
    expect(await reach("https://site.example/", rules({ "site.example": ["93.184.216.34", "10.0.0.1"] }))).toEqual({ host: "93.184.216.34", port: 443 });
    expect(await reach("http://localhost:5173/", rules({}))).toEqual({ host: "127.0.0.1", port: 5173 });
  });

  it("refuses a name that resolves to this PC's own address or to an Ovis server, whatever the name", async () => {
    expect(await reach("https://rebind.example/", rules({ "rebind.example": ["192.168.1.20"] }))).toBe("ovis");
    expect(await reach("https://rebind.example/", rules({ "rebind.example": ["8.8.8.8", "100.64.0.9"] }))).toBe("ovis");
    expect(await reach("http://rebind.example:7420/", rules({ "rebind.example": ["127.0.0.1"] }))).toBe("ovis");
    expect(await reach("http://192.168.1.20:3000/", rules({}))).toBe("ovis");
    expect(await reach("http://localhost:7420/", rules({}))).toBe("ovis");
  });

  it("refuses blocked sites and what is no web address", async () => {
    expect(await reach("https://login.bank.example/", rules({ "login.bank.example": ["93.184.216.34"] }))).toBe("blocked");
    expect(await reach("file:///etc/passwd", rules({}))).toBe("scheme");
    expect(await reach("https://nowhere.example/", rules({}))).toBe("invalid");
  });
});
