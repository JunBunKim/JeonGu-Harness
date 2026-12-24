/** A live update should reach the screen this soon after the client receives it. */
export const REFLECT_WITHIN_MS = 2_000;
export const RESPONSIVENESS_WINDOW = 100;
const TARGET_ON_TIME = 99;

export interface WorkResponsiveness {
  /** Outcomes held, at most the last 100. */
  readonly measured: number;
  readonly onTime: number;
  /** Null until a full window has been measured. */
  readonly meetsTarget: boolean | null;
  /** An update is past its deadline and still not on screen. */
  readonly delayed: boolean;
  /** Updates whose stream or view went away first; neither on time nor late. */
  readonly interrupted: number;
}

interface Pending {
  readonly sequence: number;
  readonly receivedAtMs: number;
  /** Its miss is already counted; it stays so the delay clears only once it is shown. */
  missed: boolean;
}

/**
 * Measures how soon received updates are reflected on screen, by one monotonic clock. It holds only
 * the open view's sequences, and only the caller's timer: `nextDeadlineMs` says when to look again.
 */
export function createWorkResponsiveness() {
  const outcomes: boolean[] = [];
  const pendingByStream = new Map<string, Pending[]>();
  const lastReceived = new Map<string, number>();
  let interrupted = 0;

  const settle = (onTime: boolean) => {
    outcomes.push(onTime);
    if (outcomes.length > RESPONSIVENESS_WINDOW) outcomes.shift();
  };

  const expire = (nowMs: number) => {
    for (const pending of pendingByStream.values()) {
      for (const update of pending) {
        if (update.missed || nowMs - update.receivedAtMs <= REFLECT_WITHIN_MS) continue;
        update.missed = true;
        settle(false);
      }
    }
  };

  return {
    /** A live change that affects what Work shows. A sequence already received is a duplicate. */
    received(stream: string, sequence: number, nowMs: number) {
      expire(nowMs);
      if (sequence <= (lastReceived.get(stream) ?? -1)) return;
      lastReceived.set(stream, sequence);
      const pending = pendingByStream.get(stream) ?? [];
      pending.push({ sequence, receivedAtMs: nowMs, missed: false });
      // The oldest drives the deadline. The next has a full window after it, so no score holds it.
      if (pending.length > RESPONSIVENESS_WINDOW + 1) pending.splice(1, 1);
      pendingByStream.set(stream, pending);
    },
    /** Where a stream starts or resumes: what it holds by then is history, not an update. */
    baseline(stream: string, sequence: number) {
      lastReceived.set(stream, Math.max(sequence, lastReceived.get(stream) ?? -1));
    },
    /** The committed view reflects `stream` up to `sequence`. */
    reflected(stream: string, sequence: number, nowMs: number) {
      expire(nowMs);
      const pending = pendingByStream.get(stream);
      if (pending === undefined) return;
      const waiting: Pending[] = [];
      for (const update of pending) {
        if (update.sequence > sequence) waiting.push(update);
        else if (!update.missed) settle(true);
      }
      if (waiting.length === 0) pendingByStream.delete(stream);
      else pendingByStream.set(stream, waiting);
    },
    interrupt(stream: string) {
      for (const update of pendingByStream.get(stream) ?? []) if (!update.missed) interrupted += 1;
      pendingByStream.delete(stream);
    },
    expire,
    nextDeadlineMs(): number | null {
      let next: number | null = null;
      for (const pending of pendingByStream.values()) {
        for (const update of pending) {
          if (update.missed) continue;
          const deadline = update.receivedAtMs + REFLECT_WITHIN_MS;
          if (next === null || deadline < next) next = deadline;
        }
      }
      return next;
    },
    read(): WorkResponsiveness {
      const onTime = outcomes.filter(Boolean).length;
      return {
        measured: outcomes.length,
        onTime,
        meetsTarget: outcomes.length < RESPONSIVENESS_WINDOW ? null : onTime >= TARGET_ON_TIME,
        delayed: [...pendingByStream.values()].some((pending) =>
          pending.some((update) => update.missed),
        ),
        interrupted,
      };
    },
  };
}

export type WorkResponsivenessTracker = ReturnType<typeof createWorkResponsiveness>;
