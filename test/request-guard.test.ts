import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { DeviceStore } from '../server/devices.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

interface Reply {
  status: number;
  json: Record<string, unknown>;
}

function send(
  port: number,
  opts: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method,
        path: `/dashboard-api${opts.path}`,
        headers: { host: `127.0.0.1:${port}`, ...(opts.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function withDashboard(run: (port: number, root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-guard-'));
  const primaryDir = join(root, 'primary');
  const otherDir = join(root, 'other');
  mkdirSync(primaryDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(primaryDir, 'package.json'), JSON.stringify({ name: 'primary' }));
  writeFileSync(join(otherDir, 'package.json'), JSON.stringify({ name: 'other' }));
  const store = new EnvironmentStore(primaryDir, join(root, 'environments.json'));
  const manager = new DashboardManager(store, { startHealthPolling: false });
  const handler = createDashboardApiHandler(manager, { devices: new DeviceStore(join(root, 'devices.json')) });
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(port, root);
  } finally {
    await manager.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

test('a request from another site is refused, even from the local machine', async () => {
  await withDashboard(async (port) => {
    const reply = await send(port, {
      method: 'POST',
      path: '/health/refresh',
      headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(reply.status, 403);
    assert.equal(reply.json.error, 'cross_site_request');
  });
});

test('an Origin of "null" (sandboxed or file pages) is refused', async () => {
  await withDashboard(async (port) => {
    const reply = await send(port, { method: 'POST', path: '/health/refresh', headers: { origin: 'null' } });
    assert.equal(reply.status, 403);
  });
});

test('a request whose Origin is the dashboard itself is allowed', async () => {
  await withDashboard(async (port) => {
    const reply = await send(port, {
      method: 'POST',
      path: '/health/refresh',
      headers: { origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(reply.status, 200);
  });
});

test('Sec-Fetch-Site: cross-site is refused on reads too', async () => {
  await withDashboard(async (port) => {
    const reply = await send(port, { method: 'GET', path: '/state', headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(reply.status, 403);
  });
});

test('a body must be application/json', async () => {
  await withDashboard(async (port, root) => {
    const body = JSON.stringify({ path: join(root, 'other') });
    const asText = await send(port, {
      method: 'POST',
      path: '/environments',
      headers: { 'content-type': 'text/plain' },
      body,
    });
    assert.equal(asText.status, 415);

    const asForm = await send(port, {
      method: 'POST',
      path: '/environments',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    assert.equal(asForm.status, 415);

    const asJson = await send(port, {
      method: 'POST',
      path: '/environments',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body,
    });
    assert.equal(asJson.status, 201);
  });
});

test('a local request addressed by another name is refused (DNS rebinding)', async () => {
  await withDashboard(async (port) => {
    const foreign = await send(port, {
      method: 'GET',
      path: '/state',
      headers: { host: 'evil.example:' + port },
    });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.error, 'foreign_host');

    const named = await send(port, { method: 'GET', path: '/health', headers: { host: `localhost:${port}` } });
    assert.equal(named.status, 200);
  });
});
