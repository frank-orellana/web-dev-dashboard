import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DeviceStore } from '../server/devices.ts';
import { MAX_FAILURES_PER_SOURCE } from '../server/pairingLimit.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

test('guesses whose bodies are held back still count against the limit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-pair-held-'));
  const manager = new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), {
    startHealthPolling: false,
  });
  const devices = new DeviceStore(join(root, 'devices.json'));
  const handler = createDashboardApiHandler(manager, { devices, getRemoteAddress: () => '192.168.1.60' });
  let arrived = 0;
  const server = http.createServer((req, res) => {
    arrived++;
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const { code } = devices.createPairingChallenge();
    const wrong = code === '111111' ? '222222' : '111111';
    // Every request sends its headers first, so all of them pass the check made before the body is read.
    const held = Array.from({ length: 20 }, (_, i) => {
      const body = JSON.stringify({ code: i === 19 ? code : wrong });
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/dashboard-api/devices/pair',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      });
      const status = new Promise<number>((resolve, reject) => {
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
      });
      req.flushHeaders();
      return { req, body, status };
    });
    while (arrived < held.length) await new Promise((r) => setTimeout(r, 10));

    const statuses: number[] = [];
    for (const h of held) {
      h.req.end(h.body);
      statuses.push(await h.status);
    }
    assert.equal(statuses.filter((s) => s === 400).length, MAX_FAILURES_PER_SOURCE);
    assert.equal(statuses.at(-1), 429, 'the right code, sent after the limit, is not accepted');
    assert.equal(devices.list().length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
