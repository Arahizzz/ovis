/**
 * A take over SSH that names the account's signed list, on the PC it adds (one-press.ts takeByList), with the list and
 * the relay stood in for: the guards around the join and the relay wait (P8, mutants M07, M08 and M27).
 */
import { expect, test } from "bun:test";
import type { RelayStatus } from "../../shared/protocol.ts";
import type { DeviceStore } from "../devices.ts";
import type { RelayService } from "../relay/service.ts";
import type { JoinOutcome, ListFollow } from "./list-follow.ts";
import type { AccountMailbox } from "./mailbox.ts";
import { takeByList } from "./one-press.ts";

const SERVER = "0123456789abcdef0123456789abcdef";
const ACCOUNT = "acct_1";
const NAMED = { list: "a".repeat(64), adder: "adder-key" };
const JOINED = { joined: { pinned: true } } as unknown as JoinOutcome;
const status = (phase: RelayStatus["phase"]): RelayStatus =>
  ({ phase, blocked: null, relay: "wss://relay.test", app: "https://app.test", sessions: 0, error: null, error_code: null, account_named: true });

function services(options: { joins: () => JoinOutcome; identity?: () => string; bound?: () => string | null }) {
  const steps: string[] = [];
  let bound: string | null = null;
  let pinned: string | null = null;
  const devices = { account: () => (options.bound ?? (() => bound))(), listRemovedFrom: () => false, gen: () => 0 } as unknown as DeviceStore;
  const relay = {
    currentIdentity: () => ({ server_id: options.identity?.() ?? SERVER }),
    setRelayAccount: (account: string) => { steps.push(`named ${account}`); return true; },
    switchSet: () => false, start: () => status("connecting"), status: () => status("connecting"),
  } as unknown as RelayService;
  const accountList = {
    status: () => ({ pinned_list: pinned }),
    joinList: async () => { steps.push("join"); const joined = options.joins(); if ("joined" in joined) { bound = ACCOUNT; pinned = NAMED.list; } return joined; },
    cardFor: async () => ({ key: "pc-key", enc: "pc-enc", card: "pc-card" }),
  } as unknown as ListFollow;
  return { services: { devices, relay, accountMailbox: { joinedByList: () => {} } as unknown as AccountMailbox, accountList }, steps, setPinned: (next: string | null) => { pinned = next; } };
}

test("a PC in no account is named for the account before it joins by the list, so its relay pass is asked under it from the first take on", async () => {
  const made = services({ joins: () => ({ waiting: "waiting" }) });
  expect(await takeByList(made.services, ACCOUNT, SERVER, NAMED, 400)).toMatchObject({ state: "waiting" });
  expect(made.steps).toEqual([`named ${ACCOUNT}`, "join"]);
});

test.each([
  ["a PC that left the account while the take waited for its relay is not answered as added", "left", "not_listed"],
  ["a relay identity reset while the take waited for its relay is not answered as added", "identity", "identity_changed"],
  ["a PC that follows another list, or none, once the relay wait is over is not answered as added by this take (PR #4645 review)", "other_list", "not_listed"],
] as const)("%s", async (_name, kind, code) => {
  let left = false, identity = SERVER;
  const made = services({ joins: () => JOINED, bound: kind === "left" ? () => (left ? null : ACCOUNT) : undefined, identity: () => identity });
  const pending = takeByList(made.services, ACCOUNT, SERVER, NAMED, 400);
  setTimeout(() => {
    if (kind === "left") left = true;
    else if (kind === "identity") identity = "f".repeat(32);
    else made.setPinned("b".repeat(64));
  }, 50);
  expect(await pending).toMatchObject({ refused: { code } });
});

test("a Revoke all on this PC while the join read the list ends the take with nothing bound (PR #4645 review)", async () => {
  let generation = 1;
  const made = services({ joins: () => JOINED });
  (made.services.devices as unknown as { gen: () => number }).gen = () => generation;
  made.services.accountList.joinList = async (given) => { generation += 1; return given.live?.() === false ? { refused: "ended" } : JOINED; };
  expect(await takeByList(made.services, ACCOUNT, SERVER, NAMED, 400)).toMatchObject({ refused: { code: "revoked" } });
});
