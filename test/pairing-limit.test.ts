import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DeviceStore } from '../server/devices.ts';
import { MAX_FAILURES_PER_SOURCE, MAX_FAILURES_TOTAL, PairingLimiter } from '../server/pairingLimit.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

const MINUTE = 60_000;

test('a source is blocked after repeated failures and freed by a correct code', () => {
  const limiter = new PairingLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < MAX_FAILURES_PER_SOURCE - 1; i++) limiter.recordFailure('192.168.1.9', t0);
  assert.equal(limiter.retryAfterSeconds('192.168.1.9', t0), 0);
  limiter.recordFailure('192.168.1.9', t0);
  assert.equal(limiter.retryAfterSeconds('192.168.1.9', t0), 600);
  assert.equal(limiter.retryAfterSeconds('192.168.1.9', t0 + 10 * MINUTE), 0);
  // Other sources are not affected.
  assert.equal(limiter.retryAfterSeconds('192.168.1.10', t0), 0);
  limiter.recordSuccess('192.168.1.9');
  assert.equal(limiter.retryAfterSeconds('192.168.1.9', t0), 0);
});

test('failures older than the window do not count', () => {
  const limiter = new PairingLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < MAX_FAILURES_PER_SOURCE - 1; i++) limiter.recordFailure('a', t0);
  limiter.recordFailure('a', t0 + 11 * MINUTE);
  assert.equal(limiter.retryAfterSeconds('a', t0 + 11 * MINUTE), 0);
});

test('failures added up across all sources block everyone for a while', () => {
  const limiter = new PairingLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < MAX_FAILURES_TOTAL; i++) limiter.recordFailure(`source-${i}`, t0);
  assert.ok(limiter.retryAfterSeconds('a-new-source', t0) > 0);
});

test('the pairing route refuses guesses after five failures and reports the wait', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-pair-limit-'));
  const manager = new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), {
    startHealthPolling: false,
  });
  const handler = createDashboardApiHandler(manager, {
    devices: new DeviceStore(join(root, 'devices.json')),
    getRemoteAddress: (req) => (req.headers['x-test-remote'] as string | undefined) ?? '192.168.1.60',
  });
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const pair = (code: string, remote = '192.168.1.60') =>
    fetch(`http://127.0.0.1:${port}/dashboard-api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-remote': remote },
      body: JSON.stringify({ code }),
    });

  try {
    for (let i = 0; i < MAX_FAILURES_PER_SOURCE; i++) {
      const res = await pair('000000');
      assert.equal(res.status, 400);
    }
    const blocked = await pair('000000');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);

    // A correct code from the blocked source is refused too until the wait ends.
    const store = new DeviceStore(join(root, 'devices.json'));
    const { code } = store.createPairingChallenge();
    assert.equal((await pair(code)).status, 429);

    // Another source can still try.
    assert.equal((await pair('000000', '192.168.1.61')).status, 400);
  } finally {
    await manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
