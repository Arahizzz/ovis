import { afterEach, describe, expect, it } from "bun:test";
import { RemoteResponseInvalid, RemoteResponseTooLarge } from "../../server/remote-json.ts";
import { ApiError, errorFrom, fetchSession } from "./api.ts";
import { withChatReadDeadline } from "./chatReadDeadline.ts";
import { setCurrentLanguage, translate } from "./i18n.ts";
import { withGlobals } from "./test-helpers.ts";
import { failureReason, machineErrorText, saysHerdrAway, setupErrorLines, setupStepText, sshFailure, uploadFailure, userErrorMessage, userFailure } from "./userError.ts";

const api = (status: number, detail = "herdr said no") => new ApiError("/api/x", status, detail, null);
const keyed = (key: string, params?: Record<string, string | number>): string => params === undefined ? key : `${key} ${JSON.stringify(params)}`;
const SLOW = "The PC took too long to answer. Try again.";
const GENERIC = "Something went wrong. Try again.";
const SERVER_5XX = "The PC could not do that. Try again; if it keeps failing, restart Ovis on the PC.";
const UNREACHABLE = "Can't reach the PC. Check your connection, then try again.";
const SIGNED_OUT = "This browser is not signed in to this PC any more. Pair it again in Settings → PCs & devices.";

describe("userErrorMessage", () => {
  afterEach(() => setCurrentLanguage("en"));

  it.each([
    [api(401), { message: SIGNED_OUT, detail: "herdr said no" }],
    [api(403), { message: SIGNED_OUT, detail: "herdr said no" }],
    [api(404), { message: "That item no longer exists on the PC. Refresh and try again.", detail: "herdr said no" }],
    [api(409), { message: "It changed on the PC while you were acting. Check it and try again.", detail: "herdr said no" }],
    [api(408), { message: SLOW, detail: "herdr said no" }],
    [api(504), { message: SLOW, detail: "herdr said no" }],
    [new DOMException("The operation was aborted.", "AbortError"), { message: SLOW, detail: "The operation was aborted." }],
    [new DOMException("signal timed out", "TimeoutError"), { message: SLOW, detail: "signal timed out" }],
    [api(500), { message: SERVER_5XX, detail: "herdr said no" }],
    [api(502), { message: SERVER_5XX, detail: "herdr said no" }],
    [new ApiError("/api/preferences", 500, "EACCES: permission denied, open '/state/preferences.json.7.tmp'", "preferences_unwritable"),
      { message: "The server cannot save settings: check that its state folder is writable.", detail: "EACCES: permission denied, open '/state/preferences.json.7.tmp'" }],
    [new TypeError("Failed to fetch"), { message: UNREACHABLE, detail: "Failed to fetch" }],
    [new TypeError("NetworkError when attempting to fetch resource."), { message: UNREACHABLE, detail: "NetworkError when attempting to fetch resource." }],
    [new TypeError("Load failed"), { message: UNREACHABLE, detail: "Load failed" }],
    [new TypeError("x is not a function"), { message: GENERIC, detail: "x is not a function" }],
    [api(400, "label too long"), { message: GENERIC, detail: "label too long" }],
    ["plain string", { message: GENERIC, detail: "plain string" }],
    [new Error(""), { message: GENERIC, detail: null }],
    [new Error(GENERIC), { message: GENERIC, detail: null }],
  ] as const)("maps %o", (cause, expected) => {
    expect(userErrorMessage(cause)).toEqual(expected);
  });

  it("handles chat read deadline, ignores inherited object keys, and translates to UI language", async () => {
    const missed = await withChatReadDeadline(() => new Promise<never>(() => {}), 0).then(() => null, (cause: unknown) => cause);
    expect(userErrorMessage(missed)).toEqual({ message: SLOW, detail: "Chat read timed out." });
    for (const code of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(userErrorMessage(new ApiError("/api/x", 500, "herdr said no", code))).toEqual(userErrorMessage(api(500)));
    }
    setCurrentLanguage("ko");
    const ko = userErrorMessage(new TypeError("Failed to fetch")).message;
    expect(ko).toBe(translate("ko", UNREACHABLE));
    expect(ko).not.toBe(UNREACHABLE);
  });
});

describe("saysHerdrAway and machineErrorText", () => {
  const inKorean = (key: string) => translate("ko", key);

  it("detects unreachable herdr socket messages only", () => {
    expect(saysHerdrAway("cannot reach herdr at /tmp/x/herdr.sock: connect ENOENT /tmp/x/herdr.sock")).toBe(true);
    expect(saysHerdrAway("Disabled in herdr")).toBe(false);
  });

  it("translates known PC proxy/session sentences and passes unknown strings through", () => {
    const sentences = [
      new RemoteResponseTooLarge().message, new RemoteResponseInvalid().message,
      "Start Ovis on that PC, or start a new herdr here",
      "Ovis on this PC is running but not answering right now. Try it again in a moment, or start a new herdr here.",
      "The Ovis chosen on this PC serves herdr-core from a socket that is not this SSH account's own, so it was not used. Choose again, or start a new herdr here.",
      "Choosing this PC's Ovis server over SSH requires Linux or macOS",
      "Choose this PC's Ovis server or a running herdr session.",
      "A herdr session is already running on this PC. Choose it, or start a new one.",
      "The herdr session chosen for this PC is no longer running. Start it on that PC and reconnect, or choose again.",
    ];
    for (const sentence of sentences) {
      const shown = machineErrorText(sentence, inKorean);
      expect(shown).toBe(translate("ko", sentence));
      expect(shown).not.toBe(sentence);
      expect(machineErrorText(sentence, (k) => translate("en", k))).toBe(sentence);
    }
    expect(machineErrorText("SSH connection ended", inKorean)).toBe("SSH connection ended");
  });
});

describe("the PC proxy's unusable-answer errors", () => {
  afterEach(() => setCurrentLanguage("en"));
  const proxied = [
    { code: "remote_response_too_large", message: new RemoteResponseTooLarge().message },
    { code: "remote_response_invalid", message: new RemoteResponseInvalid().message },
  ];
  const failure = (error: { code: string; message: string }) =>
    withGlobals({ fetch: async () => Response.json({ error }, { status: 502 }) }, () =>
      fetchSession("fixture-remote").then(() => null, (cause: unknown) => cause as ApiError),
    );

  it("shows their words in the UI language and keeps English when UI is English", async () => {
    for (const error of proxied) expect((await failure(error))!.detail).toBe(error.message);
    setCurrentLanguage("ko");
    for (const error of proxied) {
      const korean = translate("ko", error.message);
      expect(korean).not.toBe(error.message);
      const cause = await failure(error);
      expect(cause).toMatchObject({ status: 502, code: error.code, detail: korean });
      expect([userErrorMessage(cause).detail, userFailure(cause).detail]).toEqual([korean, korean]);
    }
  });
});

describe("userFailure", () => {
  afterEach(() => setCurrentLanguage("en"));

  it.each([
    [api(401), { kind: "signed-out", cause: "Not signed in to this PC", advice: "Pair it again in Settings → PCs & devices.", detail: "herdr said no" }],
    [api(404), { kind: "gone", cause: "It no longer exists on the PC", advice: "Refresh and try again.", detail: "herdr said no" }],
    [api(409), { kind: "changed", cause: "It changed on the PC", advice: "Check it and try again.", detail: "herdr said no" }],
    [new TypeError("Failed to fetch"), { kind: "unreachable", cause: "Can't reach the PC", advice: "Check your connection, then try again.", detail: "Failed to fetch" }],
    [api(500, "disk full"), { kind: "refused", cause: "PC disk is full", advice: "Try again; if it keeps failing, restart Ovis on the PC.", detail: "disk full" }],
    [api(500), { kind: "refused", cause: null, advice: "Try again; if it keeps failing, restart Ovis on the PC.", detail: "herdr said no" }],
    [api(400, "label too long"), { kind: "unknown", cause: null, advice: null, detail: "label too long" }],
    ["plain string", { kind: "unknown", cause: null, advice: null, detail: "plain string" }],
  ] as const)("maps %o", (cause, expected) => {
    expect(userFailure(cause)).toEqual(expected);
  });

  it("handles timeouts, OS error causes, blank errors, and UI language", async () => {
    for (const cause of [api(408), api(504), new DOMException("signal timed out", "TimeoutError")]) {
      expect(userFailure(cause)).toMatchObject({ kind: "slow", cause: "The PC took too long", advice: null });
    }
    const missed = await withChatReadDeadline(() => new Promise<never>(() => {}), 0).then(() => null, (cause: unknown) => cause);
    expect(userFailure(missed)).toEqual({ kind: "slow", cause: "The PC took too long", advice: null, detail: "Chat read timed out." });
    expect([
      userFailure(api(500, "ENOSPC: no space left on device, write")).cause,
      userFailure(api(500, "EACCES: permission denied, open '/x'")).cause,
      userFailure(new Error("EPERM: operation not permitted")).cause,
      userFailure(new Error("  ")).detail,
    ]).toEqual(["PC disk is full", "No permission on the PC", "No permission on the PC", null]);
    setCurrentLanguage("ko");
    const ko = userFailure(api(500, "disk full")).cause;
    expect(ko).toBe(translate("ko", "PC disk is full"));
    expect(ko).not.toBe("PC disk is full");
  });
});

describe("setupErrorLines & setupStepText", () => {
  it("formats setup error lines for stable, preview, versionless, and raw errors", () => {
    expect(setupErrorLines({ error: "x", error_code: { code: "own_ovis_older", version: "0.5.1", target: "0.5.10" } }, keyed)).toEqual([
      `This PC runs its own Ovis {version}, older than this app. ${JSON.stringify({ version: "v0.5.1" })} Update it to {target} to reconnect. ${JSON.stringify({ target: "v0.5.10" })}`,
    ]);
    for (const target of ["0.5.10-beta.2", "0.5.10-preview.20"]) {
      expect(setupErrorLines({ error: "x", error_code: { code: "own_ovis_older", version: "0.5.1", target } }, keyed)).toEqual([
        `This PC runs its own Ovis {version}, older than this app. ${JSON.stringify({ version: "v0.5.1" })} Update it to the preview version {target} to reconnect. ${JSON.stringify({ target: `v${target}` })}`,
        "A preview version is a test build, not a stable release.",
      ]);
    }
    expect(setupErrorLines({ error: "x", error_code: { code: "own_ovis_older", version: null, target: null } }, keyed)).toEqual(["This PC runs its own Ovis, older than this app. Update it to reconnect."]);
    expect(setupErrorLines({ error: "Start Ovis on that PC, or start a new herdr here", error_code: null }, keyed)).toEqual(["Start Ovis on that PC, or start a new herdr here"]);
    expect(setupErrorLines({ error: null }, keyed)).toEqual([]);
  });

  it.each([
    [{ step: "Checking the remote environment…", step_code: { code: "checking" } }, "Checking the remote environment…"],
    [{ step: "x", step_code: { code: "install_bundle", platform: "linux-x64" } }, `Installing verified {platform} bundle… ${JSON.stringify({ platform: "linux-x64" })}`],
    [{ step: "x", step_code: { code: "own_update_ask", target: "0.5.10" } }, `Asking this PC's own Ovis to update itself to {target}… ${JSON.stringify({ target: "v0.5.10" })}`],
    [{ step: "x", step_code: { code: "own_update_ask", target: null } }, "Asking this PC's own Ovis to update itself…"],
    [{ step: "x", step_code: { code: "own_update_ask", target: "0.5.10-beta.2" } }, `Asking this PC's own Ovis to update itself to the preview version {target}… ${JSON.stringify({ target: "v0.5.10-beta.2" })}`],
    [{ step: "x", step_code: { code: "own_update_running", target: "0.5.10-beta.2", stage: "build" } }, `This PC's own Ovis is updating itself to the preview version {target}: {stage}… ${JSON.stringify({ target: "v0.5.10-beta.2", stage: "building" })}`],
    [{ step: "x", step_code: { code: "own_update_running", target: null, stage: "dependencies" } }, `This PC's own Ovis is updating itself: {stage}… ${JSON.stringify({ stage: "installing dependencies" })}`],
    [{ step: "x", step_code: { code: "own_update_running", target: null, stage: "verifying" } }, `This PC's own Ovis is updating itself: {stage}… ${JSON.stringify({ stage: "verifying" })}`],
    [{ step: "Waiting for Windows sign-in on this PC.", step_code: null }, "Waiting for Windows sign-in on this PC."],
    [{ step: "Connected" }, "Connected"],
  ] as const)("setupStepText(%o)", (input, expected) => {
    expect(setupStepText(input as Parameters<typeof setupStepText>[0], keyed)).toBe(expected);
  });
});

describe("sshFailure", () => {
  it.each([
    ["ssh: connect to host old-desktop port 22: Connection refused", { reason: "refused", host: "old-desktop", port: "22" }],
    ["ssh: connect to host 10.0.0.5 port 2222: Connection timed out", { reason: "timeout", host: "10.0.0.5", port: "2222" }],
    ["ssh: connect to host nas.local port 22: Operation timed out", { reason: "timeout", host: "nas.local", port: "22" }],
    ["ssh: connect to host 10.0.0.9 port 22: No route to host", { reason: "unreachable", host: "10.0.0.9", port: "22" }],
    ["ssh: connect to host 10.0.0.9 port 22: Network is unreachable", { reason: "unreachable", host: "10.0.0.9", port: "22" }],
    ["Warning: Permanently added 'lab' (ED25519) to the list of known hosts.\r\nssh: connect to host lab port 2200: Connection refused", { reason: "refused", host: "lab", port: "2200" }],
    ["ssh: Could not resolve hostname nas.lan: Name or service not known", { reason: "unknown-host", host: "nas.lan", port: null }],
    ["ssh: Could not resolve hostname nas.lan: nodename nor servname provided, or not known", { reason: "unknown-host", host: "nas.lan", port: null }],
    ["devswha@lab.example: Permission denied (publickey,password).", { reason: "auth", host: null, port: null }],
    ["Received disconnect from 10.0.0.9 port 22:2: Too many authentication failures", { reason: "auth", host: null, port: null }],
    ["Host key verification failed.", null],
    ["kex_exchange_identification: read: Connection reset by peer", null],
    ["This PC is disconnected", null],
    ["", null],
  ] as const)("parses %j", (stderr, expected) => {
    expect(sshFailure(stderr)).toEqual(expected);
  });
});

describe("uploadFailure & failureReason", () => {
  it("names HTTP status when response body is empty and preserves explicit diagnostics", async () => {
    expect([uploadFailure(api(400, "")).detail, uploadFailure(api(404, "")).detail, userFailure(api(400, "")).detail, uploadFailure(new Error(" ")).detail])
      .toEqual(["HTTP 400", null, null, null]);
    expect(uploadFailure(api(400, "file is empty"))).toEqual(userFailure(api(400, "file is empty")));

    const emptyHttp11 = await errorFrom("/api/pane/image", new Response("", { status: 502, statusText: "Bad Gateway" }));
    expect([uploadFailure(emptyHttp11).detail, userFailure(emptyHttp11).detail]).toEqual(["HTTP 502", "Bad Gateway"]);

    const customReason = await errorFrom("/api/pane/image", new Response("", { status: 502, statusText: "Upstream TLS permission denied" }));
    expect(uploadFailure(customReason)).toMatchObject({ kind: "refused", cause: null, detail: "HTTP 502" });
  });

  it("extracts plain reason and caps multiline, Unicode line-break, and long diagnostics", () => {
    expect([
      failureReason(userFailure(api(404))),
      failureReason(userFailure(api(400, "file is empty"))),
      failureReason(uploadFailure(api(400, ""))),
      failureReason(userFailure(new Error(" "))),
      failureReason(uploadFailure(api(502, ["Upload failed", ...Array.from({ length: 60 }, (_, i) => `detail line ${i + 1}`)].join("\n")))),
      failureReason(uploadFailure(api(502, `Upload failed${"\u2028".repeat(60)}tail`))),
      failureReason(uploadFailure(api(502, "\n  First diagnostic line  \nsecond line"))),
    ]).toEqual(["It no longer exists on the PC", "file is empty", "HTTP 400", null, "Upload failed", "Upload failed", "First diagnostic line"]);
    const reason = failureReason(uploadFailure(api(502, "x".repeat(300))));
    expect(reason).not.toBeNull();
    expect([reason!.length <= 161, reason!.endsWith("…")]).toEqual([true, true]);
  });
});
