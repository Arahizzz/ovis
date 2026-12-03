import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packShell, SHELL_ASSETS } from "../app/scripts/bundled-shell.ts";
import { appHome, appOrigin, writeNativeOrigin } from "../app/scripts/hosted-origin.ts";
import { pretendardCss } from "../app/scripts/pretendard.ts";
// @ts-expect-error app/web is plain JavaScript the app carries as is, without types
import { APP_HOME, APP_ORIGIN, homeHost, knownLogins, listedProviders, loopbackHost, openFailure, parseAddress, relayLink, sshDetails, sshOrAddress, savedPcLabel, tabPcs, tailnetHost } from "../app/web/shell.js";
import { exportPublicKey, generateKeyPair } from "../shared/relay-e2ee.ts";
import { encodeOffer } from "../shared/relay-offer.ts";
import { withTempDir, writeShBin, writeTree } from "./install.test-helpers.ts";
import { SHELL_META, shellHeaders, shellPolicies } from "./shell-build.ts";

const APP = join(import.meta.dir, "../app");
const readApp = (rel: string) => readFileSync(join(APP, rel), "utf8");
const SERVER_ID = "0123456789abcdef0123456789abcdef";
const offer = { v: 1 as const, server_id: SERVER_ID, server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.ovis.sh", code: "123456", name: "Studio PC" };
const link = (text: string, origin?: string) => relayLink(parseAddress(text), origin);
const layout = (name: "tabs" | "column") => {
  const html = readApp("web/index.html"), start = html.indexOf(`<template id="${name}">`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</template>", start));
};
const expectOrdered = (html: string, needles: readonly string[]) => {
  const pos = needles.map((n) => html.indexOf(n));
  for (let i = 0; i < needles.length; i++) expect([needles[i], pos[i]]).not.toEqual([needles[i], -1]);
  expect(pos).toEqual([...pos].sort((a, b) => a - b));
};

describe("connect page markup, typeface, and copy", () => {
  it("keeps bundled-home tabs, QR placement, SSH controls, and one saved-PC list per tab", () => {
    const page = layout("tabs");
    const panel = (name: string) => {
      const start = page.indexOf(`id="panel-${name}"`);
      const ends = [page.indexOf('id="panel-', start + 1), page.indexOf('<div id="feedback">', start)].filter((e) => e > start);
      return page.slice(start, Math.min(...ends));
    };
    expect([...page.matchAll(/role="tab" id="tab-(\w+)" data-tab="(\w+)"/g)].map(([, id, tab]) => [id, tab])).toEqual([["relay", "relay"], ["tailscale", "tailscale"], ["ssh", "ssh"]]);
    expect(page).not.toContain("panel-direct");
    expect(panel("relay")).toMatch(/<button type="button" class="way" data-scan>[\s\S]*?data-ko="PC 화면의 QR 찍기">Scan the QR on the PC's screen</);
    const tailscaleOn = page.slice(page.indexOf('<div id="tailscale-on">'), page.indexOf('id="panel-ssh"'));
    expect([...page.matchAll(/data-scan>/g)].map((m) => m.index!).some((at) => at < page.indexOf('<div id="tailscale-on">') || at > page.indexOf('<div id="tailscale-on">') + tailscaleOn.length)).toBe(true);
    const ssh = panel("ssh");
    expectOrdered(ssh, ['id="address"', 'id="by-address"', 'id="web-address"', 'id="known-pcs"', 'id="ssh-pcs"']);
    expect(ssh).toMatch(/<button type="button" class="text-link" id="by-address"[^>]*data-ko="주소로 추가">Add by address</);
    expect(ssh).toMatch(/<form id="address-connect"[^>]*hidden>/);
    const heading = 'data-ko="이 폰이 연결한 PC">PCs this phone is on</h2>';
    for (const [tab, list, last] of [["relay", 'id="relay-pcs"', "data-scan"], ["tailscale", 'id="tailnet"', "data-scan"], ["ssh", 'id="ssh-pcs"', 'id="web-address"']] as const) {
      const shown = panel(tab);
      expect(shown.split(heading).length - 1).toBe(1);
      expect(shown.indexOf(list)).toBeGreaterThan(shown.lastIndexOf(last));
      expect(shown.lastIndexOf('class="pc-list"')).toBe(shown.indexOf(`${list} class="pc-list"`) + list.length + 1);
    }
    expect([...panel("relay").matchAll(/data-provider="(\w+)"/g)].map(([, p]) => p)).toEqual(["github", "google", "apple"]);
  });

  it("keeps the hosted-home offline column free of tabs/sign-in and ordered cleanly", () => {
    const page = layout("column");
    for (const n of ['role="tab"', "data-provider", "panel-relay", "Ovis relay", "Ovis 릴레이"]) expect([n, page.includes(n)]).toEqual([n, false]);
    expectOrdered(page, ['id="offline"', 'id="try-home"', 'id="direct-label"', 'id="web-address"', "data-scan", 'id="ssh-way"', 'id="address"', 'id="known-pcs"', 'id="pcs"']);
    expect(page).toMatch(/id="direct-label"[^>]*data-ko="주소로 직접 연결">Connect by address</);
    expect(page).toMatch(/id="offline-title"[^>]*data-ko="인터넷에 연결할 수 없어요"[^>]*>Can't connect to the internet</);
    expect(page.split('class="pc-list"').length - 1).toBe(2);
    expect(page).toMatch(/<button type="button" class="way" id="ssh-way" aria-expanded="false" aria-controls="ssh-add">/);
    expect(page).toMatch(/<div id="ssh-add"[^>]*hidden>/);
  });

  it("resolves Pretendard chunks, links the font, keeps .boot in index.html, and checks app copy", () => {
    withTempDir("pretendard-", (dir) => {
      writeTree(dir, { "demo/assets/PretendardVariable.subset.1-Ab12_x.woff2": "", "demo/assets/PretendardVariable.subset.10-Zz9.woff2": "", "demo/assets/index-Q1.js": "" });
      const face = (n: number) => `@font-face { src: url(./woff2-dynamic-subset/PretendardVariable.subset.${n}.woff2) format('woff2-variations'); }\n`;
      writeFileSync(join(dir, "source.css"), face(1) + face(10));
      expect(pretendardCss(join(dir, "source.css"), join(dir, "demo"))).toBe(
        "@font-face { src: url(./demo/assets/PretendardVariable.subset.1-Ab12_x.woff2) format('woff2-variations'); }\n" +
        "@font-face { src: url(./demo/assets/PretendardVariable.subset.10-Zz9.woff2) format('woff2-variations'); }\n");
      writeFileSync(join(dir, "source.css"), face(2));
      expect(() => pretendardCss(join(dir, "source.css"), join(dir, "demo"))).toThrow("the demo carries no PretendardVariable.subset.2.woff2");
    });
    expect(readApp("web/index.html")).toContain('<link rel="stylesheet" href="pretendard.css">');
    expect(readApp("web/shell.css")).toContain('--font-ui: "Pretendard Variable"');
    expect(readFileSync(join(import.meta.dir, "../index.html"), "utf8")).toMatch(/<div id="root">\s*<div class="boot"/);

    const texts = ["web/*.html", "web/*.js", "store/*.md", "ios/App/App/Info.plist", "ios/App/App/*.lproj/*.strings", "android/app/src/main/res/values*/*.xml"]
      .flatMap((p) => [...new Bun.Glob(p).scanSync({ cwd: APP })]);
    expect(texts.length).toBeGreaterThan(5);
    expect(texts.filter((f) => /Phone (&|&amp;|and) devices|폰 및 기기/.test(readApp(f)))).toEqual([]);
    expect(texts.filter((f) => readApp(f).includes("머신"))).toEqual([]);
    expect(readApp("ios/App/App/Info.plist")).toContain("Settings → Devices and PCs → Add a connection");
    expect(readApp("ios/App/App/ko.lproj/InfoPlist.strings")).toContain("설정 → 기기와 PC → 연결 추가");
    const formal = [...new Bun.Glob("*.{html,js}").scanSync({ cwd: join(APP, "web") })].flatMap((f) =>
      [...readApp(`web/${f}`).matchAll(/[가-힣]*(?:니다|니까)(?=[.,:?!)」"'\x60\s]|$)/gm)].map(([m]) => `${f}: ${m}`));
    expect(formal).toEqual([]);
  });
});

describe("shell.js helpers: providers, SSH, saved PCs, relay links, host checks, and errors", () => {
  it("lists known sign-in providers in app order and ignores malformed bodies", () => {
    expect(listedProviders({ providers: ["apple", "github"], device: ["github"] })).toEqual(["github", "apple"]);
    expect(listedProviders({ providers: ["google", "gitlab"], device: [] })).toEqual(["google"]);
    expect(listedProviders({ providers: [], device: [] })).toEqual([]);
    for (const body of [null, "github", {}, { providers: "github" }, { providers: ["google"] }]) expect(listedProviders(body)).toBeNull();
  });

  it("parses sshOrAddress, knownLogins, and sshDetails", () => {
    for (const [input, want] of [
      [" me@my-server.example.com ", { ssh: { user: "me", host: "my-server.example.com", port: 22 } }],
      ["pi@192.168.0.20:2222", { ssh: { user: "pi", host: "192.168.0.20", port: 2222 } }],
      ["ssh://dev@nas.tail1e211e.ts.net/", { ssh: { user: "dev", host: "nas.tail1e211e.ts.net", port: 22 } }],
      ["me@[fd7a:115c:a1e0::1]:22", { ssh: { user: "me", host: "fd7a:115c:a1e0::1", port: 22 } }],
    ] as const) expect(sshOrAddress(input)).toEqual(want);
    for (const text of ["https://my-pc.example.com", "https://my-pc.tailnet.ts.net", "http://me@my-pc:7317", "my-pc.local", "me@host:70000", "me@host/path", "demo"]) expect(sshOrAddress(text)).toEqual({ address: text });

    const from = { origin: "http://127.0.0.1:47320", user: "me", host: "desk.tail1e211e.ts.net", port: 22 };
    const known = {
      candidates: { pcs: [
        { name: "desk", destination: "desk.tail1e211e.ts.net", detail: "desk.tail1e211e.ts.net", source: "tailscale" },
        { name: "nas", destination: "nas.tail1e211e.ts.net", detail: "nas.tail1e211e.ts.net", source: "tailscale" },
        { name: "lab", destination: "lab", detail: "root@lab.example", source: "ssh_config" },
        { name: "bare", destination: "bare", detail: "bare.example", source: "ssh_config" },
        { name: "alias", destination: "alias", detail: null, source: "ssh_config" },
      ] },
      machines: { machines: [
        { kind: "ssh", name: "vps", target: { destination: "can@10.0.0.7", port: 2222 } },
        { kind: "ssh", name: "aliased", target: { destination: "vps" } },
        { kind: "relay", name: "far" },
        { kind: "ssh", name: "again", target: { destination: "root@lab.example" } },
      ] },
    };
    expect(knownLogins(known, from)).toEqual([
      { user: "me", host: "nas.tail1e211e.ts.net", port: 22, name: "nas", source: "tailscale" },
      { user: "root", host: "lab.example", port: 22, name: "lab", source: "ssh_config" },
      { user: "can", host: "10.0.0.7", port: 2222, name: "vps", source: "pc" },
    ]);
    expect(knownLogins(known, from, [{ user: "root", host: "LAB.example", port: 22 }]).map((l: { name: string }) => l.name)).toEqual(["nas", "vps"]);
    expect([knownLogins({ candidates: null, machines: { error: "x" } }, from), knownLogins(undefined, from)]).toEqual([[], []]);

    const pc = { origin: "http://127.0.0.2:47317", host: "studio.lan", port: 22, user: "me", auth: "phone-key", keyType: "", hostKeyAlgorithm: "ssh-ed25519", fingerprint: "SHA256:abc" };
    const details = sshDetails(pc), pasted = sshDetails({ ...pc, port: 2222, auth: "imported", keyType: "rsa 3072" }), tailscale = sshDetails({ ...pc, auth: "tailscale" }), forgotten = sshDetails({ ...pc, hostKeyAlgorithm: "", fingerprint: "" });
    expect([details.address, details.confirmed, details.hostKey.includes("ssh-ed25519 SHA256:abc")]).toEqual(["me@studio.lan", true, true]);
    expect([pasted.address, pasted.how.includes("rsa 3072"), pasted.how !== details.how]).toEqual(["me@studio.lan:2222", true, true]);
    expect([details.how, pasted.how]).not.toContain(tailscale.how);
    expect([forgotten.confirmed, forgotten.hostKey.includes("SHA256:")]).toEqual([false, false]);
  });

  it("partitions saved PCs across tabs and formats labels", () => {
    const relayPc = `https://app.ovis.sh/s/${SERVER_ID}/`;
    const saved = ["http://100.101.12.7:7317", "https://nas.tail1e211e.ts.net", "http://192.168.0.10:7317", relayPc, "https://app.ovis.sh", "http://127.0.0.1:41234", "not an address"];
    const names = { "http://100.101.12.7:7317": "home-server", "http://192.168.0.10:7317": "desk", [relayPc]: "Studio PC" };
    const ssh = { "http://127.0.0.1:41234": { label: "pi@nas" } };
    expect(tabPcs(saved, "relay", names, ssh)).toEqual([{ origin: relayPc, label: "Studio PC", way: "relay" }]);
    expect(tabPcs(saved, "tailscale", names, ssh)).toEqual([
      { origin: "http://100.101.12.7:7317", label: "home-server", way: "tailscale" },
      { origin: "https://nas.tail1e211e.ts.net", label: "nas", way: "tailscale" },
    ]);
    expect(tabPcs(saved, "ssh", names, ssh)).toEqual([
      { origin: "http://192.168.0.10:7317", label: "desk", way: "address" },
      { origin: "http://127.0.0.1:41234", label: "pi@nas", way: "ssh" },
      { origin: "not an address", label: "not an address", way: "broken" },
    ]);
    const listed = ["relay", "tailscale", "ssh"].flatMap((t) => tabPcs(saved, t, names, ssh).map((pc: { origin: string }) => pc.origin));
    expect(new Set(listed).size).toBe(listed.length);
    expect(new Set(listed)).toEqual(new Set(saved.filter((o) => o !== "https://app.ovis.sh")));
    for (const [origin, n, s, want] of [
      [relayPc, {}, {}, "0123456789ab"], ["https://nas.tail1e211e.ts.net", {}, {}, "nas"],
      ["http://100.101.12.7:7317", {}, {}, "100.101.12.7:7317"], ["http://192.168.0.10:7317", {}, {}, "192.168.0.10:7317"],
      ["http://127.0.0.1:41234", {}, ssh, "pi@nas"], [relayPc, names, {}, "Studio PC"],
    ] as const) expect(savedPcLabel(origin, n, s)).toBe(want);
  });

  it("parses valid relay pairing links and rejects foreign, sign-in-code, malformed, or non-PC URLs", () => {
    const scope = `https://app.ovis.sh/s/${SERVER_ID}/`, url = encodeOffer(offer, APP_ORIGIN), frag = url.split("#")[1]!;
    expect(APP_ORIGIN).toBe("https://app.ovis.sh");
    expect(link(url)).toEqual({ url, scope, name: "Studio PC" });
    const origin = "https://shell.example.ts.net:18921", { name: _, ...unnamed } = offer, customUrl = encodeOffer(unnamed, origin);
    expect(link(customUrl, origin)).toEqual({ url: customUrl, scope: `${origin}/s/${SERVER_ID}/`, name: undefined });
    expect(link(`${origin}/s/${SERVER_ID}#${customUrl.split("#")[1]}`, origin)).toEqual({ url: customUrl, scope: `${origin}/s/${SERVER_ID}/`, name: undefined });
    expect(link(customUrl)).toEqual({ error: "foreign-offer" });
    expect(link(scope)).toEqual({ url: scope, scope, name: undefined });
    expect(link(`${scope}#sign-in=github`)).toEqual({ url: `${scope}#sign-in=github`, scope, name: undefined });
    const json = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const other = "fedcba9876543210fedcba9876543210";
    for (const [cases, expected] of [
      [[`https://evil.example/s/${SERVER_ID}/#${frag}`, `https://evil.example/#${frag}`, `http://app.ovis.sh/s/${SERVER_ID}/#${frag}`, `https://app.ovis.sh.evil.example/s/${SERVER_ID}/#${frag}`, `https://app.ovis.sh:8443/s/${SERVER_ID}/#${frag}`, "https://evil.example/#offer="], { error: "foreign-offer" }],
      [["https://account.ovis.sh/link?code=ABCD-EFGH", "https://account-staging.example.workers.dev/link?code=WXYZ-2345", "http://127.0.0.1:8787/link?code=ABCD"], { error: "sign-in-code" }],
      [[`https://app.ovis.sh/s/${other}/#${frag}`, `${scope}#offer=`, `${scope}#offer=not*base64`, `${scope}#offer=${json([1])}`, `${scope}#offer=${json({ ...offer, v: 2 })}`, `${scope}#offer=${json({ ...offer, name: "x".repeat(65) })}`, `${scope}#offer=${"A".repeat(2049)}`], { error: "bad-offer" }],
      [[`${scope}#sign-in=`, `${scope}#sign-in=github&pane=w1`, `${scope}#sign-in=GitHub`, "https://app.ovis.sh/", `https://app.ovis.sh/s/${SERVER_ID.toUpperCase()}/`, `${scope}sw.js`, `${scope}#pair`], { error: "not-a-pc" }],
      [["https://account.ovis.sh/", "https://account.ovis.sh/link", "https://account.ovis.sh/link?code=abcd-efgh", "https://account.ovis.sh/link?code=ABCD&next=1", "https://pc.tail1234.ts.net", "100.64.0.1:7421/?pair=123456", "https://pc.example.com/#settings"], null],
    ] as const) {
      for (const text of cases) expect([text, link(text)]).toEqual([text, expected]);
    }
  });

  it("classifies loopback, tailnet, and home hosts (matching error.html) and formats distinct openFailure copy", () => {
    for (const [fn, yes, no] of [
      [loopbackHost, ["localhost:17531", "http://127.0.0.1:17531", "http://127.1.2.3/", "http://[::1]:7317", "https://app.localhost"], ["192.168.0.10:7317", "https://my-pc.tail1234.ts.net", "http://128.0.0.1/"]],
      [tailnetHost, ["100.64.0.1:7317", "100.127.255.1", "https://pc.tail1234.ts.net", "http://[fd7a:115c:a1e0::1]:7317"], ["100.63.0.1", "100.128.0.1", "192.168.0.10", "https://ts.net.example.com"]],
      [homeHost, ["192.168.0.10:7317", "10.0.2.2:7317", "172.20.1.1", "169.254.1.2", "100.64.0.1", "localhost:17531", "http://[fd00::1]:7317", "http://[fe80::1]/", "http://studio:7317", "https://pc.local", "https://pc.home.arpa", "https://pc.tail1234.ts.net"], ["https://herdr.theworld.codes", "8.8.8.8", "172.32.0.1", "100.128.0.1", "http://[2001:db8::1]/", "https://local.example.com"]],
    ] as const) {
      for (const t of yes) expect([t, fn(parseAddress(t).hostname)]).toEqual([t, true]);
      for (const t of no) expect([t, fn(parseAddress(t).hostname)]).toEqual([t, false]);
    }
    const source = readApp("web/error.html").match(/function homeHost\(hostname\) \{[\s\S]*?\n {4}\}\n/)?.[0];
    expect(source).toBeDefined();
    const pageHomeHost = new Function(`${source}; return homeHost;`)() as (h: string) => boolean;
    for (const h of ["192.168.0.10", "10.0.2.2", "172.16.0.1", "172.32.0.1", "169.254.1.2", "127.0.0.1", "100.64.0.1", "100.127.255.1", "100.128.0.1", "8.8.8.8", "localhost", "app.localhost", "[::1]", "[fd00::1]", "[fe80::1]", "[fd7a:115c:a1e0::1]", "[2001:db8::1]", "studio", "pc.local", "pc.lan", "pc.home.arpa", "pc.internal", "pc.tail1234.ts.net", "herdr.theworld.codes", "local.example.com"]) {
      expect([h, pageHomeHost(h)]).toEqual([h, homeHost(h)]);
    }
    const said = (addr: string, code: string | undefined, msg = "x") => { const u = parseAddress(addr)!; return openFailure(u, code, msg).replaceAll(u.host, "HOST").replaceAll(u.hostname, "HOST"); };
    expect(said("192.168.77.20:7317", "timeout")).not.toBe(said("https://herdr.example.com", "timeout"));
    expect(openFailure(parseAddress("192.168.77.20:7317"), "cancelled", "Cancelled")).toBe("");
    const codes = ["not-ovis", "refused", "timeout", "unknown-host", "no-answer"];
    for (const code of [...codes, undefined]) expect([code, said("192.168.77.20:7317", code).length > 0]).toEqual([code, true]);
    expect(new Set(codes.map((c) => said("192.168.77.20:7317", c))).size).toBe(codes.length);
    const plain = said("192.168.77.20:7317", "refused"), loop = said("127.0.0.2:7317", "refused");
    expect([loop.startsWith(plain), loop.length > plain.length]).toEqual([true, true]);
    for (const code of ["timeout", "unknown-host", "no-answer"]) {
      const home = said("http://desk.lan:7317", code), ts = said("http://desk.tail1234.ts.net:7317", code);
      expect([code, ts.startsWith(home), ts.length > home.length]).toEqual([code, true, true]);
    }
    expect(said("192.168.77.20:7317", undefined, "socket hang up")).toContain("socket hang up");
    expect(said("192.168.77.20:7317", "not-ovis", "HTTP 404")).toContain("HTTP 404");
    expect(said("192.168.77.20:7317", "not-ovis", "socket hang up")).not.toContain("socket hang up");
  });
});

describe("the hosted origin and bundled shell checks for native builds", () => {
  const preview = "https://relay-0510.ovis-app.pages.dev";
  const carryShell = (carried: string, provenance: Record<string, unknown> = { source: "checkout" }) => writeTree(carried, {
    "shell/index.html": '<!doctype html><html><head><meta name="ovis-shell" content="relay" />\n<script type="module" src="/assets/index-0123456789.js"></script>\n<link rel="stylesheet" href="/assets/index-abcdefghij.css"></head></html>',
    "shell/assets/index-0123456789.js": "export {};", "shell/assets/index-abcdefghij.css": "", "shell/render.html": "<!doctype html>",
    "shell-policy.json": `${JSON.stringify(shellPolicies())}\n`, "shell-provenance.json": `${JSON.stringify(provenance)}\n`,
  });
  const released = { source: "release", tag: "v0.5.10", sha256: "0".repeat(64), revision: "abc", dirty: false };
  const checkHosted = (...args: string[]) => spawnSync("sh", [join(APP, "ios/check-hosted-origin.sh"), ...args], { encoding: "utf8" });

  it("validates appOrigin, appHome, and writes/removes native origin config files", () => {
    for (const [v, want] of [[undefined, null], ["", null], [preview, preview], ["https://shell.example.ts.net:8443", "https://shell.example.ts.net:8443"], ["https://100.64.0.1:8443", "https://100.64.0.1:8443"]] as const) expect(appOrigin(v)).toBe(want);
    for (const t of ["http://relay-0510.ovis-app.pages.dev", `${preview}/`, `${preview}/s/`, "https://Relay.example", "https://app.ovis.sh:443", "relay-0510.ovis-app.pages.dev"]) expect(() => appOrigin(t)).toThrow("OVIS_APP_URL must be an https origin with no path");
    for (const t of ['https://stage"blue.example', "https://stage$(channel).example", "https://[::1]", "https://stage_blue.example"]) expect(() => appOrigin(t)).toThrow("OVIS_APP_URL's host must be a DNS name or an IPv4 address");
    for (const [v, acct, want] of [[undefined, true, "hosted"], ["", true, "hosted"], ["hosted", true, "hosted"], ["bundled", true, "bundled"], [undefined, false, "bundled"], ["hosted", false, "hosted"]] as const) expect(appHome(v, acct)).toBe(want);
    for (const t of ["Bundled", "local", "0", "true"]) expect(() => appHome(t, true)).toThrow("OVIS_APP_HOME must be hosted or bundled");

    withTempDir("hosted-origin-", (dir) => {
      mkdirSync(join(dir, "android/app"), { recursive: true });
      mkdirSync(join(dir, "ios"), { recursive: true });
      const android = join(dir, "android/app/hosted-origin.properties"), ios = join(dir, "ios/hosted-origin.generated.xcconfig");
      writeNativeOrigin(dir, preview);
      expect([readFileSync(android, "utf8"), readFileSync(ios, "utf8")]).toEqual([`appOrigin=${preview}\n`, "OVIS_APP_ORIGIN = https:/$()/relay-0510.ovis-app.pages.dev\n"]);
      writeNativeOrigin(dir, preview, "bundled");
      expect([readFileSync(android, "utf8"), readFileSync(ios, "utf8")]).toEqual([`appOrigin=${preview}\nappHome=bundled\n`, "OVIS_APP_ORIGIN = https:/$()/relay-0510.ovis-app.pages.dev\nOVIS_APP_HOME = bundled\n"]);
      writeNativeOrigin(dir, null, "bundled");
      expect([readFileSync(android, "utf8"), readFileSync(ios, "utf8")]).toEqual(["appHome=bundled\n", "OVIS_APP_HOME = bundled\n"]);
      writeNativeOrigin(dir, preview, "hosted");
      expect(readFileSync(android, "utf8")).toBe(`appOrigin=${preview}\n`);
      for (const home of [undefined, "hosted"] as const) {
        writeNativeOrigin(dir, null, home);
        expect([existsSync(android), existsSync(ios)]).toEqual([false, false]);
      }
    });
  });

  it("checks iOS hosted-origin, shell mode, whole-shell validation, and release provenance", () => withTempDir("app-shell-ios-", (dir) => {
    const shellJs = join(dir, "shell.js"), carried = join(dir, "bundled-shell");
    const check = (origin: string, home: string, shell: string, action = "build", bundle = "sh.ovis.app", js = shellJs) => checkHosted(js, origin, home, shell, carried, action, bundle);
    const chk = (shell: string, action = "build", bundle = "sh.ovis.app") => check("https://app.ovis.sh", "hosted", shell, action, bundle);
    writeFileSync(shellJs, `export const ACCOUNT_SIGN_IN = true;\nexport const APP_ORIGIN = ${JSON.stringify(preview)};\nexport const APP_HOME = "hosted";\n`);
    expect(check(preview, "hosted", "hosted").status).toBe(0);
    expect(check("https://app.ovis.sh", "hosted", "hosted")).toMatchObject({ status: 1, stdout: expect.stringContaining(`error: ${shellJs} names ${preview} and OVIS_APP_ORIGIN is https://app.ovis.sh`) });
    expect(check("https://app.ovis.sh", "hosted", "hosted", "build", "sh.ovis.app", join(dir, "none.js"))).toMatchObject({ status: 1, stdout: expect.stringContaining("names no hosted origin") });
    expect(check(preview, "bundled", "hosted")).toMatchObject({ status: 1, stdout: expect.stringContaining(`error: ${shellJs} was built for the hosted first screen and OVIS_APP_HOME is bundled`) });
    writeFileSync(join(dir, "bundled.js"), `export const APP_ORIGIN = ${JSON.stringify(preview)};\nexport const APP_HOME = "bundled";\n`);
    expect([check(preview, "bundled", "hosted", "build", "sh.ovis.app", join(dir, "bundled.js")).status, check(preview, "hosted", "hosted", "build", "sh.ovis.app", join(dir, "bundled.js")).status]).toEqual([0, 1]);
    writeFileSync(join(dir, "older.js"), `export const APP_ORIGIN = ${JSON.stringify(preview)};\n`);
    expect(check(preview, "hosted", "hosted", "build", "sh.ovis.app", join(dir, "older.js"))).toMatchObject({ status: 1, stdout: expect.stringContaining("was built for no first screen") });

    writeFileSync(shellJs, 'export const APP_ORIGIN = "https://app.ovis.sh";\nexport const APP_HOME = "hosted";\n');
    expect(chk("bundled")).toMatchObject({ status: 1, stdout: expect.stringContaining(`error: OVIS_APP_SHELL is bundled and ${carried} holds no shell/index.html`) });
    carryShell(carried);
    expect(chk("bundled")).toMatchObject({ status: 0, stdout: "" });
    for (const missing of ["shell/render.html", "shell-policy.json"]) {
      carryShell(carried);
      rmSync(join(carried, missing));
      expect(chk("bundled").stdout).toContain(`holds no ${missing}`);
    }
    carryShell(carried);
    expect(chk("hosted", "build", "sh.ovis.app.previewqa")).toMatchObject({ status: 1, stdout: expect.stringContaining(`error: OVIS_APP_SHELL is hosted and ${carried} still holds a shell from another run`) });
    rmSync(carried, { recursive: true });
    expect([chk("hosted").status, existsSync(carried), chk("hosted", "build", "sh.ovis.app.previewqa").status, chk("hosted", "install", "sh.ovis.app.previewqa").status]).toEqual([0, false, 0, 0]);
    expect(chk("hosted", "install")).toMatchObject({ status: 1, stdout: expect.stringContaining("error: this archive of sh.ovis.app would load the shell from the network") });

    const broken = (how: () => void, says: string) => {
      rmSync(carried, { recursive: true, force: true });
      carryShell(carried);
      how();
      const r = chk("bundled", "build", "sh.ovis.app.previewqa");
      expect([r.status, r.stdout.includes(says)]).toEqual([1, true]);
    };
    const policies = shellPolicies();
    broken(() => writeFileSync(join(carried, "shell/index.html"), "<!doctype html><title>Connect a PC</title>"), "index.html is not the shell's");
    for (const asset of ["assets/index-0123456789.js", "assets/index-abcdefghij.css"]) broken(() => rmSync(join(carried, "shell", asset)), `the carried shell lacks ${asset}`);
    for (const text of ["", "{}", "not json", JSON.stringify({ page: policies.page }), JSON.stringify({ render: policies.render, page: policies.page }),
      JSON.stringify({ page: policies.page, render: "default-src 'none'" }), JSON.stringify({ page: policies.page, render: "default-src 'none'; report-uri /sandbox" }),
      JSON.stringify({ page: "", render: policies.render }), JSON.stringify(policies, null, 2)]) broken(() => writeFileSync(join(carried, "shell-policy.json"), text), "does not hold the shell's two policies, or its render policy has no sandbox");
    for (const render of ["sandbox allow-scripts allow-same-origin; default-src 'none'", "default-src 'none'; Sandbox Allow-Same-Origin", "sandbox allow-same-origin"]) broken(() => writeFileSync(join(carried, "shell-policy.json"), JSON.stringify({ page: policies.page, render })), "has allow-same-origin in its sandbox");
    rmSync(carried, { recursive: true, force: true });
    carryShell(carried);
    writeFileSync(join(carried, "shell-policy.json"), JSON.stringify({ page: policies.page, render: "sandbox allow-scripts; report-uri /allow-same-origin" }));
    expect([chk("bundled", "build", "sh.ovis.app.previewqa").status, policies.render.startsWith("sandbox allow-scripts;"), policies.render.includes("allow-same-origin")]).toEqual([0, true, false]);

    carryShell(carried, released);
    expect(chk("bundled", "install", "sh.ovis.app").status).toBe(0);
    for (const proof of [{ source: "checkout" }, { source: "folder" }, { source: "release", tag: "v0.5.10" }, { source: "release", tag: "main", sha256: "0".repeat(64) }, { source: "release", tag: "v0.5.10", sha256: "abc" }]) {
      carryShell(carried, proof);
      expect(chk("bundled", "install", "sh.ovis.app")).toMatchObject({ status: 1, stdout: expect.stringContaining("error: this archive of sh.ovis.app carries a shell that is no release's") });
      expect([chk("bundled", "build", "sh.ovis.app").status, chk("bundled", "install", "sh.ovis.app.previewqa").status]).toEqual([0, 0]);
    }
    rmSync(join(carried, "shell-provenance.json"));
    expect(chk("bundled", "install", "sh.ovis.app").status).toBe(1);
    const from = join(dir, "dist-shell"), packed = join(dir, "packed");
    writeTree(from, { "index.html": `<!doctype html><html><head>${SHELL_META}<script type="module" src="/assets/index-0123456789.js"></script></head></html>`, "assets/index-0123456789.js": "export {};", "render.html": "<!doctype html>", "manifest.webmanifest": "{}", "_headers": shellHeaders() });
    packShell(from, packed, { source: "release", tag: "v0.5.10", sha256: "f".repeat(64) }, { floor: 0 });
    rmSync(carried, { recursive: true });
    cpSync(packed, carried, { recursive: true });
    expect(chk("bundled", "install", "sh.ovis.app")).toMatchObject({ status: 0, stdout: "" });

    writeFileSync(shellJs, 'export const APP_ORIGIN = "https://localhost:8443";\nexport const APP_HOME = "hosted";\n');
    expect(check("https://localhost:8443", "hosted", "bundled")).toMatchObject({ status: 1, stdout: expect.stringContaining("the app's own pages are at that host") });
    expect(check("https://localhost:8443", "hosted", "")).toMatchObject({ status: 1, stdout: expect.stringContaining("error: OVIS_APP_SHELL is empty: it is bundled or hosted") });
  }), 30_000);

  it("carries the packed shell into iOS App.app under .shellpage and cleans stale copies", () => withTempDir("app-shell-carry-", (dir) => {
    const carry = (shell: string, action = "build") => spawnSync("sh", [join(APP, "ios/carry-shell.sh"), shell, join(dir, "bundled-shell"), join(dir, "App.app"), action], { encoding: "utf8" });
    const inApp = (file: string) => join(dir, "App.app/bundled-shell", file);
    carryShell(join(dir, "bundled-shell"));
    mkdirSync(join(dir, "App.app"));
    expect(carry("bundled").status).toBe(0);
    expect(readApp("ios/OvisHomeCore/Sources/OvisHomeCore/Shell.swift")).toContain('public static let documentExtension = "shellpage"');
    expect(readFileSync(inApp("shell/index.shellpage"), "utf8")).toContain('<meta name="ovis-shell"');
    expect(readFileSync(inApp("shell/render.shellpage"), "utf8")).toBe("<!doctype html>");
    expect([existsSync(inApp("shell/index.html")), existsSync(inApp("shell/render.html")), readFileSync(inApp("shell/assets/index-0123456789.js"), "utf8"), existsSync(inApp("shell-policy.json")), existsSync(join(dir, "bundled-shell/shell/render.html"))]).toEqual([false, false, "export {};", true, true]);
    rmSync(join(dir, "bundled-shell/shell/assets/index-abcdefghij.css"));
    expect([carry("bundled").status, existsSync(inApp("shell/assets/index-abcdefghij.css")), existsSync(inApp("bundled-shell"))]).toEqual([0, false, false]);
    writeFileSync(inApp("left-by-the-build"), "");
    expect([carry("bundled", "indexbuild").status, existsSync(inApp("left-by-the-build")), carry("hosted", "indexbuild").status, existsSync(inApp("shell/index.shellpage"))]).toEqual([0, true, 0, true]);
    expect(readApp("ios/App/App.xcodeproj/project.pbxproj")).toContain('\\"$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH\\" \\"$ACTION\\"');
    writeFileSync(join(dir, "bundled-shell/shell/other.html"), "<!doctype html>");
    expect(carry("bundled")).toMatchObject({ status: 1, stdout: expect.stringContaining("holds a page the app does not know how to answer") });
    rmSync(join(dir, "bundled-shell/shell/other.html"));
    expect([carry("hosted").status, existsSync(inApp(""))]).toEqual([0, false]);
    rmSync(join(dir, "bundled-shell"), { recursive: true });
    expect(carry("bundled")).toMatchObject({ status: 1, stdout: expect.stringContaining("error: could not copy") });
  }));

  it("fails app/ios/check.sh on any failing test, compile, or check", () => withTempDir("ios-checks-", (dir) => {
    writeShBin(dir, {
      swift: 'case "$*" in *"$FAIL_PACKAGE"*) [ -n "$FAIL_PACKAGE" ] && { echo "XCTAssertEqual failed"; exit 1; };; esac\necho "\t Executed 3 tests, with 0 failures (0 unexpected) in 0.001 (0.002) seconds"',
      swiftc: 'for last; do :; done\ncase "$last" in */"$FAIL_COMPILE") echo "error: cannot find \'x\' in scope"; exit 1;; esac\nif [ "$(basename "$last")" = "$FAIL_RUN" ]; then printf \'#!/bin/sh\\necho "FAIL one check"\\nexit 1\\n\' > "$last"; else printf \'#!/bin/sh\\necho "all passed"\\n\' > "$last"; fi\nchmod +x "$last"',
    });
    const run = (env: Record<string, string> = {}) => spawnSync("sh", [join(APP, "ios/check.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}`, FAIL_PACKAGE: "", FAIL_COMPILE: "", FAIL_RUN: "", ...env } });
    const passed = run();
    expect([passed.status, passed.stdout.includes("the iOS app's checks passed"), passed.stdout.split("Executed 3 tests").length - 1]).toEqual([0, true, 3]);
    for (const [env, says] of [
      [{ FAIL_PACKAGE: "OvisHomeCore" }, "error: OvisHomeCore's tests failed"],
      [{ FAIL_PACKAGE: "OvisPushCore" }, "error: OvisPushCore's tests failed"],
      [{ FAIL_COMPILE: "scope" }, "error: compiling the ScopePath check failed"],
      [{ FAIL_COMPILE: "watch" }, "error: compiling the OpeningWatch check failed"],
      [{ FAIL_RUN: "scope" }, "error: the ScopePath check failed"],
      [{ FAIL_RUN: "watch" }, "error: the OpeningWatch check failed"],
    ] as const) {
      const failed = run(env);
      expect([failed.status, failed.stdout.includes(says), failed.stdout.includes("the iOS app's checks passed")]).toEqual([1, true, false]);
    }
  }));

  it("wires xcconfig, Info.plist, Xcode build phases, Gradle, and stuck-shell UI together", () => {
    const xcconfig = readApp("ios/hosted-origin.xcconfig"), plist = readApp("ios/App/App/Info.plist"), project = readApp("ios/App/App.xcodeproj/project.pbxproj"), gradle = readApp("android/app/build.gradle"), connectJs = readApp("web/connect.js");
    expect([APP_ORIGIN, APP_HOME]).toEqual(["https://app.ovis.sh", "hosted"]);
    expect(xcconfig).toMatch(/^OVIS_APP_SHELL = bundled$/m);
    expect(xcconfig.indexOf("OVIS_APP_SHELL = bundled")).toBeLessThan(xcconfig.indexOf("#include?"));
    expect(xcconfig).toMatch(/^OVIS_APP_HOME = hosted\n#include\? "hosted-origin\.generated\.xcconfig"/m);
    expect(xcconfig).toContain("OVIS_APP_ORIGIN = https:/$()/app.ovis.sh\n");
    for (const [k, v] of [["OvisAppShell", "OVIS_APP_SHELL"], ["OvisAppHome", "OVIS_APP_HOME"], ["OvisAppOrigin", "OVIS_APP_ORIGIN"]] as const) expect(plist).toMatch(new RegExp(`<key>${k}</key>\\s*<string>\\$\\(${v}\\)</string>`));
    expect(join("ios/App", "../..", SHELL_ASSETS)).toBe(SHELL_ASSETS);
    expect(project).toContain(`check-hosted-origin.sh\\" \\"$SRCROOT/App/public/shell.js\\" \\"$OVIS_APP_ORIGIN\\" \\"$OVIS_APP_HOME\\" \\"$OVIS_APP_SHELL\\" \\"$SRCROOT/../../${SHELL_ASSETS}\\" \\"$ACTION\\" \\"$PRODUCT_BUNDLE_IDENTIFIER\\"`);
    expect(project).toContain(`carry-shell.sh\\" \\"$OVIS_APP_SHELL\\" \\"$SRCROOT/../../${SHELL_ASSETS}\\" \\"$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH\\"`);
    expect(project).not.toContain('lastKnownFileType = folder; path = "bundled-shell"');
    const phases = /504EC3031FED79650016851F \/\* App \*\/ = \{[^}]*buildPhases = \(([^)]*)\)/.exec(project)?.[1] ?? "";
    expect(phases.indexOf("/* Check the hosted origin */")).toBeLessThan(phases.indexOf("/* Sources */"));
    expect(phases.indexOf("/* Resources */")).toBeGreaterThan(-1);
    expect(phases.indexOf("/* Resources */")).toBeLessThan(phases.indexOf("/* Carry the shell */"));
    const ref = /(\w+) \/\* hosted-origin\.xcconfig \*\/ = \{isa = PBXFileReference;[^}]*path = \.\.\/hosted-origin\.xcconfig;/.exec(project)?.[1];
    expect(ref).toBeDefined();
    expect(project.split(`baseConfigurationReference = ${ref} /* hosted-origin.xcconfig */;`).length - 1).toBe(2);
    const phase = /(\w+) \/\* Check the hosted origin \*\/ = \{\s*isa = PBXShellScriptBuildPhase;[^}]*check-hosted-origin\.sh/.exec(project)?.[1];
    expect(phase).toBeDefined();
    expect(phases).toContain(`${phase} /* Check the hosted origin */`);
    for (const needle of ['getProperty("appHome", "hosted") != "bundled"', 'buildConfigField "boolean", "HOME_HOSTED", "${homeHosted}"', 'file("hosted-origin.properties")', 'getProperty("appOrigin", "https://app.ovis.sh")', 'file("src/main/assets/public/shell.js")', "export const APP_HOME = "]) expect(gradle).toContain(needle);
    for (const needle of ["const stuck = state.stuck === true;", 't("Ovis\'s own screens did not open here", "Ovis 화면이 열리지 않았어요")', 'document.getElementById("try-home").hidden = stuck && !fallback;']) expect(connectJs).toContain(needle);
    expect(readApp("ios/App/App/HerdrShellPlugin.swift")).toContain('"stuck": PCStore.shellStuck');
  });
});
