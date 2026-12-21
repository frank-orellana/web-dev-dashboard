import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DeviceStore } from '../server/devices.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';
import { uiCacheControl, UI_CONTENT_SECURITY_POLICY, writePrivateFile } from '../server/security.ts';

test('dashboard API responses carry the base security headers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-headers-'));
  const manager = new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), {
    startHealthPolling: false,
  });
  const handler = createDashboardApiHandler(manager, { devices: new DeviceStore(join(root, 'devices.json')) });
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/dashboard-api/health`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    await manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('the UI policy blocks framing and inline scripts', () => {
  assert.match(UI_CONTENT_SECURITY_POLICY, /frame-ancestors 'none'/);
  assert.match(UI_CONTENT_SECURITY_POLICY, /script-src 'self'(;|$)/);
  assert.doesNotMatch(UI_CONTENT_SECURITY_POLICY, /script-src[^;]*unsafe/);
});

test('files that hold secrets are written readable by the owner only', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-perms-'));
  try {
    const file = join(root, 'devices.json');
    writePrivateFile(file, '{}');
    assert.equal(statSync(file).mode & 0o777, 0o600);

    // A file written by an older version, with wider permissions, is tightened on the next write.
    writeFileSync(file, '{}', { mode: 0o644 });
    writePrivateFile(file, '{"version":1}');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, 'utf8'), '{"version":1}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the device store writes its file with owner-only permissions', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-devfile-'));
  try {
    const file = join(root, 'devices.json');
    const store = new DeviceStore(file);
    store.createPairingChallenge();
    store.setDefaultLifetimeDays(30);
    assert.ok(existsSync(file));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hashed UI assets are cached for good; the page itself is checked on every visit', () => {
  assert.equal(uiCacheControl('assets/index-BX12ab.js'), 'public, max-age=31536000, immutable');
  assert.equal(uiCacheControl('assets/index-9f8e.css'), 'public, max-age=31536000, immutable');
  assert.equal(uiCacheControl('index.html'), 'no-cache');
  assert.equal(uiCacheControl('favicon.svg'), 'no-cache');
  assert.equal(uiCacheControl('notassets/x.js'), 'no-cache');
});
