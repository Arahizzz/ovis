import { expect, spyOn, test } from "bun:test";
import { act } from "react";
import { openPage } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { AccountService, indexedAccountService } from "../lib/account/service.ts";
import { ACCOUNT_RING_EVENT } from "../lib/account/doorbell.ts";
import { ACCOUNT_SESSION_EVENT } from "../lib/account/store.ts";
import { AccountDeviceApproval } from "./PcDeviceApproval.tsx";

test("the local card replaces only the account card for the same PC and request", async () => {
  const page = openPage();
  const session = spyOn(indexedAccountService, "session").mockResolvedValue({
    account: "account", sign_in_id: "older", service: "https://account.test", provider: "github",
    access_token: "fixture", refresh_token: "fixture", expires_at: Date.now()+60_000,
  });
  const card = { server_id: "a".repeat(32), request: "b".repeat(32), label: "Phone", pc: "Desk",
    key: "key", os: null, city: null, country: null, at: new Date().toISOString() };
  const listed = spyOn(AccountService.prototype, "listedApprovals").mockResolvedValue([card]);
  const render = (serverId: string, request: string) =>
    page.render(<SettingsProvider><AccountDeviceApproval own={{ serverId, request }} /></SettingsProvider>);
  try {
    await render("another-pc", card.request);
    expect(listed).toHaveBeenCalledTimes(1);
    await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
    expect(listed).toHaveBeenCalledTimes(1);
    const obsolete = Promise.withResolvers<never[]>();
    listed.mockImplementationOnce(() => obsolete.promise);
    await act(async () => { page.window.dispatchEvent(new page.window.Event("ovis-account-approval-waiting")); });
    await act(async () => { page.window.dispatchEvent(new page.window.Event(ACCOUNT_SESSION_EVENT)); });
    await act(async () => { obsolete.resolve([]); });
    expect(page.container.querySelector("button")?.textContent).toBe("Allow");
    await render(card.server_id, card.request);
    expect(page.container.querySelector("button")).toBeNull();
    await render(card.server_id, "another-request");
    expect(page.container.querySelector("button")?.textContent).toBe("Allow");
    listed.mockResolvedValue([]);
    await act(async () => { page.window.dispatchEvent(new page.window.Event(ACCOUNT_RING_EVENT)); });
    expect(page.container.querySelector("button")).toBeNull();
  } finally { listed.mockRestore(); session.mockRestore(); await page.close(); }
});
