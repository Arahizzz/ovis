import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { appContext } from "./app-context.ts";
import { chromePath } from "./chrome-path.ts";

const WEB = new URL("../app/web/", import.meta.url);
const noBrowser = !existsSync(chromePath());
setDefaultTimeout(20_000);

let browser: Browser;
let context: BrowserContext | undefined;
let page: Page;
let thrown: string[] = [];
beforeAll(async () => { if (!noBrowser) browser = await chromium.launch({ executablePath: chromePath(), args: ["--no-sandbox", "--disable-dev-shm-usage"] }); });
afterEach(async () => {
  await context?.close();
  context = undefined;
  expect(thrown).toEqual([]);
  thrown = [];
});
afterAll(async () => { await browser?.close(); });

const SCOPE = "https://app.ovis.sh/s/0123456789abcdef0123456789abcdef/";
const HOSTED = "https://app.ovis.sh";
const SSH_PC = { origin: "http://127.0.0.1:47320", label: "me@studio", user: "me", host: "studio.lan", port: 22, auth: "phone-key", keyType: "", hostKeyAlgorithm: "ssh-ed25519", fingerprint: "SHA256:abc" };

interface Options {
  readonly home?: "hosted" | "bundled";
  readonly account?: boolean;
  readonly state?: Record<string, unknown>;
  readonly locale?: string;
  readonly platform?: "ios" | "android";
  readonly ssh?: readonly Record<string, unknown>[];
  readonly answers?: Record<string, unknown>;
  readonly sshAnswers?: Record<string, unknown>;
}

async function openAppPage(pathname: "/index.html" | "/error.html", saved: string[], options: Options = {}) {
  const { home = "hosted", account = true, state = {}, locale = "en-US", platform = "ios", ssh, answers = {}, sshAnswers = {} } = options;
  await context?.close();
  context = await appContext(browser, { locale });
  page = await context.newPage();
  page.on("pageerror", (error) => thrown.push(error.message));
  const isChooser = pathname === "/index.html";
  await page.addInitScript(({ isChooser, saved, state, platform, ssh, answers, sshAnswers }) => {
    const headers = [{ name: "HerdrShell", methods: [] }, ...(isChooser && ssh ? [{ name: "OvisSsh", methods: [] }] : [])];
    const calls: string[] = [];
    Object.assign(window, { calls, Capacitor: { PluginHeaders: headers, getPlatform: () => platform, nativePromise: async (plugin: string, method: string, args: Record<string, unknown> = {}) => {
      calls.push(`${plugin}.${method} ${JSON.stringify(args)}`);
      if (plugin === "HerdrShell" && method === "getState") return isChooser ? { saved, names: {}, ...state } : state;
      if (plugin === "HerdrShell" && method in answers) return answers[method];
      if (plugin === "OvisSsh" && method === "list") return { pcs: ssh ?? [] };
      if (plugin === "OvisSsh" && method in sshAnswers) return sshAnswers[method];
      if (plugin === "OvisSsh" && method === "known") throw new Error("no answer");
      return {};
    } } });
  }, { isChooser, saved, state, platform, ssh, answers, sshAnswers });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "chooser.test") return isChooser ? route.fulfill({ json: { providers: ["github", "apple"], device: ["github"] } }) : route.fulfill({ status: 404 });
    if (isChooser && url.pathname === "/demo/index.html") return route.fulfill({ contentType: "text/html", body: "<title>demo</title>" });
    const file = Bun.file(new URL(`.${url.pathname}`, WEB));
    if (!(await file.exists())) return route.fulfill({ status: 404 });
    let text = await file.text();
    if (isChooser && url.pathname === "/shell.js") {
      if (!account) text = text.replace("ACCOUNT_SIGN_IN = true", "ACCOUNT_SIGN_IN = false");
      if (home !== "hosted") text = text.replace('APP_HOME = "hosted"', `APP_HOME = "${home}"`);
    }
    return route.fulfill({ contentType: file.type, body: text });
  });
  await page.goto(`https://chooser.test${pathname}`);
  if (isChooser) await page.locator("#connect-screen > *").first().waitFor({ timeout: 5_000 });
  else await page.waitForFunction(() => !document.getElementById("offline")!.hidden || !/^(The app could not open it\.|앱이 PC를 열지 못했어요\.)$/.test(document.getElementById("what")!.textContent ?? ""), null, { timeout: 5_000 });
}
const chooser = (saved: string[], options: Options = {}) => openAppPage("/index.html", saved, options);
const errorPage = (state: Record<string, unknown>, locale = "en-US") => openAppPage("/error.html", [], { state, locale });
const shownText = () => page.evaluate(() => document.body.innerText);

async function called(prefix: string, press?: () => Promise<void>): Promise<string> {
  const from = press ? await page.evaluate(() => (window as unknown as { calls: string[] }).calls.length) : 0;
  await press?.();
  const found = await page.waitForFunction(([p, f]) => (window as unknown as { calls: string[] }).calls.slice(f).find((c) => c.startsWith(p)) ?? false, [prefix, from] as const, { timeout: 5_000 });
  return `call:${await found.jsonValue()}`;
}
const asked = async (press: () => Promise<void>) => (await called("HerdrShell.", press)).replace(/^call:HerdrShell\.(\w+).*$/, "asked:$1");

describe("standing in for the hosted screen (a hosted-home build)", () => {
  test.skipIf(noBrowser)("is one column: no tabs, no sign-in, address field, QR and SSH, then every saved PC", async () => {
    await chooser(["https://desk.example.ts.net", "http://192.168.0.12:7421", SCOPE, SSH_PC.origin], { state: { fallback: true, names: { [SCOPE]: "Studio PC" } }, ssh: [SSH_PC] });
    await page.locator("#pcs li").first().waitFor({ timeout: 5_000 });
    expect([await page.locator('[role="tab"]').count(), await page.locator("[data-provider]").count(), await page.getByText("Ovis relay").count()]).toEqual([0, 0, 0]);
    const order = await page.evaluate(() => ["#offline", "#web-address", "[data-scan]", "#ssh-way", "#pcs"].map((s) => document.querySelector(s)).map((el, i, all) => i === 0 || (all[i - 1]!.compareDocumentPosition(el!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0));
    expect(order).toEqual([true, true, true, true, true]);
    expect(await page.locator("#pcs > li:not(.manage-row) .pc-name").allTextContents()).toEqual(["Studio PC", "desk", "192.168.0.12:7421", "me@studio"]);
    expect(await page.locator("#pcs .pc-tag").allTextContents()).toEqual(["Relay", "Tailscale", "Address", "SSH"]);
    for (const name of ["Forget desk", "Forget Studio PC", "Manage me@studio"]) expect(await page.getByRole("button", { name, exact: true }).count()).toBe(1);
  });

  test.skipIf(noBrowser)("shows offline copy (EN and KO), QR scan, and Try again asks for the hosted screen", async () => {
    await chooser([], { state: { fallback: true } });
    await page.locator("#offline").waitFor({ state: "visible", timeout: 5_000 });
    expect([await page.locator("#offline-title").textContent(), await page.locator("#title").isVisible()]).toEqual(["Can't connect to the internet", false]);
    expect([await page.locator("[data-scan]").count(), await page.locator("[data-scan] .way-title").textContent()]).toEqual([1, "Scan a QR code"]);
    expect(await asked(() => page.getByRole("button", { name: "Try again", exact: true }).click())).toBe("asked:goHome");

    await chooser([], { state: { fallback: true }, locale: "ko-KR" });
    await page.locator("#offline").waitFor({ state: "visible", timeout: 5_000 });
    expect([await page.locator("#offline-title").textContent(), await page.locator("#try-home").textContent(), await page.locator("#direct-label").textContent(), await page.locator("#ssh-way .way-title").textContent()])
      .toEqual(["인터넷에 연결할 수 없어요", "다시 시도", "주소로 직접 연결", "SSH로 연결"]);
  });

  test.skipIf(noBrowser)("opens typed address (warning once on public http), demo, saved relay PC, and broken-preceded HTTP PC", async () => {
    await chooser([], { state: { fallback: true } });
    await page.locator("#web-address").fill("http://desk.example.org:7317");
    await page.locator("#web-address").press("Enter");
    await page.locator("#error").filter({ hasText: "plain http" }).waitFor({ timeout: 5_000 });
    expect(await called("HerdrShell.open", () => page.locator("#web-address").press("Enter"))).toContain('"url":"http://desk.example.org:7317/"');

    await page.locator("#web-address").fill("demo");
    expect(await asked(() => page.locator("#web-address").press("Enter"))).toBe("asked:openDemo");
    expect(new URL(page.url()).pathname).toBe("/index.html");

    await chooser([SCOPE], { state: { fallback: true } });
    const relayRow = page.getByRole("button", { name: "Open 0123456789ab", exact: true });
    await relayRow.waitFor({ timeout: 5_000 });
    expect(await called("HerdrShell.open", () => relayRow.click())).toContain(`"url":"${SCOPE}#picked"`);

    const pc = "http://desk.example.org:7317";
    await chooser(["not an address", pc], { state: { fallback: true } });
    const row = page.getByRole("button", { name: "Open desk.example.org:7317", exact: true });
    await row.waitFor({ timeout: 5_000 });
    expect(await called("HerdrShell.open", () => row.click())).toContain(`"url":"${pc}/"`);
  });

  test.skipIf(noBrowser)("opens SSH setup from its row, ignores takeSshSetup, and handles Manage, failed key removal, and live regions", async () => {
    await chooser([], { state: { fallback: true }, ssh: [] });
    const way = page.locator("#ssh-way");
    expect(await way.getAttribute("aria-expanded")).toBe("false");
    await way.click();
    await page.locator("#address").fill("me@studio.lan:2222");
    expect(await called("OvisSsh.add", () => page.locator("#address").press("Enter"))).toBe('call:OvisSsh.add {"user":"me","host":"studio.lan","port":2222}');

    await chooser([], { state: { back: "home" }, ssh: [], answers: { takeSshSetup: { asked: true, target: "me@studio.lan" } } });
    await page.locator("#pcs-section").waitFor({ state: "attached", timeout: 5_000 });
    expect(await page.evaluate(() => (window as unknown as { calls: string[] }).calls.filter((c) => /takeSshSetup|OvisSsh\.add/.test(c)))).toEqual([]);
    expect(await page.locator("#ssh-add").isVisible()).toBe(false);

    const others = Array.from({ length: 12 }, (_, n) => `http://192.168.0.${n + 10}:7421`);
    await chooser([...others, SSH_PC.origin], { state: { manage: true, back: "home", last: SSH_PC.origin }, ssh: [SSH_PC], sshAnswers: { remove: { remote: "failed", reason: "no route" } } });
    const panel = page.locator(".manage");
    await panel.waitFor({ state: "visible", timeout: 5_000 });
    expect([await page.getByRole("button", { name: "Manage me@studio", exact: true }).getAttribute("aria-expanded"), await page.locator("#back-to-pc").isVisible()]).toEqual(["true", true]);
    for (const action of ["Rename", "Show this phone's key", "Set up again", "Forget host key", "Remove"]) expect([action, await panel.getByRole("button", { name: action, exact: true }).count()]).toEqual([action, 1]);
    const live = await page.evaluate(() => ["#feedback", ".status", "#status-text", ".manage .said"].map((s) => [s, getComputedStyle(document.querySelector(s)!).display]));
    for (const [sel, display] of live) expect([sel, display]).not.toEqual([sel, "none"]);
    await panel.getByRole("button", { name: "Remove", exact: true }).click();
    await panel.getByRole("button", { name: "Remove", exact: true }).last().click();
    const error = page.locator("#error");
    await error.filter({ hasText: "could not be taken out of the PC" }).waitFor({ timeout: 5_000 });
    expect([await page.evaluate(() => document.getElementById("pcs-section")!.nextElementSibling?.id), await error.isVisible()]).toEqual(["feedback", true]);
  });

  test.skipIf(noBrowser)("handles Back navigation for choosing, hosted-home, and non-choosing current PC", async () => {
    const pc = "https://desk.example.ts.net";
    const back = () => page.locator("#back-to-pc");
    await chooser([pc], { state: { fallback: true, current: pc, choosing: true, back: "current" } });
    await back().waitFor({ state: "visible", timeout: 5_000 });
    expect([await back().textContent(), await page.locator("#pcs .pc-on").textContent(), await asked(() => back().click())]).toEqual(["‹ desk", "In use now", "asked:backToCurrent"]);

    await chooser([], { state: { back: "home" } });
    await back().waitFor({ state: "visible", timeout: 5_000 });
    expect([await back().getAttribute("aria-label"), await page.locator("#offline").isVisible(), await page.locator("#title").textContent(), await asked(() => back().click())])
      .toEqual(["Back to Connect a PC", false, "Connect a PC", "asked:goHome"]);

    await chooser([pc], { state: { current: pc, choosing: false, back: "current" } });
    await back().waitFor({ state: "visible", timeout: 5_000 });
    expect([await back().textContent(), await back().getAttribute("aria-label"), await asked(() => back().click())]).toEqual(["‹ desk", "Back to desk", "asked:backToCurrent"]);
  });

  test.skipIf(noBrowser)("shows Android Tailscale-off prompt when a Tailscale address is typed or listed", async () => {
    await chooser([], { state: { fallback: true }, platform: "android", answers: { tailscale: { on: false } } });
    await called("HerdrShell.tailscale");
    const off = page.locator("#tailscale-off");
    expect(await off.isVisible()).toBe(false);
    await page.locator("#web-address").fill("desk.tail1234.ts.net");
    await off.waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.locator("#web-address").isVisible()).toBe(true);
    expect(await asked(() => off.getByRole("button", { name: "Open Tailscale", exact: true }).click())).toBe("asked:openTailscale");

    await chooser(["https://desk.tail1234.ts.net"], { state: { fallback: true }, platform: "android", answers: { tailscale: { on: false } } });
    await page.locator("#tailscale-off").waitFor({ state: "visible", timeout: 5_000 });
  });
});

describe("tabbed chooser (no-account hosted fallback and bundled-home build)", () => {
  test.skipIf(noBrowser)("keeps two tabs without account, and three tabs with sign-ins (EN/KO) in bundled-home", async () => {
    await chooser([], { account: false, state: { fallback: true } });
    await page.locator("#offline").waitFor({ state: "visible", timeout: 5_000 });
    expect([await page.locator('[role="tab"]:visible').count(), await page.locator("#tab-tailscale").getAttribute("aria-selected"), await page.locator("#offline-title").textContent(), await asked(() => page.locator("#try-home").click())])
      .toEqual([2, "true", "Can't connect to the internet", "asked:goHome"]);

    await chooser([], { home: "bundled", account: false });
    expect([await page.locator('[role="tab"]:visible').count(), await page.locator("#tab-tailscale").getAttribute("aria-selected")]).toEqual([2, "true"]);

    await chooser([], { home: "bundled", locale: "ko-KR" });
    await page.getByRole("button", { name: "Apple로 계속하기", exact: true }).waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.getByRole("button", { name: "GitHub로 계속하기", exact: true }).isVisible()).toBe(true);

    await chooser([], { home: "bundled" });
    expect(await page.locator('[role="tab"]:visible').count()).toBe(3);
    await page.getByRole("button", { name: "Continue with Apple", exact: true }).waitFor({ state: "visible", timeout: 5_000 });
    expect([await page.getByRole("button", { name: "Continue with GitHub", exact: true }).isVisible(), await page.getByRole("button", { name: "Continue with Google", exact: true }).isVisible(), await page.locator("#offline").isVisible()]).toEqual([true, false, false]);
    for (const list of ["#relay-pcs", "#tailnet", "#ssh-pcs"]) expect([list, await page.locator(list).count()]).toEqual([list, 1]);
  });

  test.skipIf(noBrowser)("opens SSH PCs, marks current PC, opens SSH tab for Manage, and navigates to local demo", async () => {
    const httpPc = "http://desk.example.org:7317";
    await chooser(["not an address", httpPc], { home: "bundled" });
    await page.locator("#tab-ssh").click();
    expect(await called("HerdrShell.open", () => page.getByRole("button", { name: "Open desk.example.org:7317", exact: true }).click())).toContain(`"url":"${httpPc}/"`);
    await page.locator("#by-address").click();
    await page.locator("#web-address").fill("demo");
    await page.locator("#web-address").press("Enter");
    await page.waitForURL("https://chooser.test/demo/index.html", { timeout: 5_000 });

    const tsPc = "https://desk.example.ts.net";
    await chooser([tsPc], { home: "bundled", state: { current: tsPc, choosing: true, back: "current" } });
    await page.locator("#tab-tailscale").click();
    expect([await page.locator("#tailnet .pc-on").textContent(), await asked(() => page.locator("#back-to-pc").click())]).toEqual(["In use now", "asked:backToCurrent"]);

    await chooser([], { home: "bundled", state: { manage: true, back: "home" } });
    await page.locator("#panel-ssh").waitFor({ state: "visible", timeout: 5_000 });
    expect([await page.locator("#tab-ssh").getAttribute("aria-selected"), await page.locator("#back-to-pc").isVisible()]).toEqual(["true", true]);
  });
});

describe("the error page", () => {
  test.skipIf(noBrowser)("shows offline copy (EN/KO), refused hint, friendly network errors, and hosted-vs-PC titles", async () => {
    await errorPage({ last: HOSTED, current: HOSTED, failure: "net::ERR_INTERNET_DISCONNECTED", kind: "", app: HOSTED });
    expect(await page.locator("#title").textContent()).toBe("Can't connect to the internet");
    const offlineText = await shownText();
    for (const w of ["net::", "this PC", "Check that the PC is on", "Tailscale"]) expect([w, offlineText.includes(w)]).toEqual([w, false]);
    expect([await page.getByRole("button", { name: "Try again", exact: true }).isVisible(), await page.getByRole("button", { name: "Change PC", exact: true }).isVisible()]).toEqual([true, true]);

    await errorPage({ last: "https://desk.tail1234.ts.net", current: "https://desk.tail1234.ts.net", failure: "인터넷 연결이 오프라인 상태입니다.", kind: "offline", app: HOSTED }, "ko-KR");
    expect(await page.locator("#title").textContent()).toBe("인터넷에 연결할 수 없어요");
    const koText = await shownText();
    expect([koText.includes("이 휴대폰이 인터넷에 연결되어 있지 않아요"), koText.includes("오프라인 상태입니다"), koText.includes("Tailscale")]).toEqual([true, false, false]);

    for (const [failure, kind, want] of [
      ["net::ERR_CONNECTION_REFUSED", "", true],
      ["Could not connect to the server.", "refused", true],
      ["Could not connect to the server.", "", false],
    ] as const) {
      await errorPage({ last: "http://192.168.77.20:7317", current: "http://192.168.77.20:7317", app: HOSTED, failure, kind });
      expect([failure, kind, await page.locator("#refused").isVisible()]).toEqual([failure, kind, want]);
    }
  });

  test.skipIf(noBrowser)("shows friendly network errors and distinct hosted-vs-PC titles", async () => {
    for (const [failure, said] of [
      ["net::ERR_NAME_NOT_RESOLVED", "desk.example.com was not found."],
      ["net::ERR_CONNECTION_RESET", "The connection to desk.example.com broke off."],
      ["net::ERR_CERT_AUTHORITY_INVALID", "desk.example.com's secure connection (its HTTPS certificate) is not one this phone trusts."],
      ["net::ERR_BLOCKED_BY_RESPONSE", "desk.example.com could not be opened."],
    ] as const) {
      await errorPage({ last: "https://desk.example.com", current: "https://desk.example.com", failure, kind: "", app: HOSTED });
      expect([failure, await page.locator("#reason").textContent(), (await shownText()).includes("net::")]).toEqual([failure, said, false]);
    }

    await errorPage({ last: HOSTED, current: HOSTED, failure: "HTTP 502 Bad Gateway", kind: "", app: HOSTED });
    expect([await page.locator("#title").textContent(), await page.locator("#what").textContent(), (await shownText()).includes("Check that the PC is on")])
      .toEqual(["Can't reach Ovis", "The app could not open Ovis (app.ovis.sh).", false]);

    await errorPage({ last: "https://desk.example.com", current: "https://desk.example.com", failure: "HTTP 502 Bad Gateway", kind: "", app: HOSTED });
    expect([await page.locator("#title").textContent(), await page.locator("#what").textContent()])
      .toEqual(["Can't reach your PC", "The app could not open https://desk.example.com."]);
  });
});
