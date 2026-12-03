import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType, type MuxFrame } from "../../shared/relay-mux.ts";
import { bounded, relayAccountFixture, relayConnection } from "../relay/test-helpers.ts";
import { legacyOrigin } from "./admission-order.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { ask } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

/** A PC in ACCOUNT started with a pre-Step-2 or remotely admitted Step-2 member. */
async function startedPc(legacy = false) {
  const service = new FakeAccountService();
  const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, {
    accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch },
    prepare: stateDir => {
      const pc = PcAccountState.open(stateDir);
      pc.migrate(ACCOUNT, true);
      if (!legacy) pc.admit("remote", "code", null, Date.now());
    },
    origin: legacy ? legacyOrigin : at => ({ from: "remote", how: "code", by: null, admit_no: 1, at }),
  });
  closes.push(() => fixture.close());
  const serverId = await registerSnapshotPc(service, fixture);
  return { fixture, member, service, serverId, services: fixture.app.context.services };
}

async function signIn(pc: Awaited<ReturnType<typeof startedPc>>, features: readonly string[]) {
  const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
  let failed: Extract<MuxFrame, { type: typeof FrameType.SESSION_ERROR }>["payload"] | undefined;
  let ok = false;
  link.onFrame = (frame) => {
    if (frame.type === FrameType.SESSION_ERROR) failed = frame.payload;
    if (frame.type === FrameType.AUTH_OK) ok = true;
  };
  await bounded(link.auth(pc.member, features).then(() => undefined, () => undefined));
  return ok ? "ok" : failed;
}

describe("S2-27 a devices.json row not paired at this PC waits for the first whole read after a start (T41, T42)", () => {
  test("P7/S22: a waiting Step 2 row's sign-in reads the ready service before the periodic pull", async () => {
    const pc = await startedPc();
    await pc.services.accountMailbox.pull();
    pc.service.opensAll = true;
    expect(await signIn(pc, [ACCOUNT_OPENS_ALL_FEATURE])).toBe("ok");
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await link.auth(pc.member, [ACCOUNT_OPENS_ALL_FEATURE]);
    expect((await ask(link, "/api/account/status")).status).toBe(200);
  });

  test("T41: a remotely admitted Step 2 row is held before a whole read; an old app gets internal_error, which forgets no key", async () => {
    const pc = await startedPc();
    expect(pc.services.devices.originOf(pc.member.id)?.from).toBe("remote");
    expect(await signIn(pc, [ACCOUNT_OPENS_ALL_FEATURE])).toEqual({ code: "held", message: "This PC waits for the account's list before letting this device in", hold: { reason: "catching_up" } });
    expect(await signIn(pc, [])).toEqual({ code: "internal_error", message: "internal_error" });
    expect(pc.services.devices.sessionRow(pc.member.id)).toBeNull();
  });

  test("a legacy credential signs in before a whole read with both old and new clients", async () => {
    const pc = await startedPc(true);
    expect(pc.services.devices.originOf(pc.member.id)?.from).toBe("legacy");
    expect(await signIn(pc, [ACCOUNT_OPENS_ALL_FEATURE])).toBe("ok");
    expect(await signIn(pc, [])).toBe("ok");
  });

  test("T42: the first whole read ends the wait for a row the admission guard passes, and changed decisions apply on the next read", async () => {
    const pc = await startedPc();
    const { devices, accountMailbox } = pc.services;
    await accountMailbox.pull();
    pc.service.opensAll = true;
    const frozen = spyOn(devices, "admits").mockReturnValue(false);
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.catchingUp(pc.member.id)).toBe(true);
    frozen.mockRestore();
    expect(devices.catchingUp(pc.member.id)).toBe(true);
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.catchingUp(pc.member.id)).toBe(false);
    expect(await signIn(pc, [ACCOUNT_OPENS_ALL_FEATURE])).toBe("ok");
  });

  test("S22/P7: a legacy member has neither signer nor approval authority until judged", async () => {
    const pc = await startedPc(true);
    const { devices, accountMailbox } = pc.services;
    const authority = () => [
      devices.accountSigner(pc.member.publicKey, ACCOUNT)?.id,
      devices.accountSigner(pc.member.publicKey, ACCOUNT, true)?.id,
      devices.isAccountApproverSession(pc.member.id, pc.member.publicKey),
    ];
    expect(authority()).toEqual([undefined, undefined, false]);
    pc.service.opensAll = true;
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(authority()).toEqual([pc.member.id, pc.member.id, true]);
  });

  test("S22/P7: a waiting cookie credential has no principal until the whole read", async () => {
    const pc = await startedPc();
    const { devices, accountMailbox } = pc.services;
    const cookie = devices.pair(devices.startPairing().code, "Browser", "watch")!;
    expect(devices.catchingUp(cookie.device.id)).toBe(true);
    expect(devices.match(cookie.token)).toBeNull();
    pc.service.opensAll = true;
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.match(cookie.token)).toEqual(cookie.device);
  });
});
