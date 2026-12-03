import { describe, expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createWebLinkOpener, ExternalLink, isWebLink, openExternal, reserveTab } from "./externalLink.ts";
import { withGlobals } from "./test-helpers.ts";
import { getTransport, nativeTransport, setTransport } from "./transport.ts";

/** Runs `run` with `window.open` answering `answer`, and gives back each call's arguments. */
function withWindowOpen(answer: (url: string) => unknown, run: () => void): unknown[][] {
  const calls: unknown[][] = [];
  withGlobals({ window: { open: (...args: unknown[]) => { calls.push(args); return answer(args[0] as string); } } }, run);
  return calls;
}

function fakeAnchorDocument(onClick: (link: { href: string; target: string; rel: string }) => void) {
  return {
    createElement: () => {
      const link = { href: "", target: "", rel: "", click: () => onClick(link) };
      return link;
    },
  };
}

describe("ExternalLink", () => {
  it("opens a tab of its own with no opener or referrer, and passes on everything else", () => {
    expect(renderToStaticMarkup(createElement(ExternalLink, { kind: "link", href: "https://ovis.sh/", className: "settings-link", title: "Site" }, "ovis.sh")))
      .toBe('<a href="https://ovis.sh/" target="_blank" rel="noopener noreferrer" class="settings-link" title="Site">ovis.sh</a>');
    expect(renderToStaticMarkup(createElement(ExternalLink, { kind: "sign-in", href: "https://github.com/login/device" }, "Sign in")))
      .toBe('<a href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">Sign in</a>');
  });

  it("sends the referrer only when asked, to the app's own page", () => {
    expect(renderToStaticMarkup(createElement(ExternalLink, { kind: "ovis", referrer: true, href: "/api/file/view?path=a.html" }, "Open")))
      .toBe('<a href="/api/file/view?path=a.html" target="_blank" rel="noopener">Open</a>');
  });
});

describe("openExternal", () => {
  it("gives an address that is not http(s) a tab of its own, with no opener or referrer", () => {
    const calls = withWindowOpen(() => null, () => openExternal("mailto:team@ovis.sh", "link", true));
    expect(calls).toEqual([["mailto:team@ovis.sh", "_blank", "noopener,noreferrer"]]);
  });

  it("forwards SSH links only into the built-in browser and preserves the original HTTPS hostname", async () => {
    const opened: string[] = [];
    const builtIn: string[] = [];
    let available = true;
    const setLocation = (url: string) => { (globalThis as { location: unknown }).location = new URL(url); };
    const ssh = { id: "ssh-pc", kind: "ssh" } as const;
    const request = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ url: "http://127.0.0.1:42001" }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const transport = getTransport();
    try {
      await withGlobals({
        window: {
          ovisBrowsers: {
            list: async () => null, choose: async () => {}, open: (url: string) => opened.push(url),
            canForward: () => available, openForwarded: async (url: string) => { if (!available) return false; builtIn.push(url); return true; },
          },
        },
        location: new URL("http://127.0.0.1:7317"),
      }, async () => {
        setTransport(nativeTransport);
        await openExternal("https://localhost:5173/preview?q=one#two", "link", false, ssh);
        expect(builtIn).toEqual(["https://localhost:42001/preview?q=one#two"]);
        expect(opened).toEqual([]);
        expect(request).toHaveBeenCalledWith("/api/machines/ssh-pc/forward", expect.objectContaining({
          method: "POST", body: JSON.stringify({ port: 5173 }),
        }));
        request.mockClear();

        const skipped: Array<[string, { id: string; kind: "local" | "relay" | "ssh" }, string?, "relay"?]> = [
          ["http://localhost:5173/local", { id: "local", kind: "local" }],
          ["http://localhost:5173/relay", { id: "paired-pc", kind: "relay" }],
          ["https://example.com/", ssh],
          ["http://localhost:5173/nonlocal", ssh, "https://ovis.example.com"],
          ["http://localhost:5173/packaged", ssh, "capacitor://localhost"],
          ["http://localhost:5173/relayed", ssh, "http://localhost:7317", "relay"],
        ];
        for (const [url, machine, loc, transportKind] of skipped) {
          if (loc) setLocation(loc);
          setTransport(transportKind ? { ...nativeTransport, kind: transportKind } : nativeTransport);
          await openExternal(url, "link", false, machine);
        }
        setTransport(nativeTransport);
        expect(request).not.toHaveBeenCalled();
        expect(opened).toEqual(skipped.map(([url]) => url));

        setLocation("http://[::1]:7317");
        available = false;
        await openExternal("http://127.0.0.1:8080/system-browser", "link", false, ssh);
        expect(request).not.toHaveBeenCalled();
        expect(opened.at(-1)).toBe("http://127.0.0.1:8080/system-browser");

        available = true;
        request.mockResolvedValueOnce(Response.json({ url: "http://[::1]:42002" }));
        await openExternal("http://[::1]:8080/ipv6", "link", false, ssh);
        expect(builtIn.at(-1)).toBe("http://[::1]:42002/ipv6");
        expect(request).toHaveBeenLastCalledWith("/api/machines/ssh-pc/forward", expect.objectContaining({
          body: JSON.stringify({ port: 8080, bind: "[::1]" }),
        }));

        const beforeFailure = [...opened];
        const beforeBuiltInFailure = [...builtIn];
        request.mockResolvedValueOnce(Response.json({ url: "http://127.0.0.1:7317" }));
        await openExternal("http://127.0.0.1:8080/", "link", false, ssh);
        request.mockRejectedValueOnce(new Error("connection failed"));
        await openExternal("http://[::1]:8080/", "link", false, ssh);
        request.mockResolvedValueOnce(Response.json({ url: "http://127.0.0.1:42001" }));
        const switching = openExternal("http://localhost:8080/", "link", false, ssh);
        available = false;
        await switching;
        expect(opened).toEqual(beforeFailure);
        expect(builtIn).toEqual(beforeBuiltInFailure);
        expect(warn).toHaveBeenCalledTimes(3);
      });
    } finally {
      setTransport(transport);
      request.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("the desktop app's browser for links", () => {
  /** Runs `run` in a page the desktop app gave its ovisBrowsers bridge, and gives back what reached it, a new tab's link and window.open. */
  function inDesktopApp(run: () => void): { bridged: string[]; tabs: unknown[][] } {
    const bridged: string[] = [];
    const tabs: unknown[][] = [];
    const ovisBrowsers = { list: async () => null, choose: async () => {}, open: (url: string) => { bridged.push(url); } };
    withGlobals({
      window: { ovisBrowsers, open: (...args: unknown[]) => { tabs.push(args); return null; } },
      location: { origin: "http://127.0.0.1:7317" },
      document: fakeAnchorDocument((link) => tabs.push([link.href, link.target, link.rel])),
    }, run);
    return { bridged, tabs };
  }

  it("hands a web link to the app, and keeps sign-ins, this app's own pages and other schemes on their old path", () => {
    const { bridged, tabs } = inDesktopApp(() => {
      openExternal("https://example.com/", "link");
      openExternal("https://github.com/login/device", "sign-in");
      openExternal("http://127.0.0.1:7317/?pane=t3", "link");
      openExternal("mailto:team@ovis.sh", "link");
    });
    expect(bridged).toEqual(["https://example.com/"]);
    expect(tabs).toEqual([["https://github.com/login/device", "_blank", "noopener noreferrer"], ["http://127.0.0.1:7317/?pane=t3", "_blank", "noopener noreferrer"], ["mailto:team@ovis.sh", "_blank", "noopener,noreferrer"]]);
  });

  it("takes over a plain click on a web ExternalLink to another site only", () => {
    const click = (props: Parameters<typeof ExternalLink>[0], event: { button: number; defaultPrevented?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }) => {
      const fired = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...event, defaultPrevented: event.defaultPrevented ?? false, preventDefault() { fired.defaultPrevented = true; } };
      (ExternalLink(props).props as { onClick: (event: unknown) => void }).onClick(fired);
      return fired.defaultPrevented;
    };
    let seen = 0;
    const { bridged } = inDesktopApp(() => {
      expect(click({ kind: "link", href: "https://ovis.sh/", onClick: () => { seen++; } }, { button: 0 })).toBe(true);
      expect(click({ kind: "link", href: "https://ovis.sh/middle" }, { button: 1 })).toBe(false);
      for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const) expect(click({ kind: "link", href: "https://ovis.sh/modified" }, { button: 0, [modifier]: true })).toBe(false);
      expect(click({ kind: "link", href: "http://127.0.0.1:7317/?pane=t3" }, { button: 0 })).toBe(false);
      expect(click({ kind: "sign-in", href: "https://github.com/login/device" }, { button: 0 })).toBe(false);
      expect(click({ kind: "ovis", href: "https://pc.example/" }, { button: 0 })).toBe(false);
      expect(click({ kind: "link", href: "mailto:team@ovis.sh" }, { button: 0 })).toBe(false);
      expect(click({ kind: "link", href: "https://ovis.sh/handled" }, { button: 0, defaultPrevented: true })).toBe(true);
    });
    expect(bridged).toEqual(["https://ovis.sh/"]);
    expect(seen).toBe(1);
  });
});

describe("reserveTab", () => {
  it("opens a blank tab the page it is sent to has no handle on, or answers null when the browser blocks it", () => {
    const tab = { opener: {} as unknown };
    let reserved: unknown;
    expect(withWindowOpen(() => tab, () => { reserved = reserveTab(); })).toEqual([["about:blank", "_blank"]]);
    expect(reserved).toBe(tab);
    expect(tab.opener).toBeNull();
    withWindowOpen(() => null, () => { reserved = reserveTab(); });
    expect(reserved).toBeNull();
  });
});

describe("openWebLink", () => {
  it("opens a new tab unless asked to reuse, and falls back to one whenever the reused tab is gone or refused", () => {
    const clicked: Record<string, string>[] = [];
    const opened: { closed: boolean; location: { href: string }; focus: () => void; focused: number }[] = [];
    let blocked = false;
    withGlobals({
      document: fakeAnchorDocument((link) => clicked.push({ href: link.href, target: link.target, rel: link.rel })),
      window: { open: (uri: string) => { if (blocked) return null; const tab = { closed: false, location: { href: uri }, focused: 0, focus() { this.focused++; } }; opened.push(tab); return tab; } },
      Capacitor: undefined,
    }, () => {
      const open = createWebLinkOpener();
      open("https://one.example", false);
      open("https://two.example", true);
      open("https://three.example", true);
      expect(clicked).toEqual([{ href: "https://one.example", target: "_blank", rel: "noopener noreferrer" }]);
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatchObject({ location: { href: "https://three.example" }, focused: 1 });
      opened[0]!.closed = true;
      open("https://four.example", true);
      expect(opened).toHaveLength(2);
      expect(opened[1]).toMatchObject({ location: { href: "https://four.example" }, focused: 0 });
      blocked = true;
      createWebLinkOpener()("https://blocked.example", true);
      expect(clicked.at(-1)).toEqual({ href: "https://blocked.example", target: "_blank", rel: "noopener noreferrer" });
      // a tab the browser no longer lets this page steer still opens the address, in a new tab
      blocked = false;
      const refusing = createWebLinkOpener();
      refusing("https://five.example", true);
      Object.defineProperty(opened.at(-1)!.location, "href", { set: () => { throw new Error("SecurityError"); } });
      refusing("https://six.example", true);
      expect(clicked.at(-1)).toEqual({ href: "https://six.example", target: "_blank", rel: "noopener noreferrer" });
      const windowOpen = (globalThis as unknown as { window: { open: unknown } }).window.open;
      (globalThis as unknown as { window: { open: unknown } }).window.open = () => { throw new Error("SecurityError"); };
      createWebLinkOpener()("https://seven.example", true);
      expect(clicked.at(-1)).toEqual({ href: "https://seven.example", target: "_blank", rel: "noopener noreferrer" });
      (globalThis as unknown as { window: { open: unknown } }).window.open = windowOpen;
      // an app hands the address to the system browser: it never keeps a window to reuse
      (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
      createWebLinkOpener()("https://app.example", true);
      expect(opened).toHaveLength(3);
      expect(clicked.at(-1)).toEqual({ href: "https://app.example", target: "_blank", rel: "noopener noreferrer" });
    });
  });

  it.each([
    ["iOS 26", "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)", true],
    ["iOS 16", "Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X)", false],
    ["iOS with no version", "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148", false],
  ])("opens a terminal or chat link with tab reuse on in the %s Home Screen app", (_, userAgent, handOff) => {
    const clicked: string[] = [];
    const opened: string[] = [];
    withGlobals({
      document: fakeAnchorDocument((link) => clicked.push(link.href)),
      window: { open: (uri: string) => { opened.push(uri); return null; } },
      navigator: { userAgent, maxTouchPoints: 5, standalone: true },
      location: { origin: "https://ovis.example.com" },
    }, () => {
      openExternal("https://gitlab.com/issues/7", "link", true);
      openExternal("https://ovis.example.com/x", "link");
    });
    expect({ clicked, opened }).toEqual(handOff
      ? { clicked: ["x-safari-https://gitlab.com/issues/7", "https://ovis.example.com/x"], opened: [] }
      : { clicked: ["https://gitlab.com/issues/7", "https://ovis.example.com/x"], opened: ["https://gitlab.com/issues/7"] });
  });
});

describe("isWebLink", () => {
  it("opens http and https addresses, in any case", () => {
    for (const uri of ["http://example.com", "https://example.com/a?b=c#d", "HTTPS://EXAMPLE.COM"]) {
      expect(isWebLink(uri)).toBe(true);
    }
  });

  it("refuses every other scheme a crafted terminal line could carry", () => {
    for (const uri of ["javascript:alert(1)", "data:text/html,<script>x</script>", "vbscript:x", "file:///etc/passwd", "ws://example.com", "//example.com", "example.com", " https://example.com"]) {
      expect(isWebLink(uri)).toBe(false);
    }
  });
});
