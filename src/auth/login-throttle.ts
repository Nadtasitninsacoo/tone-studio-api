/**
 * How many times a password may be guessed, and how fast. Pure arithmetic plus an
 * in-memory store.
 *
 * Stated limit, not hidden: per process and in memory, so it resets on restart and does not
 * span instances. A cluster needs the same counters in the database or Redis.
 */

export const FREE_ATTEMPTS = 3;
export const BASE_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 5 * 60 * 1000;
export const RESET_AFTER_MS = 15 * 60 * 1000;

export interface AttemptRecord {
  failures: number;
  lastFailureAt: number;
}

/** Milliseconds this key must wait; `0` means now. Total: non-finite records count as none. */
export function retryDelayMs(
  record: AttemptRecord | undefined,
  now: number,
): number {
  if (record === undefined) return 0;
  if (
    !Number.isFinite(record.failures) ||
    !Number.isFinite(record.lastFailureAt)
  )
    return 0;
  if (now - record.lastFailureAt >= RESET_AFTER_MS) return 0;

  const charged = record.failures - FREE_ATTEMPTS;
  if (charged <= 0) return 0;

  const wait = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (charged - 1));
  return Math.max(0, wait - (now - record.lastFailureAt));
}

export function afterFailure(
  record: AttemptRecord | undefined,
  now: number,
): AttemptRecord {
  const stale =
    record === undefined ||
    !Number.isFinite(record.failures) ||
    now - record.lastFailureAt >= RESET_AFTER_MS;
  return { failures: stale ? 1 : record.failures + 1, lastFailureAt: now };
}

export class LoginThrottle {
  private readonly attempts = new Map<string, AttemptRecord>();

  /** `0` when an attempt may proceed, otherwise how long to wait. */
  check(key: string, now: number = Date.now()): number {
    return retryDelayMs(this.attempts.get(key), now);
  }

  fail(key: string, now: number = Date.now()): void {
    if (this.attempts.size >= 512) {
      for (const [k, v] of this.attempts) {
        if (now - v.lastFailureAt >= RESET_AFTER_MS) this.attempts.delete(k);
      }
    }
    this.attempts.set(key, afterFailure(this.attempts.get(key), now));
  }

  succeed(key: string): void {
    this.attempts.delete(key);
  }
}
