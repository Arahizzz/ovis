import { describe, expect, it } from "bun:test";
import { kindBody, listView, readKind, signListEntry, type ListKind } from "../../../shared/account-list.ts";
import { entryFromText, entryHash, entryToText, readBody, signEntry } from "../../../shared/account-list-entry.ts";
import type { AccountListView } from "./accountList.ts";
import { askingPc, listWorld, postPcKeys, type WorldDevice } from "./accountList.test-helpers.ts";
import { ALLOW_RESENDS, allowDevice, type AllowOutcome } from "./listAllow.ts";
import { deviceListKeys } from "./listKeys.ts";
import { memoryAccountStore, newKey, type AccountKey } from "./store.ts";

type World = ReturnType<typeof listWorld>;
type Target = { key: string; label: string; os: "android" | null };

const following = (view: AccountListView) => {
  if (view.status.at !== "following") throw new Error(`the device is ${view.status.at}`);
  return view.status;
};
const allowed = (outcome: AllowOutcome) => {
  if (!outcome.allowed) throw new Error(`the device was not let in: ${outcome.why}`);
  return outcome.offer;
};
const routes = (from: WorldDevice): string[] => from.sent.map((each) => each.route);
const placements = (from: WorldDevice) => from.sent.filter((each) => each.route.endsWith("/entries"));
const kinds = (texts: readonly string[]): string[] => texts.map((text) => readBody(entryFromText(text).body).kind);
const isEntriesPost = (req: Request): boolean => req.method === "POST" && new URL(req.url).pathname.endsWith("/entries");
const onEntriesPost = (dev: WorldDevice, fn: (req: Request) => Response | Promise<Response | null> | null): void => {
  dev.wire.answer = (req) => (isEntriesPost(req) ? fn(req) : null);
};
const fail = <W extends Extract<AllowOutcome, { allowed: false }>["why"]>(why: W): AllowOutcome => ({ allowed: false, why, retryAfterMs: null });
const noWait = { wait: async () => {} };
const allow = (from: WorldDevice, target: Target, extra: Parameters<typeof allowDevice>[2] = {}) => allowDevice(from.list, target, { ...noWait, ...extra });

/** An account whose first device started its list, and a second device that signed in and waits to be let in. */
async function twoDevices(w: World = listWorld(), skew = 0): Promise<{ w: World; first: WorldDevice; second: WorldDevice; newcomer: { key: string; label: string; os: "android" } }> {
  const first = await w.device({ label: "Dana's phone", skew });
  expect(following(await first.list.sync()).standing).toBe("in");
  const second = await w.device({ label: "Dana's tablet" });
  expect((await second.list.sync()).status).toEqual({ at: "not_in", list: w.held().id, why: "not_mine", claim: "claimed" });
  return { w, first, second, newcomer: { key: (await second.keys()).key, label: "Dana's tablet", os: "android" } };
}

async function waitingDevice(w: World, label = "Laptop"): Promise<{ dev: WorldDevice; target: Target }> {
  const dev = await w.device({ label });
  await dev.list.sync();
  return { dev, target: { key: (await dev.keys()).key, label, os: null } };
}

async function placeKind(w: World, from: WorldDevice, kind: ListKind): Promise<void> {
  const keys = await from.keys();
  const written = await signListEntry(w.held().state, kind, { key: keys.key, privateKey: keys.signs }, Math.floor(w.clock.now / 1000));
  await from.service.placeEntries(w.held().id, [written.text], []);
}

async function placePc(w: World, from: WorldDevice): Promise<void> {
  const pc = await askingPc();
  const card = await postPcKeys(w.fake.fetch, w.origin, from.session.access_token, pc, w.held().id);
  await placeKind(w, from, { kind: "pc", key: pc.key, endpoint: pc.endpoint, enc: pc.enc, card, sealed: null });
}

async function placeInvite(w: World, from: WorldDevice): Promise<string> {
  const invite = await deviceListKeys(memoryAccountStore());
  const at = Math.floor(w.clock.now / 1000);
  await placeKind(w, from, { kind: "invite", key: invite.key, exp: at + 900, uses: 1, auto: true, sealed: null });
  return invite.key;
}

describe("a device that is in the list lets another in", () => {
  it("signs a device entry for the key that claimed itself, and the newcomer follows the list from the place it is handed", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const offer = allowed(await allow(first, newcomer));
    const list = w.held();
    expect(offer).toEqual({ list: list.id, seq: 1, hash: list.head.hash });
    const body = readBody(entryFromText(list.entries[1]!).body);
    expect([body.signer, body.kind, body.adds]).toEqual([(await first.keys()).key, "device", { key: newcomer.key, power: "full" }]);
    expect(listView(list.state).devices.map((r) => [r.key, r.power, r.role, r.until])).toEqual([[(await first.keys()).key, "full", "drive", null], [newcomer.key, "full", "drive", null]]);
    expect(placements(first)).toHaveLength(1);
    expect((placements(first)[0]!.body!.wraps as { member: string; epoch: number }[]).map((wrap) => [wrap.member, wrap.epoch])).toEqual([[(await second.keys()).enc.key, 0]]);
    // the newcomer follows nothing on the service's word: only the place a member handed it makes it follow
    expect((await second.list.sync()).status.at).toBe("not_in");
    const view = await second.list.adopt(offer);
    expect(following(view)).toMatchObject({ list: list.id, standing: "in", head: 1, trouble: null });
    expect(view.devices.map((r) => [r.self, r.name])).toEqual([[false, { label: "Dana's phone", os: "ios" }], [true, { label: "Dana's tablet", os: "android" }]]);
    expect(await second.lists.get("offer", w.account)).toBeUndefined();
    expect((await first.list.sync()).devices.map((r) => r.name?.label)).toEqual(["Dana's phone", "Dana's tablet"]);
  });

  it("tells the account service nothing that names the newcomer", async () => {
    const { first, newcomer } = await twoDevices();
    allowed(await allow(first, newcomer));
    expect(JSON.stringify(first.sent)).not.toContain("tablet");
  });

  it("lets the newcomer let a third device in: it is a member like the first", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    await second.list.adopt(allowed(await allow(first, newcomer)));
    const { dev: third, target } = await waitingDevice(w, "Laptop");
    const offer = allowed(await allow(second, { ...target, os: "android" }));
    expect(following(await third.list.adopt(offer))).toMatchObject({ standing: "in", head: 2 });
    expect((await first.list.sync()).devices).toHaveLength(3);
  });

  it("lets a newcomer whose sign-in ended while it took its place follow the list once it signs in again, under the account it was handed the place for", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const offer = allowed(await allow(first, newcomer));
    const signedIn = (await second.store.get("session"))!;
    await second.store.set("session", undefined);
    await second.list.adopt(offer, w.account);
    await second.store.set("session", { ...signedIn, access_token: w.fake.issueToken(w.account), sign_in_id: "signed-in-again" });
    expect(following(await second.list.sync())).toMatchObject({ list: offer.list, standing: "in", trouble: null });
    const stranger = await listWorld("acct_other").device({ label: "Stranger" });
    await stranger.store.set("session", undefined);
    await stranger.list.adopt(offer, w.account);
    expect(await stranger.lists.get("offer", "acct_other")).toBeUndefined();
  });

  it("claims again for a new key of this device within the time a claim for its old key is kept", async () => {
    const { second } = await twoDevices();
    const claims = () => routes(second).filter((r) => r.startsWith("POST") && r.endsWith("/claims")).length;
    expect(claims()).toBe(1);
    const renewed = await newKey();
    (second.store as { key: () => Promise<AccountKey> }).key = async () => renewed;
    await second.list.sync();
    expect(claims()).toBe(2);
  });

  it("answers the same for a key the list already holds, and signs nothing more", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const offer = allowed(await allow(first, newcomer));
    expect(allowed(await allow(first, newcomer))).toEqual(offer);
    expect([placements(first).length, w.held().entries.length]).toEqual([1, 2]);
    expect(following(await second.list.adopt(offer)).standing).toBe("in");
  });
});

describe("a device that may not let anybody in", () => {
  it("signs nothing for another account than the one the approval began under, and never falls back to an account with no list", async () => {
    const { w, first, newcomer } = await twoDevices();
    expect(await allow(first, newcomer, { account: "acct_other" })).toEqual(fail("changed"));
    expect([placements(first), w.held().entries.length]).toEqual([[], 1]);
    const elsewhere = listWorld("acct_none");
    elsewhere.fake.listAccounts = "";
    expect(await allow(await elsewhere.device(), newcomer, { account: w.account })).toEqual(fail("changed"));
    allowed(await allow(first, newcomer, { account: w.account }));
  });

  it("gives up where the claims are not answered in time, and sends nothing", async () => {
    const { w, first, newcomer } = await twoDevices();
    first.wire.answer = (req) => req.method === "GET" && new URL(req.url).pathname.endsWith("/claims")
      ? new Promise<Response>((_, reject) => { req.signal.addEventListener("abort", () => reject(req.signal.reason as Error), { once: true }); }) : null;
    expect(await allow(first, newcomer, { claimsMs: 20 })).toEqual(fail("unreached"));
    expect([placements(first), w.held().entries.length]).toEqual([[], 1]);
  });

  it("signs nothing where it follows no list, or is in none", async () => {
    const alone = await listWorld().device({ genesis: "never" });
    const stranger = await deviceListKeys(memoryAccountStore());
    expect(await allow(alone, { key: stranger.key, label: "x", os: null })).toEqual(fail("no_list"));
    const { first, second } = await twoDevices();
    expect(await allow(second, { key: (await first.keys()).key, label: "x", os: null })).toMatchObject({ allowed: false, why: "no_list" });
    expect(placements(second)).toEqual([]);
  });

  it("signs nothing for a key no sign-in of the account claimed: the account service's second lock is not asked to fail", async () => {
    const { w, first } = await twoDevices();
    const stranger = await deviceListKeys(memoryAccountStore());
    expect(await allow(first, { key: stranger.key, label: "Stranger", os: null })).toEqual(fail("not_claimed"));
    expect([placements(first), w.held().entries.length]).toEqual([[], 1]);
  });

  it("signs nothing for a card the account service hands over that is not that key's", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const other = await deviceListKeys(memoryAccountStore());
    const list = w.held().id;
    first.wire.answer = async (req) => new URL(req.url).pathname === `/v2/lists/${list}/claims` && req.method === "GET"
      ? Response.json({ claims: [{ key: newcomer.key, enc: other.enc.key, card: (await second.service.listClaims(list))[0]!.card, until: 1 }] }) : null;
    expect(await allow(first, newcomer)).toMatchObject({ allowed: false, why: "refused" });
    expect([placements(first), w.held().entries.length]).toEqual([[], 1]);
  });

  it("never brings back a key the list put out", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    await second.list.adopt(allowed(await allow(first, newcomer)));
    await placeKind(w, first, { kind: "remove", ends: newcomer.key });
    expect(await allow(first, newcomer)).toEqual(fail("removed"));
    expect(w.held().entries).toHaveLength(3);
  });
});

describe("a list that moves, or a service that is busy, under an Allow", () => {
  it("reads and signs again when the head moved under it, and the newcomer is let in once", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    let raced = false;
    onEntriesPost(first, async () => {
      if (raced) return null;
      raced = true;
      await placePc(w, first);
      return null;
    });
    const offer = allowed(await allow(first, newcomer));
    expect([offer.seq, placements(first).length, kinds(w.held().entries)]).toEqual([2, 3, ["genesis", "pc", "device"]]);
    expect(following(await second.list.adopt(offer))).toMatchObject({ standing: "in", head: 2 });
  });

  it("signs no second entry where the account service says the head moved and the device's own copy shows the same head: the same request goes again, and then it gives up", async () => {
    const { w, first, newcomer } = await twoDevices();
    w.fake.tamperList(w.held().id, { headMoved: true });
    expect(await allow(first, newcomer)).toEqual(fail("busy"));
    expect([placements(first).length, w.held().entries.length]).toEqual([ALLOW_RESENDS, 1]);
    expect(new Set(placements(first).map((e) => JSON.stringify(e.body!.entries))).size).toBe(1);
  });

  it("finds its entry in the log after an answer that was lost, and says that it is not known yet where the log cannot be read either", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    onEntriesPost(first, async (req) => { first.wire.answer = null; await w.fake.fetch(req); throw new TypeError("the answer was lost"); });
    const offer = allowed(await allow(first, newcomer));
    expect([placements(first).length, kinds(w.held().entries)]).toEqual([1, ["genesis", "device"]]);
    expect(following(await second.list.adopt(offer)).standing).toBe("in");
    const { target } = await waitingDevice(w);
    onEntriesPost(first, async (req) => { await w.fake.fetch(req); first.wire.answer = () => { throw new TypeError("the network is down"); }; throw new TypeError("the answer was lost"); });
    expect(await allow(first, target)).toEqual(fail("unknown"));
  });

  it("reads the log for every answer that does not prove that nothing was placed: a gateway's 502, an answer that does not read, and a head the service keeps showing as it was", async () => {
    // placed but answer replaced with 502 or truncated 200
    for (const [respond, adopt] of [
      [() => Response.json({ error: { code: "bad_gateway", message: "upstream" } }, { status: 502 }), true],
      [() => new Response('{"list":"', { status: 200, headers: { "content-type": "application/json" } }), false],
    ] as const) {
      const { w, first, second, newcomer } = await twoDevices();
      onEntriesPost(first, async (req) => { first.wire.answer = null; await w.fake.fetch(req); return respond(); });
      const offer = allowed(await allow(first, newcomer));
      expect([placements(first).length, kinds(w.held().entries)]).toEqual([1, ["genesis", "device"]]);
      if (adopt) expect(following(await second.list.adopt(offer)).standing).toBe("in");
    }
    // lost answer while /mine keeps reporting stale head
    {
      const { w, first, newcomer } = await twoDevices();
      const stale = { seq: 0, hash: w.held().id };
      let lost = false;
      first.wire.answer = async (req) => {
        if (isEntriesPost(req) && !lost) { lost = true; await w.fake.fetch(req); throw new TypeError("the answer was lost"); }
        if (!lost || req.method !== "GET" || !new URL(req.url).pathname.endsWith("/mine")) return null;
        return Response.json({ ...(await (await w.fake.fetch(req)).json() as Record<string, unknown>), head: stale });
      };
      allowed(await allow(first, newcomer));
      expect([placements(first).length, kinds(w.held().entries)]).toEqual([1, ["genesis", "device"]]);
    }
    // 502 with nothing placed and unreadable log: unknown
    {
      const { first, newcomer } = await twoDevices();
      onEntriesPost(first, () => {
        first.wire.answer = () => { throw new TypeError("the network is down"); };
        return Response.json({ error: { code: "bad_gateway", message: "upstream" } }, { status: 502 });
      });
      expect(await allow(first, newcomer)).toEqual(fail("unknown"));
    }
  });

  it("signs again on the head a read brought while the service asked for the request again, where another device wrote meanwhile", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    w.fake.tamperList(w.held().id, { rebuilding: true });
    let waited = 0;
    const outcome = await allowDevice(first.list, newcomer, { wait: async () => {
      if (++waited !== 1) return;
      w.fake.untamperList(w.held().id);
      await placePc(w, first);
      await first.list.sync();
    } });
    const offer = allowed(outcome);
    const sent = placements(first).filter((e) => kinds(e.body!.entries as string[]).includes("device"));
    expect(sent.map((e) => readBody(entryFromText((e.body!.entries as string[])[0]!).body).seq)).toEqual([1, 2]);
    expect([offer.seq, kinds(w.held().entries)]).toEqual([2, ["genesis", "pc", "device"]]);
    expect(following(await second.list.adopt(offer)).standing).toBe("in");
  });

  it("sends the same request again while the service rebuilds the list, the same signatures, and is let in when it is done", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    w.fake.tamperList(w.held().id, { rebuilding: true });
    const waits: number[] = [];
    const outcome = await allowDevice(first.list, newcomer, { wait: async (ms) => { waits.push(ms); if (waits.length === 1) w.fake.untamperList(w.held().id); } });
    const sent = placements(first);
    expect([sent.length, sent[1]!.body, waits]).toEqual([2, sent[0]!.body, [1000]]);
    expect(following(await second.list.adopt(allowed(outcome))).standing).toBe("in");
  });

  it("gives up on a service that keeps rebuilding, and on one that cannot change the list, with nobody let in", async () => {
    const { w, first, newcomer } = await twoDevices();
    w.fake.tamperList(w.held().id, { rebuilding: true });
    expect(await allow(first, newcomer)).toMatchObject({ allowed: false, why: "busy" });
    expect(placements(first)).toHaveLength(ALLOW_RESENDS);
    w.fake.untamperList(w.held().id);
    w.fake.tamperList(w.held().id, { stopped: true });
    expect(await allow(first, newcomer)).toEqual(fail("stopped"));
    expect(w.held().entries).toHaveLength(1);
  });

  it("does not take the account service's answer for the newcomer being in: an answer with nothing placed lets nobody in", async () => {
    const { w, first, newcomer } = await twoDevices();
    onEntriesPost(first, () => Response.json({ list: w.held().id, head: { seq: 1, hash: "ab".repeat(32) }, placed: 1, now: 1 }));
    expect(await allow(first, newcomer)).toEqual(fail("busy"));
    expect(w.held().entries).toHaveLength(1);
  });
});

describe("an invite whose time is over, still in the list", () => {
  async function withStaleInvite(skew = 0) {
    const made = await twoDevices(listWorld(), skew);
    const invite = await placeInvite(made.w, made.first);
    made.w.clock.now += 16 * 60_000;
    return { ...made, invite };
  }

  it("is put out, and the next epoch opened, in the same request as the newcomer, whose name is sealed under the new epoch", async () => {
    const { w, first, second, newcomer, invite } = await withStaleInvite();
    await second.list.sync();
    const offer = allowed(await allow(first, newcomer));
    const list = w.held();
    expect(kinds(list.entries)).toEqual(["genesis", "invite", "remove", "epoch", "device"]);
    expect(placements(first).at(-1)!.body!.entries).toHaveLength(3);
    expect(readBody(entryFromText(list.entries[2]!).body).ends).toBe(invite);
    const device = readKind(readBody(entryFromText(list.entries[4]!).body)) as Extract<ListKind, { kind: "device" }>;
    expect([list.state.epoch, device.sealed?.epoch]).toEqual([1, 1]);
    const wraps = placements(first).at(-1)!.body!.wraps as { member: string; epoch: number }[];
    expect(wraps.map((wrap) => [wrap.member, wrap.epoch]).sort()).toEqual([[(await first.keys()).enc.key, 1], [(await second.keys()).enc.key, 1]].sort());
    expect((await second.list.adopt(offer)).devices.map((r) => r.name?.label)).toEqual(["Dana's phone", "Dana's tablet"]);
    expect((await first.list.sync()).devices.map((r) => r.name?.label)).toEqual(["Dana's phone", "Dana's tablet"]);
  });

  it("builds no request the account service must refuse for its size: more keys over their time than one request holds go out first, in requests of their own", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const invites: string[] = [];
    const auth = { authorization: `Bearer ${first.session.access_token}` };
    for (let made = 0; made < 15; made += 1) {
      invites.push(await placeInvite(w, first));
      const open = await (await w.fake.fetch(`${w.origin}/v1/pc-invites`, { headers: auth })).json() as { invites: { id: string }[] };
      for (const { id } of open.invites) expect((await w.fake.fetch(`${w.origin}/v1/pc-invites/${id}`, { method: "DELETE", headers: auth })).status).toBe(204);
    }
    w.clock.now += 16 * 60_000;
    await second.list.sync();
    const before = placements(first).length;
    const offer = allowed(await allow(first, newcomer));
    const sent = placements(first).slice(before).map((e) => kinds(e.body!.entries as string[]));
    expect(sent.every((r) => r.length <= 16)).toBe(true);
    const list = w.held();
    expect(listView(list.state).invites.filter((r) => invites.includes(r.key)).map((r) => r.refusal)).toEqual(invites.map(() => "invite_revoked"));
    expect(sent.flat().filter((k) => k !== "remove")).toEqual(["epoch", "device"]);
    expect(sent.flat().filter((k) => k === "remove")).toHaveLength(15);
    expect([list.state.epoch, offer.seq]).toEqual([1, list.head.seq]);
    expect((await second.list.adopt(offer)).devices.map((r) => r.name?.label)).toEqual(["Dana's phone", "Dana's tablet"]);
  });

  it("is judged by this device's own clock, never the account service's: where the two differ the device signs once, and says that its clock looks wrong", async () => {
    const { w, first, second, newcomer } = await withStaleInvite(-20 * 60_000);
    await second.list.sync();
    const before = w.held().entries.length;
    expect(await allow(first, newcomer)).toEqual(fail("clock"));
    expect([placements(first).slice(-1).map((e) => kinds(e.body!.entries as string[])), w.held().entries.length]).toEqual([[["device"]], before]);
  });

  it("puts nobody out whose time is not over by this device's own clock, whatever time the account service says it is", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const { target: browser } = await waitingDevice(w, "A borrowed browser");
    const writer = first.list.writer()!;
    const claim = (await writer.service.listClaims(writer.list)).find((e) => e.key === browser.key)!;
    const until = writer.issued_at + 3600;
    await placeKind(w, first, { kind: "device", key: claim.key, power: "bound", role: "drive", until, enc: claim.enc, card: claim.card, sealed: null, rotates: false });
    first.wire.answer = async (req) => req.method === "GET" && new URL(req.url).pathname.endsWith("/mine")
      ? Response.json({ ...(await (await w.fake.fetch(req)).json() as Record<string, unknown>), now: Math.floor(w.clock.now / 1000) + 7200 }) : null;
    await second.list.sync();
    allowed(await allow(first, newcomer));
    expect(kinds(w.held().entries).slice(2)).toEqual(["device"]);
    expect(listView(w.held().state).devices.find((r) => r.key === browser.key)).toMatchObject({ ended: null, until });
  });
});

describe("what an Allow answers for a key the list holds no more, and what it keeps of what it signed", () => {
  it("lets nobody in whom another member put out before this device read its entry back: the copy just read says so", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    allowed(await allow(first, newcomer));
    await second.list.adopt({ list: w.held().id, seq: w.held().head.seq, hash: w.held().head.hash });
    const { target: laptop } = await waitingDevice(w);
    onEntriesPost(first, async (req) => {
      first.wire.answer = null;
      const answer = await w.fake.fetch(req);
      await second.list.sync();
      await placeKind(w, second, { kind: "remove", ends: laptop.key });
      return answer;
    });
    expect(await allow(first, laptop)).toEqual(fail("removed"));
    expect(kinds(w.held().entries).slice(-2)).toEqual(["device", "remove"]);
  });

  it("signs once for a place, also from two pages of one device at the same head: the second sends what the first kept", async () => {
    const { w, first, newcomer } = await twoDevices();
    const writer = first.list.writer()!;
    const signed: string[] = [];
    const sign = async (offset: number) => {
      const claim = (await writer.service.listClaims(writer.list)).find((e) => e.key === newcomer.key)!;
      const entry = await signListEntry(writer.state, { kind: "device", key: claim.key, power: "full", role: "drive", until: null, enc: claim.enc, card: claim.card, sealed: null, rotates: false }, { key: writer.keys.key, privateKey: writer.keys.signs }, writer.issued_at + offset);
      signed.push(entry.text);
      return first.list.keep(writer, { entries: [entry.text], wraps: [], place: { seq: entry.state.footing.seq, hash: entry.state.footing.hash }, for: `allow:${newcomer.key}` });
    };
    const [one, two] = [await sign(0), await sign(1)];
    expect(signed[0]).not.toBe(signed[1]);
    expect([one.entries, two.entries, (await first.list.kept(writer))?.entries]).toEqual([[signed[0]!], [signed[0]!], [signed[0]!]]);
    allowed(await allow(first, newcomer));
    expect(w.held().entries[1]).toBe(signed[0]!);
  });

  it("signs another request on the same head only after the account service proved that it placed nothing", async () => {
    const { w, first, newcomer } = await twoDevices();
    const texts = () => placements(first).map((e) => (e.body!.entries as string[])[0]!);
    onEntriesPost(first, () => Response.json({ error: { code: "entry_budget", message: "x" } }, { status: 429, headers: { "retry-after": "60" } }));
    expect(await allow(first, newcomer)).toMatchObject({ allowed: false, why: "budget" });
    first.wire.answer = null;
    w.clock.now += 1_000;
    allowed(await allow(first, newcomer));
    expect([new Set(texts()).size, w.held().entries[1]]).toEqual([2, texts().at(-1)]);
  });

  it("sends the same request again where the account service asks to try again, and says that its clock looks wrong where the service dates the entry ahead", async () => {
    const { w, first, newcomer } = await twoDevices();
    let asked = 0;
    onEntriesPost(first, () => (++asked === 1 ? Response.json({ error: { code: "try_again", message: "x" } }, { status: 409 }) : null));
    allowed(await allow(first, newcomer));
    const sent = placements(first);
    expect([sent.length, sent[1]!.body]).toEqual([2, sent[0]!.body]);
    const { target } = await waitingDevice(w);
    onEntriesPost(first, () => Response.json({ error: { code: "entry_refused", message: "x", reason: "issued_at_ahead", outcome: "service", index: 0 } }, { status: 400 }));
    const before = placements(first).length;
    expect(await allow(first, target)).toEqual(fail("clock"));
    expect(placements(first).length).toBe(before + 1);
  });

  it("puts nobody out for a time that is over while its clock reads far under the time it last saved: the newcomer comes in with no name", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const at = Math.floor(w.clock.now / 1000);
    await placeInvite(w, first);
    w.clock.now += 16 * 60_000;
    await first.list.sync();
    await first.lists.set("times", w.account, { v: 1, list: w.held().id, read_at: at + 4600, seen_at: at + 4600 });
    await second.list.sync();
    allowed(await allow(first, newcomer));
    expect(kinds(w.held().entries)).toEqual(["genesis", "invite", "device"]);
    expect((readKind(readBody(entryFromText(w.held().entries[2]!).body)) as Extract<ListKind, { kind: "device" }>).sealed).toBeNull();
  });
});

async function assertBlockedOnTamper(expectedTrouble: "fork" | "stuck", buildFork: (w: World, first: WorldDevice) => Promise<string[]>) {
  const { w, first, second, newcomer } = await twoDevices();
  await second.list.adopt(allowed(await allow(first, newcomer)));
  const { target } = await waitingDevice(w);
  w.fake.tamperList(w.held().id, { fork: await buildFork(w, first) });
  w.clock.now += 30_000;
  expect(following(await first.list.sync()).trouble).toBe(expectedTrouble);
  const before = placements(first).length;
  expect(await allow(first, target)).toEqual(fail("blocked"));
  expect(placements(first).length).toBe(before);
}

describe("a device whose list stands in its way", () => {
  it("says that it cannot write, and never that the account has no list", async () => {
    await assertBlockedOnTamper("fork", async (w, first) => {
      const keys = await first.keys();
      const list = w.held();
      const at = Math.floor(w.clock.now / 1000);
      const other: string[] = [];
      let prev = list.id;
      for (let seq = 1; seq <= 17; seq += 1) {
        const entry = await signEntry(kindBody({ issued_at: at, list: list.id, prev, seq, signer: keys.key }, { kind: "carried", endpoint: seq.toString(16).padStart(2, "0").repeat(32), sealed: null }), keys.signs);
        other.push(entryToText(entry));
        prev = entryHash(entry.body);
      }
      return other;
    });
  });
});

describe("a device whose copy is stopped at an entry nobody signed", () => {
  it("writes nothing while the account service shows it another history under what it holds", async () => {
    await assertBlockedOnTamper("stuck", async (w) => {
      const stranger = await deviceListKeys(memoryAccountStore());
      const list = w.held();
      const lie = await signEntry(kindBody({ issued_at: Math.floor(w.clock.now / 1000), list: list.id, prev: list.id, seq: 1, signer: stranger.key }, { kind: "remove", endpoint: "ab".repeat(32) }), stranger.signs);
      return [entryToText(lie)];
    });
  });
});

describe("a newcomer that is handed a place", () => {
  it("follows nothing while the log does not reach that place, and nothing when another entry stands there", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    const offer = allowed(await allow(first, newcomer));
    const list = w.held().id;
    w.fake.tamperList(list, { withholdAfter: 0, reader: { token: second.session.access_token } });
    expect((await second.list.adopt(offer)).status.at).toBe("not_in");
    expect([await second.lists.get("copy", w.account), await second.lists.get("offer", w.account)]).toEqual([undefined, { v: 1, ...offer }]);
    w.fake.untamperList(list);
    w.clock.now += 300_000;
    expect(following(await second.list.sync())).toMatchObject({ standing: "in", head: 1 });
  });

  it("follows no list of another account, though a place in it is handed over and the service serves its log", async () => {
    const { w, second } = await twoDevices();
    const other = listWorld("acct_stranger", w.clock.now);
    await (await other.device({ label: "Stranger" })).list.sync();
    const theirs = other.held();
    second.wire.answer = (req) => new URL(req.url).pathname === `/v2/lists/${theirs.id}/log`
      ? Response.json({ list: theirs.id, after: null, entries: theirs.entries, head: theirs.head, more: false }) : null;
    expect((await second.list.adopt({ list: theirs.id, seq: 1, hash: "ab".repeat(32) })).status.at).toBe("not_in");
    expect(routes(second)).toContain(`GET /v2/lists/${theirs.id}/log`);
    expect(await second.lists.get("copy", w.account)).toBeUndefined();
  });

  it("takes no place at all once it follows a list: a pin is one-way", async () => {
    const { w, first, second, newcomer } = await twoDevices();
    await second.list.adopt(allowed(await allow(first, newcomer)));
    const before = await second.lists.get("copy", w.account);
    expect(following(await second.list.adopt({ list: "cd".repeat(32), seq: 3, hash: "ef".repeat(32) })).list).toBe(w.held().id);
    expect([await second.lists.get("copy", w.account), await second.lists.get("offer", w.account)]).toEqual([before, undefined]);
  });

  it("is not let in by an entry no member signed, though the service shows it with the newcomer's own card", async () => {
    const { w, second } = await twoDevices();
    const list = w.held();
    const stranger = await deviceListKeys(memoryAccountStore());
    const mine = await second.keys();
    const claim = (await second.service.listClaims(list.id)).find((e) => e.key === mine.key)!;
    const body = kindBody({ issued_at: Math.floor(w.clock.now / 1000), list: list.id, prev: list.head.hash, seq: 1, signer: stranger.key },
      { kind: "device", key: mine.key, power: "full", role: "drive", until: null, enc: mine.enc.key, card: claim.card, sealed: null, rotates: false });
    const forged = entryToText(await signEntry(body, stranger.signs));
    w.fake.tamperList(list.id, { inject: [forged] });
    expect((await second.list.adopt({ list: list.id, seq: 1, hash: entryHash(entryFromText(forged).body) })).status.at).toBe("not_in");
    expect(await second.lists.get("copy", w.account)).toBeUndefined();
  });
});
