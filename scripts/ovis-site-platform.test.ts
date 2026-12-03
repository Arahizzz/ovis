import { describe, expect, it } from "bun:test";
import { INSTALLERS, downloadPlatform, guessedCpuLabel, linuxArch, macArch, releaseLine } from "../ovis-site/assets/platform.js";

const UA = {
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  firefoxLinux: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
  firefoxArm: "Mozilla/5.0 (X11; Linux aarch64; rv:131.0) Gecko/20100101 Firefox/131.0",
  chromeArm: "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  chromeOS: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

describe("downloadPlatform", () => {
  it.each([
    ["reads navigator.userAgentData.platform first", [
      [{ userAgentData: { platform: "macOS" }, userAgent: UA.windows }, "mac"],
      [{ userAgentData: { platform: "Windows" }, userAgent: UA.linux }, "windows"],
      [{ userAgentData: { platform: "Linux" }, userAgent: UA.windows }, "linux"],
      [{ userAgentData: { platform: "Android" }, userAgent: UA.linux }, "android"],
    ]],
    ["falls back to the userAgent when the hint is missing, empty or unknown", [
      [{ userAgent: UA.mac }, "mac"], [{ userAgent: UA.iphone }, "ios"], [{ userAgent: UA.ipad }, "ios"],
      [{ userAgentData: { platform: "" }, userAgent: UA.windows }, "windows"],
      [{ userAgentData: { platform: "Unknown" }, userAgent: UA.firefoxLinux }, "linux"],
      [{ userAgent: UA.android }, "android"],
    ]],
    ["takes a Mac with a touch screen for an iPad asking for the desktop site", [
      [{ userAgent: UA.mac, maxTouchPoints: 5 }, "ios"],
      [{ userAgentData: { platform: "macOS" }, maxTouchPoints: 5 }, "ios"],
      [{ userAgent: UA.mac, maxTouchPoints: 0 }, "mac"],
    ]],
    ["says unknown when nothing names a platform it has an icon for", [
      [{}, "unknown"], [{ userAgent: "curl/8.5.0" }, "unknown"],
      [{ userAgentData: { platform: "Chrome OS" }, userAgent: UA.chromeOS }, "unknown"],
    ]],
  ] as const)("%s", (_label, cases) => {
    for (const [nav, want] of cases) expect(downloadPlatform(nav)).toBe(want);
  });
});

describe("architecture and CPU labels", () => {
  const hint = { getHighEntropyValues: async () => ({}) };

  it("macArch takes a Mac for Apple silicon unless Chromium's hint says Intel", () => {
    for (const [arg, want] of [[undefined, "arm64"], ["arm", "arm64"], ["x86", "x64"]] as const) expect(macArch(arg)).toBe(want);
  });

  it("guessedCpuLabel names the CPU only where no architecture hint can correct the guess", () => {
    for (const [p, nav, want] of [
      ["mac", { userAgent: UA.mac }, "Download for Mac (Apple silicon)"],
      ["linux", { userAgent: UA.firefoxLinux }, "Download for Linux (x64)"],
      ["linux", { userAgent: UA.firefoxArm }, "Download for Linux (arm64)"],
      ["mac", { userAgentData: { platform: "macOS", ...hint }, userAgent: UA.mac }, undefined],
      ["linux", { userAgentData: { platform: "Linux", ...hint }, userAgent: UA.linux }, undefined],
      ["windows", { userAgent: UA.windows }, undefined], ["ios", { userAgent: UA.iphone }, undefined], ["unknown", {}, undefined],
    ] as const) expect(guessedCpuLabel(p, nav)).toBe(want);
  });

  it("linuxArch reads userAgent and trusts Chromium's architecture hint over it", () => {
    for (const [nav, arch, want] of [
      [{ userAgent: UA.linux }, undefined, "x64"], [{ userAgent: UA.firefoxLinux }, undefined, "x64"],
      [{ userAgent: UA.chromeArm }, undefined, "arm64"], [{ userAgent: UA.firefoxArm }, undefined, "arm64"],
      [{}, undefined, "x64"], [{ userAgent: UA.linux }, "arm", "arm64"],
      [{ userAgent: "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36" }, "x86", "x64"], [{ userAgent: UA.linux }, "", "x64"],
    ] as const) expect(linuxArch(nav, arch)).toBe(want);
  });
});

describe("releaseLine", () => {
  const assets = [...INSTALLERS, "Ovis.dmg", "Ovis.exe", "SHA256SUMS"].map((name) => ({ name, state: "uploaded" }));
  const release = { tag_name: "v0.5.9", published_at: "2026-11-21T13:20:05Z", assets };

  it("names the latest release's tag and day, and hides malformed or incomplete releases", () => {
    expect(releaseLine(release)).toEqual({ text: "v0.5.9 · 2026-11-21", href: "https://github.com/devswha/ovis/releases/tag/v0.5.9" });
    for (const bad of [
      null, {}, { ...release, tag_name: "beta/v0.5.9-beta.8" }, { ...release, tag_name: 'v0.5.9"><img src=x>' },
      { ...release, published_at: null }, { ...release, published_at: "2026-99-99Tbad" }, { ...release, published_at: "2026-02-30T00:00:00Z" },
      { ...release, assets: [{ name: "Ovis.dmg", state: "uploaded" }, { name: "Ovis.exe", state: "uploaded" }] },
      { tag_name: "v0.5.9", published_at: "2026-11-21T13:20:05Z" },
      ...["open", "starter"].map((state) => ({ ...release, assets: assets.map((a) => (a.name === "Ovis-linux-x64.deb" ? { ...a, state } : a)) })),
      ...INSTALLERS.map((missing) => ({ ...release, assets: assets.filter((a) => a.name !== missing) })),
    ]) expect(releaseLine(bad)).toBeUndefined();
  });
});
