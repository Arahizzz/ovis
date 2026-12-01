import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserInstaller, CFT_LIST, CFT_MAX_BYTES, cftPlatform, installedProgram, unzip } from "./install.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-browser-install-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** a zip of stored entries, each with the Unix mode its maker kept */
function zipOf(entries: { name: string; data?: string; mode?: number }[]): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [], centrals: Uint8Array[] = [];
  let offset = 0;
  for (const { name, data = "", mode = 0o100644 } of entries) {
    const nameBytes = encoder.encode(name), body = encoder.encode(data);
    const local = new Uint8Array(30 + nameBytes.length + body.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(8, 0, true); lv.setUint32(18, body.length, true); lv.setUint32(22, body.length, true); lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30); local.set(body, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length), cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(10, 0, true); cv.setUint32(20, body.length, true); cv.setUint32(24, body.length, true); cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(38, mode * 0x10000, true); cv.setUint32(42, offset, true); central.set(nameBytes, 46);
    locals.push(local); centrals.push(central); offset += local.length;
  }
  const directory = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, directory, true); ev.setUint32(16, offset, true);
  const zip = new Uint8Array(offset + directory + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) { zip.set(part, at); at += part.length; }
  return zip;
}

const shell = (data = "#!/bin/sh\n") => zipOf([
  { name: "chrome-headless-shell-linux64/chrome-headless-shell", data, mode: 0o100755 },
  { name: "chrome-headless-shell-linux64/icudtl.dat", data: "icu" },
]);
const fakeFetch = (zip: Uint8Array, length = zip.length) => (async (input: string | URL | Request) => {
  if (String(input) === CFT_LIST) return Response.json({ channels: { Stable: { downloads: { "chrome-headless-shell": [{ platform: "linux64", url: "https://storage.googleapis.com/chrome-for-testing-public/1.0/linux64/chrome-headless-shell-linux64.zip" }] } } } });
  return new Response(new Blob([zip.slice()]), { headers: { "content-length": String(length) } });
}) as unknown as typeof fetch;

describe("getting Chrome for Testing for a PC without a browser", () => {
  it("names this PC's build, and none where Chrome for Testing has none", () => {
    expect([cftPlatform("linux", "x64"), cftPlatform("linux", "arm64"), cftPlatform("darwin", "arm64"), cftPlatform("win32", "x64"), cftPlatform("win32", "arm64"), cftPlatform("freebsd", "x64")])
      .toEqual(["linux64", "linux-arm64", "mac-arm64", "win64", null, null]);
  });

  it("unpacks files with the modes and links they had, and refuses an archive with an entry outside its folder", () => {
    const into = join(root, "unpacked");
    unzip(zipOf([
      { name: "app/", mode: 0o40755 },
      { name: "app/run", data: "#!/bin/sh\n", mode: 0o100755 },
      { name: "app/notes.txt", data: "notes" },
      { name: "app/latest", data: "run", mode: 0o120777 },
    ]), into);
    expect(statSync(join(into, "app/run")).mode & 0o111).not.toBe(0);
    expect(statSync(join(into, "app/notes.txt")).mode & 0o111).toBe(0);
    expect([lstatSync(join(into, "app/latest")).isSymbolicLink(), readlinkSync(join(into, "app/latest"))]).toEqual([true, "run"]);
    expect(() => unzip(zipOf([{ name: "../outside.txt", data: "x" }]), join(root, "slip"))).toThrow(/outside its folder/);
    expect(existsSync(join(root, "outside.txt"))).toBe(false);
    expect(() => unzip(zipOf([{ name: "app/escape", data: "../../outside", mode: 0o120777 }]), join(root, "slip-link"))).toThrow(/outside its folder/);
  });

  it("installs the headless shell, which then runs as this PC's browser", async () => {
    const dir = join(root, "ready");
    const checked: string[] = [];
    const installer = new BrowserInstaller(dir, "linux", "x64", async (program) => { checked.push(program); return null; }, fakeFetch(shell()));
    expect([installer.status, installer.program]).toEqual([{ state: "none" }, null]);
    installer.start();
    await installer.settled();
    expect(installer.status).toEqual({ state: "ready" });
    expect(installer.program).toBe(installedProgram(dir, "linux", "x64"));
    expect(checked).toEqual([installer.program!]);
    expect(readFileSync(installer.program!, "utf8")).toBe("#!/bin/sh\n");
    expect(existsSync(join(dir, `.unpacking-${process.pid}`))).toBe(false);
  });

  it("says why the browser it got does not run here, and keeps it for the step the PC's admin takes", async () => {
    const dir = join(root, "sandboxed");
    let sandboxed = true, checks = 0, downloads = 0;
    const fetched = fakeFetch(shell());
    const installer = new BrowserInstaller(dir, "linux", "x64", async () => { checks += 1; return sandboxed ? "The browser could not make its sandbox" : null; },
      (async (input: string | URL | Request) => { if (String(input) !== CFT_LIST) downloads += 1; return fetched(input); }) as unknown as typeof fetch);
    installer.start();
    await installer.settled();
    expect(installer.status).toEqual({ state: "failed", message: "The browser could not make its sandbox" });
    expect(installer.program).not.toBeNull();
    // the admin's step taken, Try again starts it once more and never downloads it again
    sandboxed = false;
    installer.start();
    await installer.settled();
    expect([installer.status, checks, downloads]).toEqual([{ state: "ready" }, 2, 1]);
  });

  it("gives up a download larger than Chrome for Testing's", async () => {
    const installer = new BrowserInstaller(join(root, "large"), "linux", "x64", async () => null, fakeFetch(shell(), CFT_MAX_BYTES + 1));
    installer.start();
    await installer.settled();
    expect(installer.status).toEqual({ state: "failed", message: "Chrome for Testing's download is larger than expected" });
    expect(installer.program).toBeNull();
  });
});
