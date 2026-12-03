import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, useEffect } from "react";
import type { DeviceNotice, NoticeAnswer, NoticeSeen } from "../../shared/account-devices-api.ts";
import type { ServerMessage } from "../../shared/protocol.ts";
import { DeviceNotices } from "../components/DevicePairedNotice.tsx";
import { DEVICE_NOTICE_FEATURE, DeviceNoticeWire, deviceNotice } from "./deviceNoticeWire.fixture.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { SettingsProvider } from "./settings.ts";
import { stubProperties } from "./test-helpers.ts";
import { useDeviceNotices, type NoticeSocket } from "./useDeviceNotices.ts";
import { HerdrSocket } from "./ws.ts";

const notice = (seq: number, open = true): DeviceNotice => ({
  seq, id: seq.toString(16).padStart(32, "0"), at: "2026-11-20T04:00:00.000Z", kind: open ? "admit" : "method", how: "list", key: "k".repeat(43), no: 4,
  row: "r1", label: "Galaxy S30", by: null, account: "acct", open, method: "github", two_step: "set",
});

describe("device notices on the real PC socket", () => {
  let page: Page;
  const sockets: HerdrSocket[] = [];
  let result: ReturnType<typeof useDeviceNotices> | undefined;

  function Probe({ socket, visible = true }: { socket: HerdrSocket; visible?: boolean }) {
    result = useDeviceNotices([{ id: "desk", socket }], "desk");
    return visible ? <SettingsProvider><DeviceNotices pc="Desk" notices={result.byPc.get("desk")?.notices ?? []}
      onDismiss={(item) => result?.dismiss("desk", item)} onShown={result.acknowledgeShown} /></SettingsProvider> : null;
  }

  beforeEach(() => {
    page = openPage();
    stubProperties(page.window.document, { visibilityState: "visible" });
    stubProperties(page.window.navigator, { languages: ["en"] });
  });
  afterEach(async () => { await page.render(null); result = undefined; for (const s of sockets.splice(0)) s.close(); await page.close(); });

  async function connect(visible = true) {
    await page.render(null);
    const wire = new DeviceNoticeWire("ws://localhost/ws");
    page.stubGlobals({ WebSocket: class { constructor() { return wire; } } });
    const socket = new HerdrSocket(wire.url);
    sockets.push(socket);
    await page.render(<Probe socket={socket} visible={visible} />);
    socket.connect(); wire.open();
    return { wire, socket };
  }

  const hintLines = (card: Element) => [...card.querySelectorAll('[class="settings-hint"]')]
    .flatMap((line) => [...line.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent ?? ""));
  const cards = () => result?.byPc.get("desk")?.notices ?? [];
  const method = deviceNotice({ id: "b".repeat(32), seq: 2, kind: "method", open: false });
  const run = (fn: () => void) => act(async () => { fn(); });

  async function sendRawNotices(wire: DeviceNoticeWire, signInMethod: string | null, values: readonly unknown[]) {
    await run(() => {
      wire.snapshot();
      for (const [i, two_step] of values.entries()) {
        const payload = { ...notice(i + 1), label: `Phone ${i + 1}`, method: signInMethod, two_step };
        wire.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "device-notice", notice: payload }) }));
      }
    });
    return [...page.container.querySelectorAll('[data-testid="device-notice"]')];
  }

  it("renders two-step hints only when set on method-less admissions, never for unknown/bogus values (T34, T57)", async () => {
    const { wire } = await connect();
    const withMethod = await sendRawNotices(wire, "google", [undefined, "unknown", null, "bogus"]);
    expect(withMethod).toHaveLength(4);
    for (const card of withMethod) {
      const lines = hintLines(card);
      expect([lines.filter((l) => l.startsWith("Google sign-in")), lines.filter((l) => l.toLowerCase().includes("two-step"))]).toEqual([["Google sign-in"], []]);
    }
    const { wire: w2 } = await connect();
    const vals = ["unknown", null, "set", "verified", undefined, "bogus"] as const;
    const withoutMethod = await sendRawNotices(w2, null, vals);
    expect(withoutMethod.map((c) => hintLines(c).filter((l) => l.toLowerCase().includes("two-step sign-in"))))
      .toEqual([[], [], ["Two-step sign-in set on the account"], [], [], []]);
  });

  it("T57, P15: handles decision replacement, reconnect survival, and non-resurrecting replay", async () => {
    const { wire, socket } = await connect();
    const admission = deviceNotice({ row: "row-1" }), decided = { ...admission, open: false };
    await run(() => { wire.snapshot(); wire.read({ type: "device-notice", notice: admission }); });
    expect(wire.seen()).toEqual([{ type: "notice-seen", seq: 1 }]);
    await run(() => { wire.close(); });
    expect(cards()).toEqual([]);
    await run(() => { socket.connect(); wire.open(); });
    expect(cards()).toEqual([]);
    await run(() => { wire.snapshot(); wire.read({ type: "device-notice-replay", replay: { notices: [], cut: 0 } }); });
    expect([cards(), wire.seen()]).toEqual([[admission], [{ type: "notice-seen", seq: 1 }]]);
    await run(() => { wire.read({ type: "device-notice", notice: decided }); });
    expect(cards()).toEqual([decided]);
    await run(() => { result?.dismiss("desk", decided); });
    expect(cards()).toEqual([]);

    const { wire: w2 } = await connect();
    const rowless = deviceNotice();
    const replay = { type: "device-notice-replay", replay: { notices: [rowless, method], cut: 0 } } as const;
    await run(() => { w2.snapshot(); w2.read(replay); });
    await run(() => { result?.dismiss("desk", rowless); result?.dismiss("desk", method); });
    expect(cards()).toEqual([rowless]);
    await run(() => { w2.read(replay); });
    expect(cards()).toEqual([rowless]);
  });

  it("T57, G5, P10: acknowledges replay on capability snapshot, orders live frames, and waits for card render", async () => {
    const { wire, socket } = await connect();
    await run(() => {
      wire.read({ type: "features", herdr_lifetime: "new", connection: "desk-1", features: [DEVICE_NOTICE_FEATURE] });
      wire.read({ type: "device-notice-replay", replay: { notices: [deviceNotice(), method], cut: 0 } });
    });
    expect([socket.accountOpensAll(), wire.seen(), cards()]).toEqual([false, [], []]);
    await run(() => { wire.snapshot(); });
    const afterSnap = [...wire.seen()], beforeDismiss = wire.sent.length;
    await run(() => { result?.dismiss("desk", method); });
    expect([afterSnap, wire.sent.slice(beforeDismiss), cards()]).toEqual([[{ type: "notice-seen", seq: 2 }], [], [deviceNotice()]]);

    const { wire: w2 } = await connect();
    await run(() => {
      w2.read({ type: "features", herdr_lifetime: "new", connection: "desk-1", features: [DEVICE_NOTICE_FEATURE] });
      w2.read({ type: "device-notice-replay", replay: { notices: [deviceNotice({ seq: 4 })], cut: 0 } });
      w2.read({ type: "device-notice", notice: { ...method, seq: 5 } });
    });
    expect(w2.seen()).toEqual([]);
    await run(() => { w2.snapshot(); });
    const confirmed = page.container.textContent ?? "", ackAfter = w2.seen();
    await run(() => { w2.read({ type: "device-notice", notice: deviceNotice({ id: "c".repeat(32), seq: 6 }) }); });
    expect([confirmed.includes("A sign-in method was added"), ackAfter, w2.seen()])
      .toEqual([true, [{ type: "notice-seen", seq: 5 }], [{ type: "notice-seen", seq: 5 }, { type: "notice-seen", seq: 6 }]]);

    const { wire: w3, socket: s3 } = await connect(false);
    await run(() => { w3.snapshot(); w3.read({ type: "device-notice", notice: method }); });
    expect(w3.seen()).toEqual([]);
    await page.render(<Probe socket={s3} />);
    expect([page.container.textContent?.includes("A sign-in method was added"), w3.seen()]).toEqual([true, [{ type: "notice-seen", seq: 2 }]]);
  });

  it("G5, P15: ignores unadvertised frames, hides on capability withdrawal, and exposes replay cut count", async () => {
    const { wire } = await connect();
    await run(() => { wire.read({ type: "device-notice-replay", replay: { notices: [deviceNotice()], cut: 7 } }); wire.snapshot([]); wire.read({ type: "device-notice", notice: method }); });
    const before = result?.byPc.has("desk");
    await run(() => { wire.snapshot(); });
    expect([before, result?.byPc.has("desk"), wire.seen()]).toEqual([false, false, []]);

    const { wire: w2 } = await connect();
    await run(() => { w2.snapshot(); w2.read({ type: "device-notice", notice: deviceNotice() }); });
    expect(cards()).toHaveLength(1);
    await run(() => { w2.snapshot([]); });
    const withdrawn = cards();
    await run(() => { w2.read({ type: "device-notice", notice: method }); w2.snapshot(); });
    expect([withdrawn, cards(), w2.seen()]).toEqual([[], [deviceNotice()], [{ type: "notice-seen", seq: 1 }]]);

    const { wire: w3 } = await connect();
    await run(() => { w3.snapshot(); w3.read({ type: "device-notice-replay", replay: { notices: [], cut: 12 } }); });
    expect(result).toHaveProperty("cut", 12);
    await run(() => { w3.read({ type: "device-notice", notice: method }); });
    expect(result).toHaveProperty("cut", 12);
    await run(() => { w3.snapshot([]); });
    expect(result).toHaveProperty("cut", 0);
  });
});

class FakeSocket implements NoticeSocket {
  readonly sent: (NoticeSeen | NoticeAnswer)[] = [];
  offers = true;
  private readonly handlers = new Set<(message: ServerMessage) => void>();
  on(h: (m: ServerMessage) => void) { this.handlers.add(h); return () => { this.handlers.delete(h); }; }
  onDisconnect() { return () => {}; }
  accountOpensAll() { return this.offers; }
  sendNotice(m: NoticeSeen | NoticeAnswer) { if (!this.offers) return false; this.sent.push(m); return true; }
  receive(m: ServerMessage) { for (const h of this.handlers) h(m); }
}

describe("each PC's device notices in the app", () => {
  let page: Page;
  let seen: ReturnType<typeof useDeviceNotices> | undefined;
  beforeEach(() => { page = openPage(); });
  afterEach(async () => { await page.close(); });

  function Probe({ sockets, onClose }: { sockets: readonly { id: string; socket: NoticeSocket }[]; onClose?: (pcId: string, noticeId: string) => void }) {
    const current = useDeviceNotices(sockets, "desk", onClose);
    seen = current;
    const notices = current.byPc.get("desk")?.notices, newest = notices?.at(-1)?.seq, { acknowledgeShown } = current;
    useEffect(() => { if (newest !== undefined) acknowledgeShown(newest); }, [acknowledgeShown, newest]);
    return <>{notices?.map((item) => <p key={item.id}>{item.label}</p>)}</>;
  }

  const renderDesk = async (opts: { offers?: boolean; onClose?: (pcId: string, noticeId: string) => void } = {}) => {
    const desk = new FakeSocket();
    if (opts.offers === false) desk.offers = false;
    await page.render(<Probe sockets={[{ id: "desk", socket: desk }]} onClose={opts.onClose} />);
    return desk;
  };
  const deliver = (desk: FakeSocket, ...msgs: ServerMessage[]) => act(async () => { for (const m of msgs) desk.receive(m); });

  it("T57, G5: deduplicates replay acks, dismisses only non-open notices, and gates acks on capability", async () => {
    const desk = await renderDesk();
    await deliver(desk, { type: "device-notice-replay", replay: { notices: [notice(2), notice(3, false)], cut: 0 } });
    await deliver(desk, { type: "device-notice", notice: notice(3, false) });
    expect([seen!.byPc.get("desk")?.notices.map((i) => i.seq), desk.sent]).toEqual([[2, 3], [{ type: "notice-seen", seq: 3 }]]);
    await act(async () => { seen!.dismiss("desk", notice(3, false)); seen!.dismiss("desk", notice(2)); });
    expect([seen!.byPc.get("desk")?.notices.map((i) => i.seq), desk.sent.filter((m) => m.type === "notice-answer")]).toEqual([[2], []]);

    const d2 = await renderDesk({ offers: false });
    await deliver(d2, { type: "device-notice-replay", replay: { notices: [notice(5)], cut: 0 } });
    expect(d2.sent).toEqual([]);
    d2.offers = true;
    await deliver(d2, { type: "device-notice", notice: notice(6, false) });
    expect(d2.sent).toEqual([{ type: "notice-seen", seq: 6 }]);
  });

  it("S2P-9, S2P-11: reports closed admission ID on confirmation and never resurrects it from replay", async () => {
    const closed: [string, string][] = [];
    const desk = await renderDesk({ onClose: (pc, id) => closed.push([pc, id]) });
    const admission = notice(1);
    const confirmed = deviceNotice({ ...admission, id: "b".repeat(32), seq: 2, kind: "confirm", how: "its_me", open: false });
    await deliver(desk, { type: "device-notice", notice: admission });
    expect(closed).toEqual([]);
    await deliver(desk, { type: "device-notice", notice: confirmed });
    expect(closed).toEqual([["desk", admission.id]]);

    const d2 = await renderDesk();
    const close = { ...admission, seq: 3, open: false }, unrelated = { ...notice(4), no: 5, open: false };
    await deliver(d2, { type: "device-notice", notice: admission });
    await deliver(d2, { type: "device-notice-replay", replay: { notices: [confirmed, close, unrelated], cut: 0 } });
    expect(seen?.byPc.get("desk")?.notices.map((i) => i.id)).toEqual([confirmed.id, unrelated.id]);
  });
});
