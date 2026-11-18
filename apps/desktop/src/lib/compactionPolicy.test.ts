import { describe, expect, it } from "vitest";
import {
  COMPACT_AT_TOKENS,
  CompactionPolicy,
  IDLE_COMPACT_MS,
  RETRY_AFTER_FAILURE_MS,
  type CompactionClock,
} from "../../../../runtime/osd-plugin/compaction";

function fakeClock() {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const clock: CompactionClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      (t as { live: boolean }).live = false;
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) {
      if (!t.live || t.at > now) continue;
      t.live = false;
      t.fn();
    }
  };
  return { clock, advance };
}

const step = (sid: string, input: number, read = 0) => ({
  type: "session.step.ended",
  data: { sessionID: sid, tokens: { input, output: 10, reasoning: 0, cache: { read, write: 0 } } },
});
const ev = (type: string, sid: string) => ({ type, data: { sessionID: sid } });

function setup(fail = false) {
  const asked: string[] = [];
  const { clock, advance } = fakeClock();
  const policy = new CompactionPolicy(async (sid) => {
    asked.push(sid);
    if (fail) throw new Error("busy");
  }, clock);
  return { policy, asked, advance };
}

describe("compaction policy", () => {
  it("compacts once a step's context, cached part included, reaches 600k", () => {
    const { policy, asked } = setup();
    policy.on(step("a", 50_000, 500_000));
    expect(asked).toEqual([]);
    policy.on(step("a", 10_000, COMPACT_AT_TOKENS - 10_000));
    policy.on(step("a", 20_000, COMPACT_AT_TOKENS)); // still running: not asked twice
    expect(asked).toEqual(["a"]);
    policy.on(ev("session.compaction.ended", "a"));
    policy.on(step("a", 40_000));
    expect(asked).toEqual(["a"]);
  });

  it("compacts a session idle 30 minutes with over 300k", () => {
    const { policy, asked, advance } = setup();
    policy.on(step("a", 1_000, 320_000));
    policy.on(ev("session.execution.succeeded", "a"));
    advance(IDLE_COMPACT_MS - 1);
    expect(asked).toEqual([]);
    advance(1);
    expect(asked).toEqual(["a"]);
  });

  it("a new turn within the 30 minutes starts the wait over", () => {
    const { policy, asked, advance } = setup();
    policy.on(step("a", 1_000, 320_000));
    policy.on(ev("session.execution.succeeded", "a"));
    advance(IDLE_COMPACT_MS / 2);
    policy.on(ev("session.execution.started", "a"));
    advance(IDLE_COMPACT_MS);
    expect(asked).toEqual([]);
  });

  it("leaves a smaller idle session alone", () => {
    const { policy, asked, advance } = setup();
    policy.on(step("a", 1_000, 290_000));
    policy.on(ev("session.execution.succeeded", "a"));
    advance(IDLE_COMPACT_MS * 2);
    expect(asked).toEqual([]);
  });

  it("asks nothing while the user's own compaction runs", () => {
    const { policy, asked } = setup();
    policy.on(ev("session.compaction.started", "a"));
    policy.on(step("a", 1_000, COMPACT_AT_TOKENS));
    expect(asked).toEqual([]);
  });

  it("does not ask again right after a refusal", async () => {
    const { policy, asked, advance } = setup(true);
    policy.on(step("a", 1_000, COMPACT_AT_TOKENS));
    await Promise.resolve();
    await Promise.resolve();
    policy.on(step("a", 2_000, COMPACT_AT_TOKENS));
    expect(asked).toEqual(["a"]);
    advance(RETRY_AFTER_FAILURE_MS);
    policy.on(step("a", 3_000, COMPACT_AT_TOKENS));
    expect(asked).toEqual(["a", "a"]);
  });
});
