import { expect, test } from "bun:test";
import { serverBrowserName, serverBrowserTabs } from "./serverBrowser.ts";

test("reads the person's own browser a PC names beside its agents' tabs, and none from a server that names none", () => {
  const tabs = [{ id: "T1", title: "Shop", address: "https://shop.example/", owner: null, agent: "claude" }];
  expect(serverBrowserName({ tabs, browser: "ego lite" })).toBe("ego lite");
  // the Ovis browser, an older server that does not say, and what is no name
  for (const answer of [{ tabs, browser: null }, { tabs }, { tabs, browser: "" }, { tabs, browser: 7 }, { tabs, browser: { name: "Chrome" } }, null, "ego lite"]) expect(serverBrowserName(answer)).toBeNull();
  // the tabs are read the same with or without it
  expect(serverBrowserTabs({ tabs, browser: "ego lite" })).toEqual(serverBrowserTabs({ tabs }));
});
