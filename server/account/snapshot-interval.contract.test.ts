import { expect, jest, test } from "bun:test";
import { newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { bounded, relayAccountFixture, relayDevice } from "../relay/test-helpers.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";

test("T51/T60/T65: an idle bound PC applies a snapshot block at its five-minute check", async () => {
  const service = new FakeAccountService();
  service.opensAll = true;
  jest.useFakeTimers();
  let close: (() => void) | undefined;
  try {
    const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, {
      accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch },
    });
    close = fixture.close;
    const serverId = await registerSnapshotPc(service, fixture);
    const { devices, accountMailbox, safetyLog } = fixture.app.context.services;
    const target = await relayDevice(fixture);
    const signerNo = service.registerDevice(ACCOUNT, member.publicKey, "Signer");
    const targetNo = service.registerDevice(ACCOUNT, target.publicKey, "Target");
    await accountMailbox.pull();
    const block = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: target.publicKey, target_no: targetNo,
      signer: member.publicKey, signer_no: signerNo, signed_at: new Date().toISOString(), nonce: newRecordId() }, member.keys.privateKey);
    expect((await service.fetch("https://account.test/v1/safety-records", {
      method: "POST", headers: { authorization: `Bearer ${service.issueToken(ACCOUNT)}` }, body: JSON.stringify({ record: block }),
    })).ok).toBe(true);
    expect(service.mailbox(serverId, ACCOUNT)).toEqual([]);
    expect(devices.has(target.id)).toBe(true);
    const removed = Promise.withResolvers<void>();
    const off = devices.onRemoved(e => { if (e.device_id === target.id) removed.resolve(); });
    const before = service.requests.length;
    try {
      jest.advanceTimersByTime(5 * 60_000);
      jest.useRealTimers();
      await bounded(removed.promise, 2_000);
      expect(service.requests.slice(before)).toContain("POST /v1/pc/snapshot");
      expect(safetyLog?.receipt(block.id)).toMatchObject({ outcome: "applied", id: block.id });
      expect(devices.has(target.id)).toBe(false);
    } finally { off(); }
  } finally {
    close?.();
    jest.useRealTimers();
  }
});
