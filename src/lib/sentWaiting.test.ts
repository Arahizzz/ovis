import { describe, expect, it } from "bun:test";
import { clearMachineWaitingSends, currentWaitingSends, dismissWaitingSend, forgetMachineWaitingSends, forgetWaitingBaseline, forgetWaitingSends, expireWaitingSends, markUnanswered, observeWaitingClock, pruneWaitingSends, rememberWaitingSend, restingSince, settleWaitingSends, stampedBaseline, WAITING_SEND_MS, WAITING_STUCK_MS, waitingBaseline, waitingKey } from "./sentWaiting.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import type { Machine } from "../../shared/machines.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { memoryStorage, withGlobals } from "./test-helpers.ts";

const user = (text: string, at = 2): ConversationTurn => ({ role: "user", ts: new Date(at).toISOString(), parts: [{ kind: "text", text }] });
const assistant = (text: string, at = 2): ConversationTurn => ({ ...user(text, at), role: "assistant" });
const texts = (key: string) => currentWaitingSends(key).map((s) => s.text);
const answered = (key: string) => currentWaitingSends(key).map((s) => [s.text, s.unanswered]);
const readAt = (key: string, turns: ConversationTurn[], at: number) => {
  observeWaitingClock(key, new Date(at).toISOString(), 0, at);
  settleWaitingSends(key, turns, at, true);
};
const readOn = (api: typeof import("./sentWaiting.ts"), key: string, turns: ConversationTurn[], at: number) => {
  api.observeWaitingClock(key, new Date(at).toISOString(), 0, at);
  api.settleWaitingSends(key, turns, at, true);
};

let probes = 0;
function withKey<T>(name: string, fn: (key: string) => T, machine = "local"): T {
  const key = waitingKey(machine, name);
  try { return fn(key); } finally { forgetWaitingSends(key); }
}
async function withKeyAsync<T>(name: string, fn: (key: string) => Promise<T>, machine = "local"): Promise<T> {
  const key = waitingKey(machine, name);
  try { return await fn(key); } finally { forgetWaitingSends(key); }
}
function transcriptHolds(send: { text: string; at: number }, turns: readonly ConversationTurn[]): boolean {
  return withKey(`probe-${++probes}`, (key) => {
    rememberWaitingSend(key, send.text, send.at);
    settleWaitingSends(key, turns, send.at + 1);
    return currentWaitingSends(key).length === 0;
  });
}
const waitingText = (send: { text: string; at: number } | null, turns: readonly ConversationTurn[]): string | null =>
  send === null || transcriptHolds(send, turns) ? null : send.text;

describe("waitingText", () => {
  const send = { pane: "p1", text: "还有发消息提示：未确认。重新发送前请检查终端。", at: 1 };
  const NOV5 = Date.parse("2026-11-05T10:00:00Z");
  const OCT29 = Date.parse("2026-10-29T10:00:00Z");
  const OCT29_S2 = Date.parse("2026-10-29T10:00:02Z");

  it("keeps a sent message in view until the transcript has it", () => {
    expect(waitingText(send, [assistant("earlier")])).toBe(send.text);
    expect(waitingText(send, [assistant("earlier"), user(send.text)])).toBeNull();
  });

  it("reads the copy the terminal writes as the same message", () => {
    expect(transcriptHolds({ ...send, text: "ask @alice" }, [user("ask @alice ")])).toBe(true);
    expect(transcriptHolds({ ...send, text: "one\ntwo" }, [user("one  \r\ntwo")])).toBe(true);
    expect(transcriptHolds(send, [user(`  ${send.text}  `)])).toBe(true);
  });

  it("does not take a message that differs only in its spaces for this one", () => {
    expect(transcriptHolds({ ...send, text: "change a b to c" }, [user("change ab to c")])).toBe(false);
    expect(transcriptHolds({ ...send, text: "rename user id" }, [user("renameuserid")])).toBe(false);
  });

  it("reads a tab as four spaces in a Pi transcript only, where Pi records it so", () => {
    const leftWaiting = (sends: readonly string[], recorded: string, source: "pi-transcript" | "claude-transcript"): string[] =>
      withKey(`probe-${++probes}`, (key) => {
        sends.forEach((text, i) => rememberWaitingSend(key, text, i + 1));
        settleWaitingSends(key, [user(recorded, sends.length + 1)], sends.length + 2, true, source);
        return texts(key);
      });
    for (const [sends, recorded, source, expected] of [
      [["compare A\tB"], "compare A    B", "pi-transcript", []],
      [["compare A\tB", "compare A    B"], "compare A    B", "pi-transcript", ["compare A    B"]],
      [["compare A\tB"], "compare A    B", "claude-transcript", ["compare A\tB"]],
      [["compare A\tB", "compare A    B"], "compare A    B", "claude-transcript", ["compare A\tB"]],
      [["compare A    B", "compare A\tB"], "compare A\tB", "claude-transcript", ["compare A    B"]],
    ] as const) expect(leftWaiting(sends, recorded, source)).toEqual([...expected]);
  });

  it("does not take another turn's words for it", () => {
    expect(transcriptHolds(send, [user("还有发消息提示")])).toBe(false);
    expect(transcriptHolds(send, [assistant(send.text)])).toBe(false);
  });

  it("says nothing for an empty message or no message", () => {
    expect([waitingText(null, []), waitingText({ ...send, text: "   " }, []), waitingText({ ...send, text: "x" }, [])]).toEqual([null, null, "x"]);
  });

  it("keeps a repeated message waiting when only an earlier matching user turn exists", () => {
    expect(waitingText({ ...send, at: Date.parse("2026-10-29T10:00:01Z") }, [{ ...user(send.text), ts: "2026-10-29T10:00:00Z" }])).toBe(send.text);
  });

  it("does not settle pending yes from yes, please proceed with the changes", () => {
    expect(waitingText({ ...send, text: "yes" }, [user("yes, please proceed with the changes")])).toBe("yes");
  });

  it("does not settle an unmarked shortened copy", () => {
    expect(transcriptHolds({ ...send, text: "Please review the complete implementation and report the remaining issues" }, [user("Please review the complete implementation")])).toBe(false);
  });

  it("does not take an ellipsized opening for the whole message: the transcript keeps user turns whole", () => {
    const text = "Please inspect the deployment configuration and then apply safe changes";
    expect(transcriptHolds({ ...send, text }, [user("Please inspect the deployment configuration…")])).toBe(false);
    expect(transcriptHolds({ ...send, text }, [user("Please inspect the deployment configuration...")])).toBe(false);
  });

  it("gives a command no waiting line: Claude writes it as a command, never as this user turn", () => {
    withKey("commands", (key) => {
      for (const command of ["/cost", "  /model sonnet", "! ls"]) rememberWaitingSend(key, command, 1);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles a send from a browser whose clock runs ahead of the PC, by the turns the chat held when it was sent", () => {
    withKey("clock-ahead", (key) => {
      const earlier = user("earlier", OCT29);
      settleWaitingSends(key, [earlier], OCT29 + 60_200);
      rememberWaitingSend(key, "hello", OCT29 + 60_500, waitingBaseline(key));
      settleWaitingSends(key, [earlier, user("hello", OCT29 + 800)], OCT29 + 60_900);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps a repeated send waiting past the identical turn the chat held when it was sent, whatever the browser's clock", () => {
    withKey("clock-behind", (key) => {
      const earlier = user("repeat", OCT29);
      settleWaitingSends(key, [earlier], OCT29 - 59_800);
      rememberWaitingSend(key, "repeat", OCT29 - 59_500, waitingBaseline(key));
      settleWaitingSends(key, [earlier], OCT29 - 59_300);
      expect(texts(key)).toEqual(["repeat"]);
      settleWaitingSends(key, [earlier, user("repeat", OCT29 + 5_000)]);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps a second send's own waiting line without overwriting the first", () => {
    withKey("two-sends", (key) => {
      rememberWaitingSend(key, "first message", 1); rememberWaitingSend(key, "second message", 2);
      expect(texts(key)).toEqual(["first message", "second message"]);
      const firstTurn = user("first message", 3);
      settleWaitingSends(key, [firstTurn]);
      expect(texts(key)).toEqual(["second message"]);
      settleWaitingSends(key, [firstTurn, user("second message", 4)]);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("one turn settles only one of two identical sends, even across refreshes", () => {
    withKey("identical-sends", (key) => {
      rememberWaitingSend(key, "repeat", 1); rememberWaitingSend(key, "repeat", 1);
      const original = currentWaitingSends(key), firstTurn = user("repeat", 3);
      settleWaitingSends(key, [firstTurn]); expect(currentWaitingSends(key)).toEqual([original[1]!]);
      settleWaitingSends(key, [firstTurn]); expect(currentWaitingSends(key)).toEqual([original[1]!]);
      settleWaitingSends(key, [firstTurn, user("repeat", 4)]); expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps a send with no transcript turn and settles it when its delayed turn appears", () => {
    withKey("delayed-send", (key) => {
      rememberWaitingSend(key, "delayed", 1);
      const before = currentWaitingSends(key);
      settleWaitingSends(key, []);
      expect(currentWaitingSends(key)).toBe(before);
      expect(currentWaitingSends(key)).toHaveLength(1);
      settleWaitingSends(key, [user("delayed", 10_000)]);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("never treats an undated or invalidly dated turn as evidence for a new send", () => {
    expect(transcriptHolds(send, [{ ...user(send.text), ts: null }])).toBe(false);
    expect(transcriptHolds(send, [{ ...user(send.text), ts: "invalid" }])).toBe(false);
    expect(transcriptHolds({ ...send, text: "Please review the complete implementation and report issues", at: 10 }, [user("Please review the complete implementation…", 9)])).toBe(false);
  });

  it("keeps a send waiting past an identical turn written before it that the chat had not shown yet", () => {
    withKey("refresh-lag", (key) => {
      settleWaitingSends(key, [user("earlier", 1000)], 1500);
      rememberWaitingSend(key, "repeat", 3000, waitingBaseline(key));
      settleWaitingSends(key, [user("earlier", 1000), user("repeat", 2037)], 3200);
      expect(texts(key)).toEqual(["repeat"]);
      settleWaitingSends(key, [user("earlier", 1000), user("repeat", 2037), user("repeat", 3500)], 3600);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps a send waiting past an identical turn another device wrote just before it, though the chat read its turns long after the newest", () => {
    withKey("other-device", (key) => {
      const earlier = user("earlier", NOV5 + 37);
      settleWaitingSends(key, [earlier], NOV5 + 12_100, true);
      observeWaitingClock(key, new Date(NOV5 + 10_037).toISOString(), 100);
      rememberWaitingSend(key, "repeat", NOV5 + 14_500, waitingBaseline(key, 2_500));
      settleWaitingSends(key, [earlier, user("repeat", NOV5 + 11_037)], NOV5 + 15_000, true);
      expect(texts(key)).toEqual(["repeat"]);
      settleWaitingSends(key, [earlier, user("repeat", NOV5 + 11_037), user("repeat", NOV5 + 12_800)], NOV5 + 15_200, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("bounds an idle chat's send by its last read, a 304 from a bridge upgraded since its turns were read too", () => {
    withKey("idle-chat", (key) => {
      const earlier = user("earlier", NOV5 + 37);
      settleWaitingSends(key, [earlier], NOV5 + 602_100, true);
      observeWaitingClock(key, undefined, 0);
      observeWaitingClock(key, new Date(NOV5 + 1_200_000).toISOString(), 600_050);
      rememberWaitingSend(key, "same words", NOV5 + 1_207_000, waitingBaseline(key, 605_000));
      settleWaitingSends(key, [earlier, user("same words", NOV5 + 1_204_700)], NOV5 + 1_207_300, true);
      expect(texts(key)).toEqual(["same words"]);
      settleWaitingSends(key, [earlier, user("same words", NOV5 + 1_204_700), user("same words", NOV5 + 1_205_200)], NOV5 + 1_207_500, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps the clock of the answer that arrived last, though an older read's body was parsed after it", () => {
    withKey("late-body", (key) => {
      settleWaitingSends(key, [], NOV5, true);
      observeWaitingClock(key, new Date(NOV5).toISOString(), 300);
      observeWaitingClock(key, new Date(NOV5 + 10_000).toISOString(), 200);
      rememberWaitingSend(key, "after the correction", NOV5 + 500, waitingBaseline(key, 500));
      settleWaitingSends(key, [user("after the correction", NOV5 + 301)], NOV5 + 700, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("counts a sleep the monotonic clock missed: another device's identical turn during it is not this send's", () => {
    withKey("slept", (key) => {
      settleWaitingSends(key, [], NOV5, true);
      observeWaitingClock(key, new Date(NOV5).toISOString(), 1_000, NOV5);
      rememberWaitingSend(key, "repeat", NOV5 + 3_600_000, waitingBaseline(key, 2_000, NOV5 + 3_600_000));
      settleWaitingSends(key, [user("repeat", NOV5 + 3_590_000)], NOV5 + 3_600_300, true);
      expect(texts(key)).toEqual(["repeat"]);
      settleWaitingSends(key, [user("repeat", NOV5 + 3_590_000), user("repeat", NOV5 + 3_600_200)], NOV5 + 3_600_500, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("allows for the two clocks drifting apart since the chat's last read", () => {
    withKey("clock-drift", (key) => {
      const earlier = user("earlier", NOV5 + 37);
      settleWaitingSends(key, [earlier], NOV5 + 600_000, true);
      observeWaitingClock(key, new Date(NOV5 + 600_000).toISOString(), 0);
      rememberWaitingSend(key, "an hour later", NOV5 + 4_200_000, waitingBaseline(key, 3_600_000));
      settleWaitingSends(key, [earlier, user("an hour later", NOV5 + 4_199_900)], NOV5 + 4_200_300, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles an immediate send by the PC's stamp though the PC's clock was set back since the chat's last read", () => {
    withKey("pc-set-back", (key) => {
      const earlier = user("earlier", NOV5 + 37);
      settleWaitingSends(key, [earlier], NOV5 + 10_100, true);
      observeWaitingClock(key, new Date(NOV5 + 10_037).toISOString(), 100);
      rememberWaitingSend(key, "after the correction", NOV5 + 12_100, stampedBaseline(waitingBaseline(key, 2_100), new Date(NOV5 - 17_963).toISOString(), NOV5 + 12_100));
      settleWaitingSends(key, [earlier, user("after the correction", NOV5 - 17_800)], NOV5 + 12_400, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps an immediate send past an identical turn written just before it an hour after the chat's last read", () => {
    withKey("stamped-late", (key) => {
      const earlier = user("earlier", NOV5 + 37);
      settleWaitingSends(key, [earlier], NOV5 + 600_000, true);
      observeWaitingClock(key, new Date(NOV5 + 600_000).toISOString(), 0);
      rememberWaitingSend(key, "repeat", NOV5 + 4_200_000, stampedBaseline(waitingBaseline(key, 3_600_000), new Date(NOV5 + 4_199_037).toISOString(), NOV5 + 4_200_000));
      settleWaitingSends(key, [earlier, user("repeat", NOV5 + 4_198_037)], NOV5 + 4_200_300, true);
      expect(texts(key)).toEqual(["repeat"]);
      settleWaitingSends(key, [earlier, user("repeat", NOV5 + 4_198_037), user("repeat", NOV5 + 4_199_237)], NOV5 + 4_200_500, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles a send by its own turn though this browser's wall clock stepped since the chat's read", () => {
    withKey("clock-step", (key) => {
      const earlier = user("earlier", NOV5 + 37);
      settleWaitingSends(key, [earlier], NOV5 + 10_100, true);
      observeWaitingClock(key, new Date(NOV5 + 10_037).toISOString(), 100);
      rememberWaitingSend(key, "after the step", NOV5 + 13_500, waitingBaseline(key, 2_500));
      settleWaitingSends(key, [earlier, user("after the step", NOV5 + 12_600)], NOV5 + 13_700, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("bounds an empty chat's read by the PC's clock too: another device's identical first message is not this send's", () => {
    withKey("other-device-empty", (key) => {
      settleWaitingSends(key, [], NOV5 + 60_100, true);
      observeWaitingClock(key, new Date(NOV5 + 37).toISOString(), 0);
      rememberWaitingSend(key, "first", NOV5 + 68_000, waitingBaseline(key, 7_963));
      settleWaitingSends(key, [user("first", NOV5 + 5_037)], NOV5 + 68_500, true);
      expect(texts(key)).toEqual(["first"]);
      settleWaitingSends(key, [user("first", NOV5 + 5_037), user("first", NOV5 + 8_300)], NOV5 + 68_900, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("waits for the text that was typed: paste markers the composer strips are not part of it", () => {
    withKey("paste-markers", (key) => {
      rememberWaitingSend(key, "\u001b[200~/cost\u001b[201~", 1);
      expect(currentWaitingSends(key)).toEqual([]);
      rememberWaitingSend(key, "hello\u001b[201~", 1);
      settleWaitingSends(key, [user("hello", 2)]);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("says a send unanswered a minute on, the agent at rest and the chat read since, and keeps it", () => {
    withKey("unanswered", (key) => {
      const earlier = user("earlier", 500), text = "the turn the agent failed before writing it";
      readAt(key, [earlier], 900);
      rememberWaitingSend(key, text, 1_000);
      markUnanswered(key, 1_000 + WAITING_SEND_MS);
      expect(currentWaitingSends(key).map((s) => s.unanswered)).toEqual([undefined]);
      restingSince(key, 1_000 + WAITING_SEND_MS);
      markUnanswered(key, 1_000 + WAITING_SEND_MS + 1);
      expect(currentWaitingSends(key).map((s) => s.unanswered)).toEqual([undefined]);
      readAt(key, [earlier], 1_000 + WAITING_SEND_MS + 2);
      markUnanswered(key, 1_000 + WAITING_SEND_MS + 3);
      expect(answered(key)).toEqual([[text, true]]);
      readAt(key, [earlier, user(text, 1_000 + WAITING_SEND_MS + 5)], 1_000 + WAITING_SEND_MS + 10);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("counts an unchanged read (a 304) as a read since the agent came to rest", async () => {
    await withKeyAsync("unchanged-read", async (key) => {
      readAt(key, [user("earlier", 500)], 900);
      rememberWaitingSend(key, "never recorded", 1_000);
      restingSince(key, 1_000 + WAITING_SEND_MS);
      observeWaitingClock(key, new Date(1_000 + WAITING_SEND_MS + 5).toISOString(), 0, Date.now(), true);
      await Promise.resolve();
      expect(currentWaitingSends(key).map((s) => s.unanswered)).toEqual([true]);
    });
  });

  it("judges a send by the turns of the read that came at rest, once the chat holds them, not by the read before", async () => {
    await withKeyAsync("production-order", async (key) => {
      readAt(key, [user("earlier", 500)], 900);
      rememberWaitingSend(key, "the turn", 1_000);
      restingSince(key, 1_500);
      observeWaitingClock(key, new Date(1_000 + WAITING_SEND_MS).toISOString(), 0, 1_000 + WAITING_SEND_MS);
      await Promise.resolve();
      expect(currentWaitingSends(key).map((s) => s.unanswered)).toEqual([undefined]);
      settleWaitingSends(key, [user("earlier", 500), user("the turn, reworded", 2_000)], 1_000 + WAITING_SEND_MS, true);
      await Promise.resolve();
      expect(currentWaitingSends(key)).toEqual([]);
      rememberWaitingSend(key, "another", 1_000 + WAITING_SEND_MS + 1);
      restingSince(key, null); restingSince(key, 1_000 + 2 * WAITING_SEND_MS);
      settleWaitingSends(key, [user("earlier", 500), user("the turn, reworded", 2_000)], 1_000 + 3 * WAITING_SEND_MS, true);
      markUnanswered(key, 1_000 + 3 * WAITING_SEND_MS);
      expect(currentWaitingSends(key).map((s) => s.unanswered)).toEqual([undefined]);
    });
  });

  it("takes no other send's own turn for the one an earlier send never got", () => {
    withKey("claimed", (key) => {
      readAt(key, [user("earlier", 500)], 900);
      rememberWaitingSend(key, "failed first", 1_000); rememberWaitingSend(key, "answered second", 1_100);
      restingSince(key, 1_500);
      readAt(key, [user("earlier", 500), user("answered second", 1_200)], 1_000 + WAITING_SEND_MS);
      markUnanswered(key, 1_000 + WAITING_SEND_MS + 1);
      expect(answered(key)).toEqual([["failed first", true]]);
    });
  });

  it("gives the same words sent again after one went unanswered their own turn, and keeps the first said unanswered", () => {
    withKey("resent", (key) => {
      const earlier = assistant("earlier");
      readAt(key, [earlier], 900);
      rememberWaitingSend(key, "fix the bug", 1_000, waitingBaseline(key, 0, 1_000));
      restingSince(key, 1_500);
      readAt(key, [earlier], 1_000 + WAITING_SEND_MS);
      markUnanswered(key, 1_000 + WAITING_SEND_MS + 1);
      const again = 1_000 + 2 * WAITING_SEND_MS;
      restingSince(key, null);
      rememberWaitingSend(key, "fix the bug", again, waitingBaseline(key, 0, again));
      const turns = [earlier, user("fix the bug", again + 100), assistant("fixed", again + 200)];
      readAt(key, turns, again + 300);
      expect(currentWaitingSends(key).map((s) => [s.at, s.unanswered])).toEqual([[1_000, true]]);
      restingSince(key, again + 400);
      readAt(key, turns, again + WAITING_SEND_MS + 500);
      markUnanswered(key, again + WAITING_SEND_MS + 501);
      expect(currentWaitingSends(key).map((s) => [s.at, s.unanswered])).toEqual([[1_000, true]]);
    });
  });

  it("keeps a send on its way while the agent rests, past the long while, until a read says what became of it", () => {
    withKey("reopened", (key) => {
      readAt(key, [assistant("earlier")], 900);
      rememberWaitingSend(key, "sent, then the chat was closed", 1_000);
      const reopened = 1_000 + WAITING_STUCK_MS + 5 * 60_000;
      restingSince(key, reopened); markUnanswered(key, reopened); expireWaitingSends(key, reopened);
      expect(currentWaitingSends(key).map((s) => s.unanswered)).toEqual([undefined]);
      readAt(key, [assistant("earlier")], reopened + 1);
      markUnanswered(key, reopened + 2);
      expect(answered(key)).toEqual([["sent, then the chat was closed", true]]);
    });
  });

  it("lets a send go, not unanswered, when the agent wrote a turn for it the chat does not match", () => {
    for (const written of [user("the turn, as the agent rewrote it", 2_000), { ...user("the turn"), ts: null }]) {
      withKey("rewritten", (key) => {
        readAt(key, [user("earlier", 500)], 900);
        rememberWaitingSend(key, "the turn", 1_000);
        restingSince(key, 1_500);
        readAt(key, [user("earlier", 500), written], 1_000 + WAITING_SEND_MS);
        markUnanswered(key, 1_000 + WAITING_SEND_MS + 1);
        expect(currentWaitingSends(key)).toEqual([]);
      });
    }
  });

  it("lets a send still on its way go after a long while, the agent never at rest", () => {
    withKey("stuck", (key) => {
      rememberWaitingSend(key, "sent while it works", 1_000);
      expireWaitingSends(key, 1_000 + WAITING_STUCK_MS - 1);
      expect(currentWaitingSends(key)).toHaveLength(1);
      expireWaitingSends(key, 1_000 + WAITING_STUCK_MS);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  const unanswered = (api: typeof import("./sentWaiting.ts"), machine: string, key: string, text: string, at: number) => {
    paneLifetimes.observe([{ id: machine, snapshot: { panes: [], herdr_lifetime: `${machine}-herdr` } } as unknown as Machine], (item) => item.pane_id);
    api.settleWaitingSends(key, [], at - 1, true);
    api.rememberWaitingSend(key, text, at);
    api.restingSince(key, at + 1);
    readOn(api, key, [], at + WAITING_SEND_MS);
    api.markUnanswered(key, at + WAITING_SEND_MS + 1);
  };
  const withTab = <T>(fn: (tab: { storage: Storage; load: (page: string) => Promise<typeof import("./sentWaiting.ts")> }) => Promise<T>) => {
    const storage = memoryStorage();
    return withGlobals({ sessionStorage: storage }, () => fn({ storage, load: (page: string) => import(`./sentWaiting.ts?${page}`) }));
  };

  it("keeps an unanswered send through a lost connection, and lets it go once the user dismisses it", async () => {
    await withKeyAsync("kept", async (key) => {
      unanswered(await import("./sentWaiting.ts"), "unanswered-pc", key, "first", 1_000);
      rememberWaitingSend(key, "second", 1_000 + WAITING_SEND_MS);
      clearMachineWaitingSends("unanswered-pc");
      expect(texts(key)).toEqual(["first"]);
      dismissWaitingSend(key, currentWaitingSends(key)[0]!.id);
      expect(currentWaitingSends(key)).toEqual([]);
    }, "unanswered-pc");
  });

  it("reads this tab's unanswered sends back after a reload, under the herdr they were kept under only", async () => {
    await withTab(async ({ storage, load }) => {
      const before = await load("before-reload"), now = Date.now();
      const same = before.waitingKey("reload-same", "w1:p1"), replaced = before.waitingKey("reload-replaced", "w1:p1");
      unanswered(before, "reload-same", same, "lost on reload before", now - WAITING_SEND_MS);
      unanswered(before, "reload-replaced", replaced, "said to another herdr's pane", now - WAITING_SEND_MS);
      before.rememberWaitingSend(same, "still on its way", now);
      paneLifetimes.observe([{ id: "reload-replaced", snapshot: { panes: [], herdr_lifetime: "a-new-herdr" } } as unknown as Machine], (item) => item.pane_id);
      const after = await load("after-reload");
      expect(after.currentWaitingSends(same).map((s) => [s.text, s.unanswered])).toEqual([["lost on reload before", true]]);
      expect(after.currentWaitingSends(replaced)).toEqual([]);
      after.dismissWaitingSend(same, after.currentWaitingSends(same)[0]!.id);
      expect(storage.length).toBe(0);
    });
  });

  it("matches an unanswered send after a reload to no turn it would not have taken before", async () => {
    await withTab(async ({ load }) => {
      const before = await load("kept-turns-before");
      paneLifetimes.observe([{ id: "kept-turns", snapshot: { panes: [], herdr_lifetime: "kept-turns-herdr" } } as unknown as Machine], (item) => item.pane_id);
      const sent = Date.now() - 10 * WAITING_SEND_MS;
      const taken = before.waitingKey("kept-turns", "taken"), takenTurns = [assistant("earlier"), user("yes", sent + 200)];
      readOn(before, taken, [assistant("earlier")], sent - 50);
      before.rememberWaitingSend(taken, "yes", sent, before.waitingBaseline(taken, 0, sent));
      before.rememberWaitingSend(taken, "yes", sent + 100, before.waitingBaseline(taken, 0, sent + 100));
      before.restingSince(taken, sent + 300);
      readOn(before, taken, takenTurns, sent + WAITING_SEND_MS + 100);
      before.markUnanswered(taken, sent + WAITING_SEND_MS + 101);
      const held = before.waitingKey("kept-turns", "held"), heldTurns = [user("go", sent + 3_000), assistant("ok")];
      readOn(before, held, heldTurns, sent);
      before.rememberWaitingSend(held, "go", sent + 10, before.waitingBaseline(held, 0, sent + 10));
      before.restingSince(held, sent + 20);
      readOn(before, held, heldTurns, sent + WAITING_SEND_MS + 100);
      before.markUnanswered(held, sent + WAITING_SEND_MS + 101);
      const after = await load("kept-turns-after");
      after.currentWaitingSends(taken); after.currentWaitingSends(held);
      readOn(after, taken, takenTurns, sent + WAITING_SEND_MS + 500);
      readOn(after, held, heldTurns, sent + WAITING_SEND_MS + 500);
      expect(after.currentWaitingSends(taken).map((s) => [s.text, s.unanswered])).toEqual([["yes", true]]);
      expect(after.currentWaitingSends(held).map((s) => [s.text, s.unanswered])).toEqual([["go", true]]);
    });
  });

  it("keeps the sends read back after a reload through a lost connection, before the page knows the PC's herdr", async () => {
    await withTab(async ({ storage, load }) => {
      const machine = "kept-offline", before = await load("kept-offline-before"), key = before.waitingKey(machine, "w1:p1");
      unanswered(before, machine, key, "said before the reload", Date.now() - WAITING_SEND_MS);
      const kept = Array.from({ length: storage.length }, (_, i) => { const k = storage.key(i)!; return [k, storage.getItem(k)!] as const; });
      paneLifetimes.observe([{ id: machine, snapshot: { panes: [] } } as unknown as Machine], (item) => item.pane_id);
      for (const [k, v] of kept) storage.setItem(k, v);
      const after = await load("kept-offline-after");
      expect(after.currentWaitingSends(key)).toEqual([]);
      after.settleWaitingSends(key, [], Date.now(), true);
      after.clearMachineWaitingSends(machine);
      paneLifetimes.observe([{ id: machine, snapshot: { panes: [], herdr_lifetime: `${machine}-herdr` } } as unknown as Machine], (item) => item.pane_id);
      expect(after.currentWaitingSends(key).map((s) => [s.text, s.unanswered])).toEqual([["said before the reload", true]]);
    });
  });

  it("lets a replaced herdr's waiting sends go: the new herdr gives the same pane ids to other panes", () => {
    const roster = (lifetime: string) => [{ id: "local", snapshot: { panes: [], herdr_lifetime: lifetime } } as unknown as Machine];
    withKey("w1:p1", (key) => {
      paneLifetimes.observe(roster("waiting-herdr-a"), (item) => item.pane_id);
      rememberWaitingSend(key, "deploy it", Date.now());
      paneLifetimes.observe(roster("waiting-herdr-b"), (item) => item.pane_id);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("bounds an unshown earlier turn by the newest turn the chat showed, the agent's included", () => {
    withKey("assistant-latest", (key) => {
      const shownTurns = [user("earlier", 1_000), assistant("answer", 100_000)];
      settleWaitingSends(key, shownTurns, 101_000, true);
      rememberWaitingSend(key, "yes", 151_123, waitingBaseline(key));
      settleWaitingSends(key, [...shownTurns, user("yes", 150_123)], 152_000, true);
      expect(texts(key)).toEqual(["yes"]);
      settleWaitingSends(key, [...shownTurns, user("yes", 150_123), user("yes", 151_500)], 153_000, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles the first message of an empty chat whatever the browser's clock says", () => {
    withKey("empty-chat", (key) => {
      settleWaitingSends(key, [], OCT29 + 60_000, true);
      rememberWaitingSend(key, "first", OCT29 + 60_500, waitingBaseline(key));
      settleWaitingSends(key, [user("first", OCT29 + 900)], OCT29 + 61_000, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps the time the chat first showed its turns: settling again for the waiting list is no new read", () => {
    withKey("unchanged-read", (key) => {
      settleWaitingSends(key, [user("earlier", 1_000)], 1_500, true);
      rememberWaitingSend(key, "first follow-up", 3_000, waitingBaseline(key));
      settleWaitingSends(key, [user("earlier", 1_000)], 3_200, true);
      rememberWaitingSend(key, "repeat", 3_300, waitingBaseline(key));
      settleWaitingSends(key, [user("earlier", 1_000), user("repeat", 2_037)], 3_400, true);
      expect(texts(key)).toEqual(["first follow-up", "repeat"]);
    });
  });

  it("settles a send by its own turn when the transcript keeps whole seconds", () => {
    withKey("whole-seconds", (key) => {
      settleWaitingSends(key, [user("earlier", 1_000)], 1_500, true);
      rememberWaitingSend(key, "next", 2_500, waitingBaseline(key));
      settleWaitingSends(key, [user("earlier", 1_000), user("next", 2_000)], 2_700, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles a whole-second turn for a send made before the chat's first read on the turn itself when nothing was written after it", () => {
    withKey("whole-seconds-first-read", (key) => {
      rememberWaitingSend(key, "next", OCT29_S2 + 500, waitingBaseline(key));
      settleWaitingSends(key, [user("earlier", OCT29_S2 - 60_000), user("next", OCT29_S2)], OCT29_S2 + 800, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("keeps a send made before the chat's first read waiting past a same-second turn with an undated turn after it", () => {
    withKey("whole-seconds-first-read-undated", (key) => {
      rememberWaitingSend(key, "next", OCT29_S2 + 500, waitingBaseline(key));
      settleWaitingSends(key, [user("next", OCT29_S2), { ...assistant("ok"), ts: null }], OCT29_S2 + 800, true);
      expect(texts(key)).toEqual(["next"]);
    });
  });

  it("settles a whole-second turn for a send made before the chat's first read once a turn after it is in a later second", () => {
    withKey("whole-seconds-first-read-answered", (key) => {
      const sameSecond = assistant("done", OCT29_S2), later = assistant("more", OCT29_S2 + 1_000);
      rememberWaitingSend(key, "next", OCT29_S2 + 500, waitingBaseline(key));
      settleWaitingSends(key, [user("next", OCT29_S2), sameSecond], OCT29_S2 + 800, true);
      expect(texts(key)).toEqual(["next"]);
      settleWaitingSends(key, [user("next", OCT29_S2), sameSecond, later], OCT29_S2 + 1_400, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it.each<[string, string, boolean]>([
    ["keeps a new send waiting before the first read when only an older identical turn of the same second is there", "unread-second-send", false],
    ["keeps a send the PC stamped before the chat's first read waiting past an older identical turn of the stamp's second", "unread-second-stamped", true],
  ])("%s", (_name, id, stamped) => {
    withKey(id, (key) => {
      const older = [user("repeat", OCT29_S2), assistant("ok", OCT29_S2)];
      const base = waitingBaseline(key);
      rememberWaitingSend(key, "repeat", OCT29_S2 + 700, stamped ? stampedBaseline(base, new Date(OCT29_S2 + 700).toISOString(), OCT29_S2 + 700) : base);
      settleWaitingSends(key, older, OCT29_S2 + 800, true);
      expect(texts(key)).toEqual(["repeat"]);
      settleWaitingSends(key, [...older, user("repeat", OCT29_S2), assistant("ok", OCT29_S2 + 1_000)], OCT29_S2 + 1_400, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("settles a stamped send after the chat's read by its own whole-second turn though the answer began in that second", () => {
    withKey("read-second-stamped", (key) => {
      const earlier = user("earlier", OCT29_S2 - 60_000);
      settleWaitingSends(key, [earlier], OCT29_S2, true);
      rememberWaitingSend(key, "next", OCT29_S2 + 400, stampedBaseline(waitingBaseline(key), new Date(OCT29_S2 + 400).toISOString(), OCT29_S2 + 400));
      settleWaitingSends(key, [earlier, user("next", OCT29_S2), assistant("ok", OCT29_S2)], OCT29_S2 + 900, true);
      expect(currentWaitingSends(key)).toEqual([]);
    });
  });

  it("drops every waiting send of a PC whose connection went, and only that PC's", () => {
    const keys = [waitingKey("local", "w1:p1"), waitingKey("local", "w2:p1"), waitingKey("remote", "w1:p1")];
    try {
      for (const key of keys) rememberWaitingSend(key, "deploy it", Date.now());
      forgetMachineWaitingSends("local");
      expect([currentWaitingSends(keys[0]!), currentWaitingSends(keys[1]!), currentWaitingSends(keys[2]!).length]).toEqual([[], [], 1]);
    } finally { for (const key of keys) forgetWaitingSends(key); }
  });

  it("connection cleanup clears that PC's waiting copies while retaining loaded transcript baselines", () => {
    const keys = [waitingKey("cleanup-PC", "cleanup-owner"), waitingKey("cleanup-PC", "cleanup-sibling"), waitingKey("cleanup-away", "cleanup-owner")];
    paneLifetimes.observe(["cleanup-PC", "cleanup-away"].map((id) => ({ id, snapshot: { panes: [], herdr_lifetime: `${id}-herdr` } } as unknown as Machine)));
    try {
      for (const key of keys) { settleWaitingSends(key, [user("earlier", 1)], 10, true); rememberWaitingSend(key, "next", 20, waitingBaseline(key)); }
      const baselines = keys.map((k) => waitingBaseline(k));
      clearMachineWaitingSends("cleanup-PC");
      expect(keys.map((k) => currentWaitingSends(k).length)).toEqual([0, 0, 1]);
      for (const [i, k] of keys.entries()) expect(waitingBaseline(k)).toEqual(baselines[i]!);
      forgetMachineWaitingSends("cleanup-PC");
      expect(keys.map((k) => waitingBaseline(k) === null)).toEqual([true, true, false]);
    } finally { for (const key of keys) forgetWaitingSends(key); }
  });

  it("prunes only panes proved closed by a connected PC's fresh snapshot", () => {
    const keys = [waitingKey("local", "closed"), waitingKey("local", "active"), waitingKey("local", "sibling"), waitingKey("remote", "closed"), waitingKey("local", "not-listed-yet")];
    const roster = (state: Machine["state"], snapshot: Machine["snapshot"]) => [{ id: "local", state, snapshot } as Machine];
    const snapshot = { panes: [{ pane_id: "active" }, { pane_id: "sibling" }] } as Machine["snapshot"];
    try {
      for (const key of keys) { settleWaitingSends(key, [user("earlier", 1)], 10, true); rememberWaitingSend(key, "next", 20, waitingBaseline(key)); }
      const baselines = keys.map((k) => waitingBaseline(k));
      pruneWaitingSends(roster("connected", { panes: [{ pane_id: "closed" }, { pane_id: "active" }, { pane_id: "sibling" }] } as Machine["snapshot"]));
      expect(waitingBaseline(keys[4]!)).toEqual(baselines[4]!);
      for (const machines of [[], roster("disconnected", snapshot), roster("connecting", snapshot), roster("reconnecting", snapshot), roster("error", snapshot), roster("connected", null)]) {
        pruneWaitingSends(machines);
        expect(keys.map((k) => waitingBaseline(k))).toEqual(baselines);
        expect(keys.map((k) => currentWaitingSends(k).length)).toEqual([1, 1, 1, 1, 1]);
      }
      pruneWaitingSends(roster("connected", snapshot));
      expect(keys.map((k) => currentWaitingSends(k).length)).toEqual([0, 1, 1, 1, 1]);
      expect(waitingBaseline(keys[0]!)).toBeNull();
      for (const i of [1, 2, 3, 4]) expect(waitingBaseline(keys[i]!)).toEqual(baselines[i]!);
      pruneWaitingSends(roster("connected", { panes: [...snapshot!.panes, { pane_id: "not-listed-yet" }] } as Machine["snapshot"]));
      pruneWaitingSends(roster("connected", snapshot));
      expect([waitingBaseline(keys[4]!), currentWaitingSends(keys[4]!)]).toEqual([null, []]);
    } finally { for (const key of keys) forgetWaitingSends(key); }
  });

  it("forgets roster closure evidence when a PC's Herdr is retired", () => {
    const key = waitingKey("retired-PC", "reused");
    const roster = (panes: { pane_id: string }[]) => [{ id: "retired-PC", state: "connected", snapshot: { panes } } as Machine];
    try {
      pruneWaitingSends(roster([{ pane_id: "reused" }]));
      forgetMachineWaitingSends("retired-PC");
      settleWaitingSends(key, [user("new lifetime", 1)], 10, true);
      const baseline = waitingBaseline(key);
      pruneWaitingSends(roster([]));
      expect(waitingBaseline(key)).toEqual(baseline);
    } finally { forgetMachineWaitingSends("retired-PC"); }
  });

  it("a bridge that names no herdr loses its baselines with the connection: a replacement could reuse its pane ids", () => {
    const key = waitingKey("unnamed-PC", "reused");
    paneLifetimes.observe([{ id: "unnamed-PC", snapshot: { panes: [] } } as unknown as Machine]);
    try {
      settleWaitingSends(key, [], 10, true);
      clearMachineWaitingSends("unnamed-PC");
      expect(waitingBaseline(key)).toBeNull();
    } finally { forgetMachineWaitingSends("unnamed-PC"); }
  });

  it("does not prune by a roster read from a herdr the page already left", () => {
    const key = waitingKey("moved-PC", "new-pane");
    const roster = (lifetime: string, panes: { pane_id: string }[]) => [{ id: "moved-PC", state: "connected", snapshot: { panes, herdr_lifetime: lifetime } } as unknown as Machine];
    try {
      paneLifetimes.observe(roster("moved-a", []));
      paneLifetimes.observe(roster("moved-b", [{ pane_id: "new-pane" }]));
      pruneWaitingSends(roster("moved-b", [{ pane_id: "new-pane" }]));
      rememberWaitingSend(key, "still mine", Date.now());
      const stale = roster("moved-a", []);
      paneLifetimes.observe(stale); pruneWaitingSends(stale);
      expect(texts(key)).toEqual(["still mine"]);
    } finally { forgetMachineWaitingSends("moved-PC"); }
  });

  it("keeps a chat's baseline while it remounts empty before its read", () => {
    withKey("remounted", (key) => {
      settleWaitingSends(key, [user("earlier", 1_000)], 3_000, true);
      const baseline = waitingBaseline(key);
      settleWaitingSends(key, [], 9_000, false);
      settleWaitingSends(key, [user("earlier", 1_000)], 9_100, true);
      expect(waitingBaseline(key)).toEqual(baseline);
    });
  });

  it("forgets a replaced transcript's baseline before the next send", () => {
    const key = waitingKey("local", "replaced"), sibling = waitingKey("local", "retained-sibling"), turn = user("repeat", 10_000);
    try {
      for (const pane of [key, sibling]) settleWaitingSends(pane, [turn], 3_000, true);
      const retained = waitingBaseline(sibling);
      forgetWaitingBaseline(key);
      expect([waitingBaseline(key), waitingBaseline(sibling)]).toEqual([null, retained]);
      rememberWaitingSend(key, "repeat", 3_100, waitingBaseline(key));
      settleWaitingSends(key, [turn], 3_200, true);
      expect(currentWaitingSends(key)).toEqual([]);
    } finally { for (const pane of [key, sibling]) forgetWaitingSends(pane); }
  });

  it("records no baseline for a chat that has not read its transcript", () => {
    withKey("unread", (key) => { settleWaitingSends(key, [], 1_000, false); expect(waitingBaseline(key)).toBeNull(); });
  });
});
