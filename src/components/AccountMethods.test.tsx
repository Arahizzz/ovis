import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act } from "react";

import type { AccountIdentity, AccountIdentityChange, AccountIdentityList } from "../lib/account/service.ts";
import type { AccountProvider, AccountSession } from "../lib/account/store.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { HostedAccountMethods } from "./AccountMethods.tsx";

type Shell = Parameters<typeof HostedAccountMethods>[0]["signIn"];
type Outcome = ReturnType<NonNullable<Shell["methodsChange"]>>;

const at = (day: number) => new Date(2026, 10, day, 12).toISOString();
const session: AccountSession = { account: "acct", provider: "github", service: "https://account.example", sign_in_id: "s", access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000 };
const way = (provider: AccountProvider): AccountIdentity => ({ provider, added_at: at(1) });
const changed = (kind: AccountIdentityChange["kind"], provider: AccountProvider, day: number, device_no: number | null): AccountIdentityChange => ({ kind, provider, at: at(day), device_no });
const ways = (providers: readonly AccountProvider[], history: AccountIdentityChange[] = []): AccountIdentityList => ({ identities: providers.map(way), history });
const shell = (extra: Partial<Shell> = {}): Shell => ({
  provider: "github", account: "acct", session,
  methods: async () => ways(["github", "google"]),
  offered: async () => ["github", "google", "apple"],
  addMethod: async () => {}, removeMethod: async () => {}, notMe: async () => {},
  ...extra,
});

describe("the hosted Manage account's ways to sign in", () => {
  let page: Page;
  beforeEach(() => { page = openPage("https://app.ovis.sh/pc/abc"); });
  afterEach(async () => { await page.close(); jest.restoreAllMocks(); });

  const show = (signIn: Shell, key = "sheet") => page.render(<SettingsProvider><HostedAccountMethods key={key} signIn={signIn} /></SettingsProvider>);
  const press = (button: HTMLElement) => act(async () => { button.click(); });
  const providerOf = (node: Element) => node.getAttribute("data-provider");
  const chips = () => [...page.container.querySelectorAll("li.account-method")];
  const linked = () => chips().map(providerOf);
  const removable = () => chips().filter((c) => c.querySelector(".account-chip-remove") !== null).map(providerOf);
  const addable = () => [...page.container.querySelectorAll("button.account-chip-add")].map(providerOf);
  const add = (p: AccountProvider) => page.one(`button.account-chip-add[data-provider="${p}"]`);
  const remove = (p: AccountProvider) => page.one(`li.account-method[data-provider="${p}"] .account-chip-remove`);
  const recent = () => [...page.container.querySelectorAll('[data-testid="account-method-history"] li')].map((l) => l.textContent ?? "");
  const alerts = () => [...page.container.querySelectorAll('[role="alert"]')];

  it.each([
    { offered: ["github", "google", "apple"] as const, adds: ["apple"] },
    { offered: ["github", "google"] as const, adds: [] },
    { offered: [] as const, adds: [] },
  ])("shows linked chips and Add only for offered ($offered) missing ways", async ({ offered, adds }) => {
    await show(shell({ offered: async () => offered }));
    expect([linked(), addable()]).toEqual([["github", "google"], [...adds]]);
  });

  it("asks the shell to add or remove a provider and re-reads after removal", async () => {
    const addMethod = jest.fn(async (_p: AccountProvider, _s: AccountSession) => {});
    let now = ways(["github", "google"]);
    const removeMethod = jest.fn(async (_p: AccountProvider, _s: AccountSession) => { now = ways(["github"], [changed("remove", "google", 27, 2)]); });
    await show(shell({ methods: async () => now, addMethod, removeMethod }));
    await press(add("apple"));
    expect(addMethod.mock.calls).toEqual([["apple", session]]);
    await press(remove("google"));
    expect([removeMethod.mock.calls, linked(), recent()]).toEqual([[["google", session]], ["github"], ["Nov 27 · Google removed · Device 2"]]);
  });

  it.each([
    { signedInWith: "github", has: ["github", "google", "apple"], removes: ["google", "apple"] },
    { signedInWith: "google", has: ["github", "google"], removes: ["github"] },
    { signedInWith: "google", has: ["github"], removes: [] },
  ] as const)("offers Remove on $removes of $has when signed in with $signedInWith", async ({ signedInWith, has, removes }) => {
    await show(shell({ provider: signedInWith, methods: async () => ways(has) }));
    expect([linked(), removable()]).toEqual([[...has], [...removes]]);
  });

  it("shows up to three latest changes with optional device number, and hides Recent changes when empty", async () => {
    await show(shell());
    expect([linked(), page.container.querySelector('[data-testid="account-method-history"]')]).toEqual([["github", "google"], null]);
    await show(shell({ methods: async () => ways(["github", "google"], [
      changed("add", "google", 27, 3), changed("remove", "apple", 20, null), changed("merge_in", "github", 12, 1), changed("add", "apple", 3, 2),
    ]) }), "with-history");
    expect(recent()).toEqual(["Nov 27 · Google added · Device 3", "Nov 20 · Apple removed", "Nov 12 · GitHub merged in · Device 1"]);
  });

  it.each([
    { does: "add", provider: "apple", error: "in_use", says: "This Apple account is linked to another Ovis account. Take Apple off that account first, then you can add it here.", steps: true },
    { does: "add", provider: "apple", error: "identity_exists", says: "Your account already signs in with Apple.", steps: false },
    { does: "add", provider: "apple", error: "failed", says: "The sign-in did not finish. Try again.", steps: false },
    { does: "remove", provider: "google", error: "last_identity", says: "Add another way to sign in before removing this one.", steps: false },
    { does: "remove", provider: "google", error: "failed", says: "The sign-in method could not be removed. Try again.", steps: false },
  ] as const)("reports $does refusal ($error) with steps link=$steps", async ({ does, provider, error, says, steps }) => {
    let outcome: Outcome;
    const refuse = async (asked: AccountProvider) => { outcome = { account: session.account, provider: asked, error }; };
    await show(shell({ addMethod: refuse, removeMethod: refuse, methodsChange: () => outcome }));
    expect(alerts()).toHaveLength(0);
    await press(does === "add" ? add(provider) : remove(provider));
    expect([alerts().map((a) => a.closest(".account-methods") !== null), alerts()[0]?.firstChild?.textContent, alerts()[0]?.querySelector("a") != null])
      .toEqual([[true], says, steps]);
  });

  it("shows a returned link's refusal once on the matching account only", async () => {
    const outcome = { account: session.account, provider: "apple", error: "in_use" } as const;
    const signIn = shell({ methodsChange: () => outcome });
    await show(signIn);
    expect(alerts()).toHaveLength(1);
    await show(signIn, "opened again");
    expect([linked(), alerts().length]).toEqual([["github", "google"], 0]);

    const expired = { account: "acct", provider: "apple", error: "expired" } as const;
    const other = shell({ account: "acct_other", methodsChange: () => expired });
    await show(other, "other");
    expect(alerts()).toHaveLength(0);
    await show({ ...other, account: expired.account }, "asking");
    expect(alerts()).toHaveLength(1);
  });

  it("handles reauth_required via external reauth, in-place freshSignIn + retry, or alert alone", async () => {
    const stale = (): Pick<Shell, "addMethod" | "methodsChange"> & { readonly asked: AccountProvider[]; freshNow(): void } => {
      let outcome: Outcome;
      let fresh = false;
      const asked: AccountProvider[] = [];
      return {
        asked, freshNow: () => { fresh = true; },
        addMethod: async (provider, from) => { asked.push(provider); outcome = { account: from.account, provider, error: fresh ? null : "reauth_required" }; },
        methodsChange: () => outcome,
      };
    };
    const signInAgain = () => page.container.querySelector<HTMLElement>(".account-reauth button");

    const leaves = jest.fn(async (_from: AccountSession, _add: AccountProvider | undefined) => {});
    await show(shell({ ...stale(), signInAgainForMethod: leaves }));
    await press(add("apple"));
    expect(page.one(".account-reauth p").textContent).toBe("To change how you sign in, sign in again with GitHub first.");
    await press(signInAgain()!);
    expect(leaves.mock.calls).toEqual([[session, "apple"]]);

    const link = stale();
    const freshSignIn = jest.fn(async (from: AccountSession) => { link.freshNow(); return from; });
    await show(shell({ ...link, freshSignIn }), "in-place");
    await press(add("apple"));
    await press(signInAgain()!);
    expect([freshSignIn.mock.calls.map(([from]) => from), link.asked, alerts().length]).toEqual([[session], ["apple", "apple"], 0]);

    await show(shell(stale()), "no-reauth");
    await press(add("apple"));
    expect([alerts().length, signInAgain()]).toEqual([1, null]);
  });

  describe("a way in added because it has the same email", () => {
    const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const joined = (provider: AccountProvider, hours: number, how: "email" | "fold" = "email"): AccountIdentity => ({ provider, added_at: at(27), how, deniable_until: hoursFromNow(hours) });
    const cards = () => [...page.container.querySelectorAll('[data-testid="account-method-attached"]')];
    const notMeButton = () => page.one('[data-testid="account-method-attached"] button');
    const settling = () => page.container.querySelector('[data-testid="account-method-settling"]');
    const ownSettling = (until: string): Partial<Shell> => ({
      provider: "google", session: { ...session, provider: "google" },
      methods: async () => ({ identities: [way("github"), { provider: "google", added_at: at(27), how: "email", deniable_until: until }], history: [] }),
    });
    const showTelling = async (signIn: Shell) => {
      const told: (string | null)[] = [];
      await page.render(<SettingsProvider><HostedAccountMethods signIn={signIn} onSettling={(u) => { told.push(u); }} /></SettingsProvider>);
      return told;
    };

    it.each(["email", "fold"] as const)("tells of a way in added by %s with Not me while deniable", async (how) => {
      await show(shell({ methods: async () => ({ identities: [way("github"), joined("google", 5, how)], history: [] }) }));
      expect([cards().map(providerOf), cards()[0]?.firstChild?.textContent, notMeButton().textContent])
        .toEqual([["google"], "Google was added to this account because it has the same email", "Not me"]);
    });

    it("handles settled ways, Not me actions/refusals/fallback copy, Recent changes labels, and focus reload", async () => {
      await show(shell({ methods: async () => ({ identities: [way("github"), joined("google", -1)], history: [] }) }));
      expect([cards(), removable()]).toEqual([[], ["google"]]);

      let now: AccountIdentityList = { identities: [way("github"), joined("google", 5)], history: [] };
      const notMe = jest.fn(async (_p: AccountProvider, _s: AccountSession) => { now = ways(["github"], [{ ...changed("remove", "google", 27, null), how: "not_me" }]); });
      await show(shell({ methods: async () => now, notMe }), "take-back");
      await press(notMeButton());
      expect([notMe.mock.calls, cards(), linked()]).toEqual([[["google", session]], [], ["github"]]);

      let outcome: Outcome;
      await show(shell({
        methods: async () => ({ identities: [way("github"), joined("google", 5)], history: [] }),
        notMe: async (provider) => { outcome = { account: session.account, provider, error: "web_sign_in_required" }; },
        methodsChange: () => outcome,
      }), "refuse");
      await press(notMeButton());
      expect(alerts().map((a) => a.firstChild?.textContent)).toEqual(["Use Not me in the Ovis app or at app.ovis.sh."]);

      await show(shell({ notMe: undefined, methods: async () => ({ identities: [way("github"), joined("google", 5)], history: [] }) }), "no-not-me");
      expect([cards()[0]?.querySelector("button"), cards()[0]?.lastElementChild?.textContent]).toEqual([null, "Use Not me in the Ovis app or at app.ovis.sh."]);

      let reads = 0;
      await show(shell({ methods: async () => { reads++; return ways(["github"], [{ ...changed("remove", "google", 27, null), how: "not_me" }, { ...changed("add", "google", 26, null), how: "email" }]); } }), "recent-focus");
      expect([recent(), reads]).toEqual([["Nov 27 · Google removed with Not me", "Nov 26 · Google added by email"], 1]);
      await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
      expect(reads).toBe(2);
    });

    it("hides changes while this device's own way in settles, keeps hidden on failed focus read, and restores once settled", async () => {
      await show(shell(ownSettling(hoursFromNow(5))));
      expect([linked(), addable(), removable(), cards(), settling() !== null]).toEqual([["github", "google"], [], [], [], true]);

      jest.spyOn(console, "warn").mockImplementation(() => {});
      let fails = false;
      const base = ownSettling(hoursFromNow(5));
      const toldFailed = await showTelling(shell({ ...base, methods: async (shown) => { if (fails) throw new Error("offline"); return base.methods!(shown); } }));
      expect(settling()).not.toBeNull();
      fails = true;
      await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
      expect([settling() !== null, removable(), toldFailed.at(-1) !== null]).toEqual([true, [], true]);

      await page.render(null);
      const told = await showTelling(shell(ownSettling(new Date(Date.now() + 150).toISOString())));
      expect(settling()).not.toBeNull();
      for (let turn = 0; turn < 200 && settling() !== null; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      expect([settling(), removable(), told.at(-1)]).toEqual([null, ["github"], null]);
    });
  });
});
