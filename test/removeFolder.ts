import { rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Removes a test's temp folder. Windows refuses while a process that just finished still has it as its working
 * folder, and `rmSync`'s own `maxRetries` does not wait for that on every Node version.
 */
export async function removeFolder(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 50) throw err;
      await sleep(200);
    }
  }
}
