// When the app compacts a conversation on its own, on top of OpenCode's rule.
//
// OpenCode compacts when the context nears the model's window (85% of it), so a
// 1M-token model carried ~890k tokens before its first summary: every turn
// slow, and one summary of 520k took two minutes. Two rules here instead:
//
// - At 600k tokens, compact (mid-turn it runs at the next step boundary).
// - After 30 minutes idle with over 300k, compact, so the next turn starts
//   small rather than waiting on the summary.
//
// OpenCode's own rule stays as the floor for models with smaller windows.

export const COMPACT_AT_TOKENS = 600_000;
export const IDLE_COMPACT_TOKENS = 300_000;
export const IDLE_COMPACT_MS = 30 * 60_000;
/** A compaction that failed is not asked for again this soon. */
export const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

/** Whatever the clock's setTimeout returns; Node's can be unref'd. */
type Timer = unknown;

export interface CompactionClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
}

const realClock: CompactionClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** The event types the policy reads. */
export const COMPACTION_EVENTS = [
  "session.step.started",
  "session.step.ended",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
] as const;

/** The context a step sent: its prompt, cached or not. */
function promptTokens(tokens: unknown): number | undefined {
  const t = tokens as { input?: number; cache?: { read?: number; write?: number } } | undefined;
  if (!t || typeof t.input !== "number") return undefined;
  return t.input + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
}

export class CompactionPolicy {
  /** The last context each session sent, in tokens. */
  private readonly context = new Map<string, number>();
  /** Sessions with a compaction asked for or running. */
  private readonly pending = new Set<string>();
  private readonly failedAt = new Map<string, number>();
  private readonly idle = new Map<string, Timer>();

  constructor(
    private readonly compact: (sessionID: string) => Promise<unknown>,
    private readonly clock: CompactionClock = realClock,
  ) {}

  on(event: { type?: string; data?: { sessionID?: string; tokens?: unknown } }): void {
    const sid = event.data?.sessionID;
    if (typeof sid !== "string" || !sid) return;
    switch (event.type) {
      case "session.step.started":
      case "session.execution.started":
        this.cancelIdle(sid);
        break;
      case "session.step.ended": {
        this.cancelIdle(sid);
        const used = promptTokens(event.data?.tokens);
        if (used === undefined) break;
        this.context.set(sid, used);
        if (used >= COMPACT_AT_TOKENS) this.request(sid);
        break;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        this.armIdle(sid);
        break;
      case "session.compaction.started":
        // The user's or OpenCode's own: none of ours is needed on top.
        this.pending.add(sid);
        break;
      case "session.compaction.ended":
        this.pending.delete(sid);
        this.failedAt.delete(sid);
        // Unknown until the next step reports it; small either way.
        this.context.set(sid, 0);
        break;
      case "session.compaction.failed":
        this.pending.delete(sid);
        this.failedAt.set(sid, this.clock.now());
        break;
    }
  }

  private request(sid: string): void {
    if (this.pending.has(sid)) return;
    const failed = this.failedAt.get(sid);
    if (failed !== undefined && this.clock.now() - failed < RETRY_AFTER_FAILURE_MS) return;
    this.pending.add(sid);
    this.compact(sid).catch(() => {
      this.pending.delete(sid);
      this.failedAt.set(sid, this.clock.now());
    });
  }

  private armIdle(sid: string): void {
    this.cancelIdle(sid);
    const timer = this.clock.setTimeout(() => {
      this.idle.delete(sid);
      if ((this.context.get(sid) ?? 0) > IDLE_COMPACT_TOKENS) this.request(sid);
    }, IDLE_COMPACT_MS);
    (timer as { unref?: () => void }).unref?.();
    this.idle.set(sid, timer);
  }

  private cancelIdle(sid: string): void {
    const timer = this.idle.get(sid);
    if (timer === undefined) return;
    this.clock.clearTimeout(timer);
    this.idle.delete(sid);
  }
}
