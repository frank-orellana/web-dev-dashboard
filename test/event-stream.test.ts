import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DeviceStore } from '../server/devices.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setUp() {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-events-'));
  const manager = new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), {
    startHealthPolling: false,
  });
  const devices = new DeviceStore(join(root, 'devices.json'));
  const handler = createDashboardApiHandler(manager, {
    devices,
    // A request marked as from the host is local; any other is a device on the network.
    getRemoteAddress: (req) => (req.headers['x-test-host'] ? '127.0.0.1' : '192.168.1.60'),
  });
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dashboard-api`;

  const { device, rawToken } = devices.redeemPairing({ code: devices.createPairingChallenge().code });
  const res = await fetch(`${base}/events`, { headers: { Authorization: `Bearer ${rawToken}` } });
  const seen = { text: '', ended: false };
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) seen.text += decoder.decode(chunk);
    seen.ended = true;
  })();
  const log = (line: string) => manager['appendLog']('svc:primary:dev', 'stdout', line);
  const done = async () => {
    server.closeAllConnections();
    await reading.catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await manager.dispose();
    rmSync(root, { recursive: true, force: true });
  };
  return { base, devices, device, seen, log, done };
}

test('revoking a device ends its event stream at once', async () => {
  const { base, device, seen, log, done } = await setUp();
  try {
    log('before-revoke');
    await sleep(100);
    const res = await fetch(`${base}/devices/${device.id}`, { method: 'DELETE', headers: { 'x-test-host': '1' } });
    assert.equal(res.status, 200);
    log('after-revoke');
    await sleep(100);
    assert.equal(seen.ended, true);
    assert.match(seen.text, /before-revoke/);
    assert.doesNotMatch(seen.text, /after-revoke/);
  } finally {
    await done();
  }
});

test('a device removed by another process gets nothing more once it is checked again', async () => {
  const { devices, device, seen, log, done } = await setUp();
  try {
    devices.revoke(device.id); // as another dashboard sharing the device file would
    await sleep(1100);
    log('after-revoke');
    await sleep(100);
    assert.equal(seen.ended, true);
    assert.doesNotMatch(seen.text, /after-revoke/);
  } finally {
    await done();
  }
});
