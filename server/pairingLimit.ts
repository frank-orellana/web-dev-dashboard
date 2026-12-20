/**
 * Limits guesses at pairing codes. A code is six digits, so an unlimited number of guesses would
 * find one within its five-minute life. A source that fails too often is refused for a while, and
 * all sources are refused for a while if failures add up across the network.
 */
const WINDOW_MS = 10 * 60_000;
const BLOCK_MS = 10 * 60_000;
export const MAX_FAILURES_PER_SOURCE = 5;
export const MAX_FAILURES_TOTAL = 30;

export class PairingLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();
  private totalFailures: number[] = [];
  private totalBlockedUntil = 0;

  /** Seconds until this source may try again; 0 when it may try now. */
  retryAfterSeconds(source: string, now = Date.now()): number {
    const until = Math.max(this.blockedUntil.get(source) ?? 0, this.totalBlockedUntil);
    return until > now ? Math.ceil((until - now) / 1000) : 0;
  }

  recordFailure(source: string, now = Date.now()): void {
    const recent = (this.failures.get(source) ?? []).filter((t) => now - t < WINDOW_MS);
    recent.push(now);
    this.failures.set(source, recent);
    if (recent.length >= MAX_FAILURES_PER_SOURCE) this.blockedUntil.set(source, now + BLOCK_MS);

    this.totalFailures = this.totalFailures.filter((t) => now - t < WINDOW_MS);
    this.totalFailures.push(now);
    if (this.totalFailures.length >= MAX_FAILURES_TOTAL) this.totalBlockedUntil = now + BLOCK_MS;
  }

  /** A correct code clears this source's failures. */
  recordSuccess(source: string): void {
    this.failures.delete(source);
    this.blockedUntil.delete(source);
  }
}
