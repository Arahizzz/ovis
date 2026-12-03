import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { privateStateFs } from "../private-state.ts";
import { ACCOUNT_DEVICES_FILE, ACCOUNT_DEVICES_MAX, AccountDeviceStore, EXPIRY_DAYS, type AccountRowPorts, accountRowsFor } from "./account-devices.ts";
import { keyOf, listOrigins, nameOf, SERVER, snapshotList as list } from "./account-devices.test-helpers.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";

const OTHER_SERVER = "f".repeat(32);
const temps = tempTracker("s2-25-");
afterEach(() => temps.cleanup());
const clock = { now: Date.UTC(2026, 0, 1) };

function fileKeys(dir: string): string[] {
  const path = join(dir, ACCOUNT_DEVICES_FILE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { devices: { key: string }[] }).devices.map((r) => nameOf(r.key)) : [];
}
function makePorts(dir: string, over: Partial<AccountRowPorts> = {}) {
  const events: string[] = [];
  const ports: AccountRowPorts = {
    admitListedRows: (write) => [...write()],
    journal: (entry) => { events.push(`journal ${entry.kind} ${nameOf(entry.key)} file=[${fileKeys(dir).join(",")}]`); },
    closeSessions: (rowId, reason) => { events.push(`close ${rowId} ${reason}`); },
    heldByDevicesJson: () => false, hasNoticeSlot: () => true, admits: () => true, publish: () => {},
    now: () => clock.now, admitOrigin: listOrigins(),
    firstDevice: { othersEver: () => true, setOthersEver: () => {}, listKey: () => null, otherRows: () => false },
    ...over,
  };
  return { events, ports };
}
function setup(over: Partial<AccountRowPorts> = {}, dir = temps.make()) {
  const { events, ports } = makePorts(dir, over);
  return { dir, events, ports, store: new AccountDeviceStore(dir, SERVER, ports) };
}
function openAfterHold(store: AccountDeviceStore) {
  clock.now += JOIN_HOLD_MS;
  return store.rows().map((r) => store.access(r.id));
}

describe("S2-25 account-joined rows in their own file (T34, T35, T44, T49)", () => {
  test("T34: guarded whole read journals before writing a capped account row and makes it non-live until the hold is satisfied", () => {
    const { dir, events, ports, store } = setup({ admits: (k) => k !== keyOf("k-guarded"), heldByDevicesJson: (k) => k === keyOf("k-paired") });
    expect(store.commitList(list(["k-1", "k-guarded", "k-paired"]))).toEqual({ admitted: [keyOf("k-1")], dropped: [] });
    expect([events, fileKeys(dir)]).toEqual([["journal admit k-1 file=[]"], ["k-1"]]);
    const [row] = store.rows();
    expect(row).toMatchObject({ key: keyOf("k-1"), no: 1, label: "k-1", origin: { from: "remote", how: "list", by: null }, state: "hold" });
    expect(store.live(row!.id)).toBe(false);
    expect(openAfterHold(store)).toEqual([{ ok: true }]);
    expect([store.live(row!.id), new AccountDeviceStore(dir, SERVER, ports).live(row!.id)]).toEqual([true, true]);

    const broken = setup({ journal: () => { throw new Error("disk full"); } });
    expect(() => broken.store.commitList(list(["k-1"]))).toThrow("disk full");
    expect([broken.store.rows(), fileKeys(broken.dir)]).toEqual([[], []]);

    const full = setup();
    const many = Array.from({ length: ACCOUNT_DEVICES_MAX + 3 }, (_, i) => `k-${i}`);
    expect([full.store.commitList(list(many)).admitted.length, fileKeys(full.dir).length]).toEqual([ACCOUNT_DEVICES_MAX, ACCOUNT_DEVICES_MAX]);
  });

  test("T35: a well-formed list drop closes only account-joined rows with no new marker and cannot give authority by account order", () => {
    const { dir, events, store } = setup();
    store.commitList(list(["k-1", "k-2", "k-3"]));
    openAfterHold(store);
    events.length = 0;
    const [one, two, three] = store.rows();
    expect(store.commitList(list(["k-1", "k-3"], ["k-2"], 2, (n) => n !== "k-3"))).toEqual({ admitted: [], dropped: [keyOf("k-2"), keyOf("k-3")] });
    expect([events, fileKeys(dir), store.live(one!.id)]).toEqual([
      [`close ${two!.id} list`, `close ${three!.id} list`, "journal drop k-2 file=[k-1,k-2,k-3]", "journal drop k-3 file=[k-1,k-2,k-3]"],
      ["k-1"], true,
    ]);
    for (const file of ["account-tombstones.json", "account-removed.json", "devices.json"]) expect({ file, exists: existsSync(join(dir, file)) }).toEqual({ file, exists: false });

    events.length = 0;
    expect([store.commitList(list(["k-1", "k-2"], [], 3)).admitted, events, store.live(two!.id)]).toEqual([[keyOf("k-2")], ["journal admit k-2 file=[k-1]"], false]);
  });

  test("T35: a failed drop journal cannot keep omitted rows or their sessions", () => {
    const closed: string[] = [];
    const { dir, store } = setup({ closeSessions: (id) => { closed.push(id); }, journal: (e) => { if (e.kind === "drop") throw new Error("journal unavailable"); } });
    store.commitList(list(["k-1", "k-2", "k-3"]));
    const omitted = store.rows().filter((r) => r.key !== keyOf("k-2")).map((r) => r.id);
    expect(() => store.commitList(list(["k-2"], [], 2))).toThrow("journal unavailable");
    expect({ closed, memory: store.rows().map((r) => nameOf(r.key)), disk: fileKeys(dir) }).toEqual({ closed: omitted, memory: ["k-2"], disk: ["k-2"] });
  });

  test("T44: clearing binding or resetting identity drops account rows, but the last member leaving does not", () => {
    for (const reason of ["remove", "revoke_all", "identity_reset"] as const) {
      const { dir, events, ports, store } = setup();
      store.commitList(list(["k-1", "k-2"]));
      events.length = 0;
      const ids = store.rows().map((r) => r.id);
      store.clear(reason);
      expect({ reason, events }).toEqual({ reason, events: [`close ${ids[0]} ${reason}`, `close ${ids[1]} ${reason}`, "journal drop k-1 file=[k-1,k-2]", "journal drop k-2 file=[k-1,k-2]"] });
      expect([fileKeys(dir), new AccountDeviceStore(dir, SERVER, ports).rows()]).toEqual([[], []]);
    }
    const { dir, ports, store } = setup();
    store.commitList(list(["k-1"]));
    rmSync(join(dir, "devices.json"), { force: true });
    expect(new AccountDeviceStore(dir, SERVER, ports).rows().map((r) => nameOf(r.key))).toEqual(["k-1"]);
  });

  test("T49: an old binary ignores the separate account file", () => {
    const { dir, store } = setup();
    store.commitList(list(["k-1"]));
    const devices = new DeviceStore(dir);
    expect([existsSync(join(dir, "devices.json")), devices.list(null, true), devices.hasKey(keyOf("k-1"))]).toEqual([false, [], false]);
  });

  test("T34: a file for another relay identity or one that will not parse admits and serves nobody", () => {
    const { dir, ports, store } = setup();
    store.commitList(list(["k-1"]));
    expect(new AccountDeviceStore(dir, OTHER_SERVER, ports).rows()).toEqual([]);

    const bad = temps.make();
    writeFileSync(join(bad, ACCOUNT_DEVICES_FILE), "{not json");
    const broken = new AccountDeviceStore(bad, SERVER, makePorts(bad).ports);
    expect(broken.error).not.toBeNull();
    expect(() => broken.commitList(list(["k-1"]))).toThrow();
    expect(readFileSync(join(bad, ACCOUNT_DEVICES_FILE), "utf8")).toBe("{not json");
  });

  test("T34: the store answers Track A's deny path for its rows: by id, by key, and a removal that only persists and journals", () => {
    const { dir, events, store } = setup();
    store.commitList(list(["k-1", "k-2"]));
    events.length = 0;
    const [one, two] = store.rows();
    expect([store.row(one!.id), store.row("0".repeat(16)), store.rowsByKey(keyOf("k-2")), store.rowsByKey(keyOf("k-none"))]).toEqual([one!, null, [two!], []]);
    store.removeRows([two!.id], "block");
    expect([events, fileKeys(dir), store.row(two!.id)]).toEqual([["journal drop k-2 file=[k-1,k-2]"], ["k-1"], null]);
  });

  test("T44: a new relay identity ends the rows of the old one: their sessions close and the file holds none", () => {
    const dir = temps.make(), closed: string[] = [];
    let serverId: string | null = SERVER;
    const source = accountRowsFor(dir, () => serverId, makePorts(dir, { closeSessions: (id) => { closed.push(id); } }).ports);
    source.store()!.commitList(list(["k-1"]));
    const [row] = source.rows();
    serverId = OTHER_SERVER;
    expect([source.rows(), closed, fileKeys(dir)]).toEqual([[], [row!.id], []]);
  });

  test("T44: a reader called back from the old rows' clear, as an identity changes, sees no rows and does not open the store again", () => {
    const dir = temps.make(), seen: (string | null)[] = [];
    let serverId: string | null = SERVER, read: () => void = () => {};
    const source = accountRowsFor(dir, () => serverId, makePorts(dir, { settleNotices: () => read() }).ports);
    source.store()!.commitList(list(["k-1"]));
    const rowId = source.rows()[0]!.id;
    read = () => { seen.push(source.row(rowId)?.id ?? null); };
    serverId = OTHER_SERVER;
    expect([source.rows(), seen.length > 0, seen.every((id) => id === null), fileKeys(dir)]).toEqual([[], true, true, []]);
  });

  test("T44: a store opened for another relay identity empties the file at once", () => {
    const { dir, ports, store } = setup();
    store.commitList(list(["k-1"]));
    new AccountDeviceStore(dir, OTHER_SERVER, ports);
    expect(fileKeys(dir)).toEqual([]);
  });

  test("the rows one whole read admits are told once, together: not on a re-read, a republish, a sign-in or a start; a readmission is a new one", () => {
    const told: string[][] = [], down = new Set<string>();
    const { dir, ports, store } = setup({
      admitted: (rows) => { told.push(rows.map((r) => nameOf(r.key))); },
      publish: (e) => { if (down.has(nameOf(e.key))) throw new Error("relay down"); },
    });
    store.commitList(list(["k-1", "k-2", "k-3"]));
    store.commitList(list(["k-1", "k-2", "k-3"]));
    clock.now += JOIN_HOLD_MS;
    expect([store.access(store.rows()[0]!.id), told]).toEqual([{ ok: true }, [["k-1", "k-2", "k-3"]]]);

    down.add("k-4");
    store.commitList(list(["k-1", "k-2", "k-3", "k-4"]));
    expect(told).toEqual([["k-1", "k-2", "k-3"], ["k-4"]]);
    down.clear();
    store.commitList(list(["k-1", "k-2", "k-3", "k-4"]));
    expect(store.rows().find((r) => nameOf(r.key) === "k-4")?.hold_until).not.toBeNull();
    expect(told).toHaveLength(2);

    const reopened = new AccountDeviceStore(dir, SERVER, ports);
    reopened.commitList(list(["k-1", "k-2", "k-3", "k-4"]));
    expect(told).toHaveLength(2);

    clock.now += (EXPIRY_DAYS + 1) * 86_400_000;
    reopened.expire();
    expect([reopened.readmit(keyOf("k-1"), list(["k-1", "k-2", "k-3", "k-4"])), told.at(-1)]).toEqual([true, ["k-1"]]);
  });

  test("a row on disk is told even when the write of its hold fails after it", () => {
    const told: string[] = [];
    const { dir, store } = setup({ admitted: (rows) => { told.push(...rows.map((r) => nameOf(r.key))); } });
    const rename = privateStateFs.renameSync;
    const fault = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith(ACCOUNT_DEVICES_FILE) && /"hold_until":\s*"/.test(readFileSync(from, "utf8"))) throw new Error("disk full");
      rename(from, to);
    });
    try { expect(() => store.commitList(list(["k-1"]))).toThrow("disk full"); } finally { fault.mockRestore(); }
    expect([fileKeys(dir), told]).toEqual([["k-1"], ["k-1"]]);
    store.commitList(list(["k-1"]));
    expect([store.rows()[0]?.hold_until !== null, told]).toEqual([true, ["k-1"]]);
  });

  test("an announcement that fails is only logged: the admission stands", () => {
    const asked: string[] = [];
    const { dir, store } = setup({ admitted: (rows) => { asked.push(...rows.map((r) => nameOf(r.key))); throw new Error("no window"); } });
    expect([store.commitList(list(["k-1"])).admitted, asked, fileKeys(dir)]).toEqual([[keyOf("k-1")], ["k-1"], ["k-1"]]);
  });

  test("a row stands while it is admitted: in its hold, then out of it only through the admission guard, and never once expired", () => {
    const guard = { admits: true };
    let settled = 0;
    const { store } = setup({ admits: () => guard.admits, settleNotices: () => { settled++; } });
    store.commitList(list(["k-1"]));
    const [row] = store.rows();
    expect(store.standing(row!.id)).toBe(true);
    guard.admits = false;
    expect(store.standing(row!.id)).toBe(true);
    clock.now += JOIN_HOLD_MS;
    const before = settled;
    expect([store.standing(row!.id), store.access(row!.id), settled]).toEqual([false, { refused: "admission" }, before + 1]);
    guard.admits = true;
    expect([store.standing(row!.id), store.access(row!.id)]).toEqual([true, { ok: true }]);
    clock.now += (EXPIRY_DAYS + 1) * 86_400_000;
    expect([store.standing(row!.id), store.standing("0000000000000000")]).toEqual([false, false]);
  });
});

describe("what the record of how long a key has been let in reads of the rows (witnessed)", () => {
  test("a row counts once it is out of its hold; a waiting row lets nobody in unless a release of this PC's own lets that row in", () => {
    const released = new Set<string>();
    let off = false;
    const { dir, ports, store } = setup({ releaseOf: (id) => (released.has(id) ? "release-1" : null), serviceStep2Off: () => off });
    store.commitList(list(["k-1", "k-2"]));
    expect(store.witnessed()).toEqual([]);
    expect(openAfterHold(store)).toEqual([{ ok: true }, { ok: true }]);
    expect(store.witnessed()).toEqual([{ key: keyOf("k-1"), lets: true, seen: null }, { key: keyOf("k-2"), lets: true, seen: null }]);
    const again = new AccountDeviceStore(dir, SERVER, ports);
    const [one] = again.rows();
    expect(again.witnessed()?.map((r) => r.lets)).toEqual([false, false]);
    released.add(one!.id);
    expect([again.access(one!.id), again.witnessed()?.map((r) => r.lets)]).toEqual([{ ok: true }, [true, false]]);
    off = true;
    expect(again.witnessed()?.map((r) => r.lets)).toEqual([false, false]);
    off = false;
    again.commitList(list(["k-1", "k-2"]));
    expect(again.witnessed()?.map((r) => r.lets)).toEqual([true, true]);
  });
});

describe("a key a person at this PC has just let in", () => {
  test("waits no join hold on its row, also while no notice can be made: making that row live takes none", () => {
    const slots = { free: true };
    const { store } = setup({ hasNoticeSlot: () => slots.free });
    store.commitList(list(["k-1", "k-2"]));
    expect(store.rows().map((r) => r.state)).toEqual(["hold", "hold"]);
    slots.free = false;
    expect(store.commitList(list(["k-1", "k-2", "k-3"], [], 2), undefined, (k) => k === keyOf("k-2")).admitted).toEqual([]);
    expect(store.rows().map((r) => [nameOf(r.key), r.state])).toEqual([["k-1", "hold"], ["k-2", "live"]]);
  });
});

describe("a row that moves with its device's hand-over (a list's `moved`)", () => {
  test("a held row that waits for a whole read keeps waiting under its new key, and gets a fresh hold when the read comes, as it would have under the old", () => {
    const { store } = setup();
    store.commitList(list(["k-old"]));
    const [held] = store.rows();
    expect(held).toMatchObject({ state: "hold" });
    store.waitForRead();
    clock.now += 2 * JOIN_HOLD_MS;
    store.commitList({ ...list(["k-new"]), moved: [{ from: keyOf("k-old"), to: keyOf("k-new") }] });
    const row = store.rows().find((c) => c.key === keyOf("k-new"))!;
    expect([row.no, row.state, Date.parse(row.hold_until!)]).toEqual([held!.no, "hold", clock.now + JOIN_HOLD_MS]);
    expect(store.access(row.id)).toMatchObject({ refused: "join_hold" });
  });
});

describe("the names of the rows", () => {
  test("a row still named by the placeholder takes the list's name for it, from the list's commits alone: a snapshot's leaves it as it is", () => {
    const { store } = setup();
    const named = (label: string) => ({ ...list(["k-1"]), devices: list(["k-1"]).devices.map((e) => ({ ...e, label })) });
    store.commitList(named("Device"));
    expect(store.rows()[0]?.label).toBe("Device");
    store.commitList(named("Dana's tablet"));
    expect(store.rows()[0]?.label).toBe("Device");
    store.commitList({ ...named("Dana's tablet"), names: true });
    expect(store.rows()[0]?.label).toBe("Dana's tablet");
  });
});
