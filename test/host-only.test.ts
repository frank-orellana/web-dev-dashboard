import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DEVICE_COOKIE_NAME, DeviceStore } from '../server/devices.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

test('paired devices use the dashboard but cannot change trust, folders or the dashboard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-host-only-'));
  const devices = new DeviceStore(join(root, 'devices.json'));
  const manager = new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), {
    startHealthPolling: false,
  });
  let stopCalled = false;
  const handler = createDashboardApiHandler(manager, {
    devices,
    // The test chooses who is calling with the x-test-remote header; 127.0.0.1 is the host PC.
    getRemoteAddress: (req) => (req.headers['x-test-remote'] as string | undefined) ?? '127.0.0.1',
    onStop: () => {
      stopCalled = true;
    },
  });
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/dashboard-api`;

  const { code } = devices.createPairingChallenge('Hall');
  const { rawToken } = devices.redeemPairing({ code, name: 'Phone' });
  const phone = { 'x-test-remote': '192.168.1.60', cookie: `${DEVICE_COOKIE_NAME}=${rawToken}` };
  const json = { 'Content-Type': 'application/json' };

  try {
    // A paired device can read the dashboard.
    assert.equal((await fetch(`${base}/state`, { headers: phone })).status, 200);

    // Management is refused for it, and nothing changes.
    const addFolder = await fetch(`${base}/environments`, {
      method: 'POST',
      headers: { ...json, ...phone },
      body: JSON.stringify({ path: root }),
    });
    assert.equal(addFolder.status, 403);
    assert.equal(((await addFolder.json()) as { error: string }).error, 'host_only');
    assert.equal(manager.getSnapshot().environments.length, 1);

    const newCode = await fetch(`${base}/devices/challenge`, { method: 'POST', headers: { ...json, ...phone }, body: '{}' });
    assert.equal(newCode.status, 403);

    const rename = await fetch(`${base}/devices/${devices.list()[0].id}`, {
      method: 'PATCH',
      headers: { ...json, ...phone },
      body: JSON.stringify({ name: 'Renamed by phone' }),
    });
    assert.equal(rename.status, 403);
    assert.equal(devices.list()[0].name, 'Phone');

    const stop = await fetch(`${base}/dashboard/stop`, { method: 'POST', headers: phone });
    assert.equal(stop.status, 403);
    assert.equal(stopCalled, false);

    // A paired device cannot make a certificate either (the host does, from the Devices tab).
    const cert = await fetch(`${base}/access/certificate`, { method: 'POST', headers: phone });
    assert.equal(cert.status, 403);
    assert.equal(((await cert.json()) as { error: string }).error, 'host_only');

    // A paired device sees that a code is pending, but not the code or the token.
    devices.createPairingChallenge('Tablet');
    const listed = (await (await fetch(`${base}/devices`, { headers: phone })).json()) as {
      challenges: Record<string, unknown>[];
    };
    assert.equal(listed.challenges.length, 1);
    assert.equal('code' in listed.challenges[0], false);
    assert.equal('token' in listed.challenges[0], false);

    // The host PC sees the code and the token it needs for the QR code.
    const hostView = (await (await fetch(`${base}/devices`)).json()) as {
      challenges: Record<string, unknown>[];
    };
    assert.equal(typeof hostView.challenges[0].code, 'string');
    assert.equal(typeof hostView.challenges[0].token, 'string');

    // Without a paired cookie, the phone is sent to pair.
    assert.equal((await fetch(`${base}/state`, { headers: { 'x-test-remote': '192.168.1.60' } })).status, 401);
  } finally {
    await manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
