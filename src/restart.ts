import type { AccessView } from '../server/types.ts';

/** How a restart ended, as far as this page can tell. */
export type RestartOutcome =
  /** A new process answers at this address. */
  | { kind: 'up' }
  /** The new process did not start, and the old one still serves. */
  | { kind: 'failed'; reason: string }
  /** Nothing answers here any more: the dashboard now serves the other of HTTP and HTTPS. */
  | { kind: 'moved' }
  | { kind: 'timeout' };

const TIMEOUT_MS = 40_000;
const POLL_MS = 600;
/** An address that stays silent this long, when the protocol changes, is taken to have moved. */
const MOVED_AFTER_MS = 10_000;

/**
 * Waits for a restart that was just requested. `before` is what GET /access answered before it. A page cannot
 * ask the new address when the protocol changes (another origin, maybe an untrusted certificate), so there it
 * relies on the old server answering again with an error when the new one fails.
 */
export async function waitForRestart(options: {
  before: number | undefined;
  changesAddress: boolean;
  getAccess: () => Promise<AccessView>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<RestartOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const deadline = now() + TIMEOUT_MS;
  let silentSince: number | undefined;
  while (now() < deadline) {
    await sleep(POLL_MS);
    try {
      const view = await options.getAccess();
      silentSince = undefined;
      if (view.restartError) return { kind: 'failed', reason: view.restartError };
      if (view.instance !== options.before) return { kind: 'up' };
    } catch {
      silentSince ??= now();
      if (options.changesAddress && now() - silentSince >= MOVED_AFTER_MS) return { kind: 'moved' };
    }
  }
  return { kind: 'timeout' };
}
