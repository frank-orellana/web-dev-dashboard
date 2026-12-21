import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccessView } from '../server/types.ts';
import { waitForRestart } from '../src/restart.ts';

/** Runs the wait on a fake clock, with one answer per poll: a view, or null for no answer. The last repeats. */
function run(answers: (Partial<AccessView> | null)[], changesAddress = false) {
  let time = 0;
  let poll = 0;
  return waitForRestart({
    before: 1,
    changesAddress,
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    getAccess: async () => {
      const answer = answers[Math.min(poll++, answers.length - 1)];
      if (!answer) throw new Error('no answer');
      return answer as AccessView;
    },
  });
}

test('a restart is done when a new instance answers, not while the old one still does', async () => {
  assert.deepEqual(await run([{ instance: 1 }, null, null, { instance: 2 }]), { kind: 'up' });
});

test('a failed restart is reported with its reason, also when the address was to change', async () => {
  const failed = { instance: 1, restartError: 'bad certificate' };
  assert.deepEqual(await run([null, failed], true), { kind: 'failed', reason: 'bad certificate' });
});

test('when the protocol changes, a lasting silence means the dashboard moved; otherwise it is a timeout', async () => {
  assert.deepEqual(await run([{ instance: 1 }, null], true), { kind: 'moved' });
  assert.deepEqual(await run([null], false), { kind: 'timeout' });
  assert.deepEqual(await run([{ instance: 1 }], true), { kind: 'timeout' });
});
