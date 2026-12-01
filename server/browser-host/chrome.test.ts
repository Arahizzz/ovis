import { describe, expect, it } from "bun:test";
import { chromeProgram, startFailure } from "./chrome.ts";

describe("the browser a server starts for its agents", () => {
  it("finds Chrome, Chromium or Edge on the PATH a Linux server has, in that order, and none elsewhere", () => {
    const has = (...files: string[]) => (file: string) => files.includes(file);
    expect(chromeProgram("linux", "/usr/local/bin:/usr/bin", has("/usr/bin/chromium", "/usr/bin/microsoft-edge"))).toBe("/usr/bin/chromium");
    expect(chromeProgram("linux", "/usr/bin", has("/usr/bin/google-chrome-stable", "/usr/bin/chromium"))).toBe("/usr/bin/google-chrome-stable");
    expect(chromeProgram("linux", "/usr/bin", has())).toBeNull();
    expect(chromeProgram("darwin", "/usr/bin", has("/usr/bin/chromium"))).toBeNull();
  });

  it("says a sandbox this Linux refuses with the one line that allows it for that program, never to turn it off", () => {
    const program = "/home/me/.config/ovis/browser/chrome/chrome-headless-shell-linux64/chrome-headless-shell";
    const told = startFailure("[1202:FATAL:zygote_host_impl_linux.cc(144)] No usable sandbox! ...", 133, program);
    expect(told).toContain(`profile ovis-browser "${program}" flags=(unconfined)`);
    expect(told).toContain("sudo apparmor_parser -r /etc/apparmor.d/ovis-browser");
    expect(told).not.toContain("\n");
    expect(told).not.toContain("--no-sandbox");
    expect(startFailure("first\nsecond line\n\n", 1, program)).toBe("The browser did not start (exit 1): second line");
  });
});
