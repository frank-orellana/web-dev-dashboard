import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import { TOOL_COOKIE_NAME, DeviceStore, describeUserAgent, isLocalAddress, isLocalRequest, lanAddresses, MAX_DEVICE_NAME_LENGTH, parseCookie } from '../server/devices.ts';
import { allowDevice } from '../server/guard.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

// The guard reads the saved access settings: never the real ones in ~/.web-dev-dashboard.
process.env.DASHBOARD_ACCESS = join(tmpdir(), `no-access-${process.pid}.json`);

test('isLocalRequest accepts this PC at its own network address, and nothing else', () => {
  const own = '192.0.2.10';
  assert.equal(isLocalRequest(own, '192.0.2.10:5190', own), true);
  assert.equal(isLocalRequest(`::ffff:${own}`, '192.0.2.10:5190', `::ffff:${own}`), true);
  assert.equal(isLocalRequest('2001:db8::1', '[2001:db8::1]:5190', '2001:db8::1'), true);
  // another device
  assert.equal(isLocalRequest('192.0.2.42', '192.0.2.10:5190', own), false);
  // a name, which DNS rebinding could point here
  assert.equal(isLocalRequest(own, 'evil.example:5190', own), false);
  assert.equal(isLocalRequest(own, 'localhost:5190', own), false);
  assert.equal(isLocalRequest(own, '192.0.2.10:5190', undefined), false);
});

test('a real connection from this PC to its network address counts as local', async (t) => {
  const [address] = lanAddresses();
  if (!address) return t.skip('this machine has no network address');
  const server = createServer((req, res) => {
    res.end(String(isLocalRequest(req.socket.remoteAddress, req.headers.host, req.socket.localAddress)));
  });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://${address}:${port}/`, { headers: { connection: 'close' } });
    assert.equal(await response.text(), 'true');
  } finally {
    server.close();
  }
});

test('isLocalAddress distinguishes loopback from LAN addresses', () => {
  assert.equal(isLocalAddress('127.0.0.1'), true);
  assert.equal(isLocalAddress('::1'), true);
  assert.equal(isLocalAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLocalAddress('192.168.1.42'), false);
  assert.equal(isLocalAddress('::ffff:192.168.1.42'), false);
  assert.equal(isLocalAddress(undefined), false);
});

test('DeviceStore pairs once, hashes tokens on disk, verifies, and revokes', () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-dev-'));
  const filePath = join(root, 'devices.json');

  try {
    const store = new DeviceStore(filePath);
    const challenge = store.createPairingChallenge('My Phone', 1000);
    assert.match(challenge.code, /^\d{6}$/);

    // Redeem with formatted code (spaces/dash tolerated)
    const { device, rawToken } = store.redeemPairing(
      { code: `${challenge.code.slice(0, 3)}-${challenge.code.slice(3)}` },
      2000,
    );
    assert.equal(device.name, 'My Phone');

    // One-time code cannot be reused
    assert.throws(() => store.redeemPairing({ code: challenge.code }, 2500), /Invalid or expired/);

    // Raw token must NOT appear in devices.json
    const disk = readFileSync(filePath, 'utf8');
    assert.ok(!disk.includes(rawToken), 'raw secret token must never be stored on disk');

    // Reloaded store verifies valid token and rejects wrong token
    const reloaded = new DeviceStore(filePath);
    assert.equal(reloaded.verifyToken(rawToken, 3000)?.id, device.id);
    assert.equal(reloaded.verifyToken('wrong-token'), undefined);

    // Revoke invalidates token
    reloaded.revoke(device.id);
    assert.equal(reloaded.verifyToken(rawToken, 3000), undefined);
    assert.equal(reloaded.list().length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('LAN auth gate blocks untrusted phone, allows after pairing, revokes, and supports restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-lan-'));
  const primaryDir = join(root, 'primary');
  mkdirSync(primaryDir, { recursive: true });
  writeFileSync(join(primaryDir, 'package.json'), JSON.stringify({ name: 'lan-demo' }));

  const envStore = new EnvironmentStore(primaryDir, join(root, 'environments.json'));
  const deviceStore = new DeviceStore(join(root, 'devices.json'));
  const manager = new DashboardManager(envStore, { startHealthPolling: false });

  let restarted = false;
  let stopped = false;
  const handler = createDashboardApiHandler(manager, {
    devices: deviceStore,
    onRestart: () => {
      restarted = true;
    },
    onStop: () => {
      stopped = true;
    },
    // Allow tests to simulate a phone on the LAN via x-test-remote header.
    getRemoteAddress: (req) =>
      (req.headers['x-test-remote'] as string | undefined) ?? '127.0.0.1',
  });

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/dashboard-api`;

  try {
    // 1. Untrusted LAN phone is blocked from /state
    const blocked = await fetch(`${base}/state`, {
      headers: { 'x-test-remote': '192.168.1.50' },
    });
    assert.equal(blocked.status, 401);

    // 2. Localhost generates a pairing challenge
    const chRes = await fetch(`${base}/devices/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Pixel' }),
    });
    assert.equal(chRes.status, 201);
    const { challenge } = (await chRes.json()) as { challenge: { code: string } };

    // 3. Phone pairs using the 6-digit code
    const pairRes = await fetch(`${base}/devices/pair`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-remote': '192.168.1.50',
      },
      body: JSON.stringify({ code: challenge.code, name: 'Lando Phone' }),
    });
    assert.equal(pairRes.status, 200);
    const setCookie = pairRes.headers.get('set-cookie') ?? '';
    assert.ok(setCookie.includes(`${TOOL_COOKIE_NAME}=`));
    assert.ok(setCookie.includes('HttpOnly'));
    const cookiePair = setCookie.split(';')[0];
    const { device, token, toolToken } = (await pairRes.json()) as {
      device: { id: string; name: string };
      token: string;
      toolToken: string;
    };
    assert.ok(toolToken && toolToken !== token);
    assert.equal(cookiePair, `${TOOL_COOKIE_NAME}=${toolToken}`, 'the cookie holds the tool token, never the dashboard token');
    assert.ok(!setCookie.includes(token));
    assert.equal(device.name, 'Lando Phone');
    assert.ok(token && token.length > 20, 'pair response should return bearer token for CLI/agent clients');

    // 4. The dashboard API takes only the dashboard token. The tool cookie and tool token do not open it.
    const okRes = await fetch(`${base}/state`, {
      headers: { 'x-test-remote': '192.168.1.50', Authorization: `Bearer ${token}` },
    });
    assert.equal(okRes.status, 200);
    const cookieOnly = await fetch(`${base}/state`, { headers: { 'x-test-remote': '192.168.1.50', Cookie: cookiePair } });
    assert.equal(cookieOnly.status, 401);
    const toolBearer = await fetch(`${base}/state`, { headers: { 'x-test-remote': '192.168.1.50', Authorization: `Bearer ${toolToken}` } });
    assert.equal(toolBearer.status, 401);

    const bearerRes = await fetch(`${base}/health`, {
      headers: {
        'x-test-remote': '192.168.1.50',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(bearerRes.status, 200);

    // A device can log itself out, which revokes it and clears its cookie. This PC is not a device.
    const own = await fetch(`${base}/devices/challenge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { challenge: other } = (await own.json()) as { challenge: { code: string } };
    const second = await fetch(`${base}/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-remote': '192.168.1.51' },
      body: JSON.stringify({ code: other.code }),
    });
    const mine = { 'x-test-remote': '192.168.1.51', Authorization: `Bearer ${((await second.json()) as { token: string }).token}` };
    const out = await fetch(`${base}/devices/logout`, { method: 'POST', headers: { ...mine, 'Content-Type': 'application/json' } });
    assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await fetch(`${base}/state`, { headers: mine })).status, 401);
    const host = await fetch(`${base}/devices/logout`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    assert.equal(host.status, 400);

    // 5. Revoking the device immediately blocks the phone again
    const revRes = await fetch(`${base}/devices/${encodeURIComponent(device.id)}`, {
      method: 'DELETE',
    });
    assert.equal(revRes.status, 200);

    const afterRevoke = await fetch(`${base}/state`, {
      headers: { 'x-test-remote': '192.168.1.50', Authorization: `Bearer ${token}` },
    });
    assert.equal(afterRevoke.status, 401);

    // 6. Restart and stop dashboard endpoints trigger callbacks
    const restartRes = await fetch(`${base}/dashboard/restart`, { method: 'POST' });
    assert.equal(restartRes.status, 200);
    const stopRes = await fetch(`${base}/dashboard/stop`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(restarted, true);
    assert.equal(stopped, true);
  } finally {
    server.close();
    await manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseCookie and allowDevice handle malformed Cookie and Host headers without throwing', () => {
  assert.equal(parseCookie(`${TOOL_COOKIE_NAME}=%E0%A4%A`, TOOL_COOKIE_NAME), undefined);

  const root = mkdtempSync(join(tmpdir(), 'dashboard-guard-'));
  try {
    const store = new DeviceStore(join(root, 'devices.json'));
    const mockRes = () => {
      const state = { status: 0, headers: {} as Record<string, string>, body: '' };
      return {
        state,
        writeHead(status: number, headers: Record<string, string>) {
          state.status = status;
          state.headers = headers;
        },
        end(body = '') {
          state.body = body;
        },
      };
    };

    const res1 = mockRes();
    const ok1 = allowDevice(
      {
        socket: { remoteAddress: '192.168.1.42' },
        method: 'GET',
        headers: { cookie: `${TOOL_COOKIE_NAME}=%E0%A4%A` },
      } as unknown as http.IncomingMessage,
      res1 as unknown as http.ServerResponse,
      store,
    );
    assert.equal(ok1, false);
    assert.equal(res1.state.status, 401);

    const res2 = mockRes();
    const ok2 = allowDevice(
      {
        socket: { remoteAddress: '192.168.1.42' },
        method: 'GET',
        headers: { accept: 'text/html', host: '[bad' },
      } as unknown as http.IncomingMessage,
      res2 as unknown as http.ServerResponse,
      store,
    );
    assert.equal(ok2, false);
    assert.equal(res2.state.status, 302);
    assert.equal(res2.state.headers.Location, 'http://localhost:5190/');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a name sent while pairing is cut to the same length as a rename', () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-dev-name-'));
  try {
    const store = new DeviceStore(join(root, 'devices.json'));
    const long = 'x'.repeat(MAX_DEVICE_NAME_LENGTH * 100);
    const { device } = store.redeemPairing({ code: store.createPairingChallenge().code, name: long });
    assert.equal(device.name.length, MAX_DEVICE_NAME_LENGTH);
    const labelled = store.createPairingChallenge(long);
    assert.equal(labelled.label?.length, MAX_DEVICE_NAME_LENGTH);
    assert.equal(store.redeemPairing({ code: labelled.code }).device.name.length, MAX_DEVICE_NAME_LENGTH);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a device that gives no name is named after its browser and system', () => {
  const cases: [string, string][] = [
    ['Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0', 'Firefox on Android'],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36 EdgA/128.0', 'Edge on Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36', 'Chrome on Windows'],
  ];
  for (const [agent, name] of cases) assert.equal(describeUserAgent(agent), name);
  assert.equal(describeUserAgent('curl/8.0'), undefined);

  const root = mkdtempSync(join(tmpdir(), 'dashboard-ua-'));
  try {
    const store = new DeviceStore(join(root, 'devices.json'));
    const pair = (extra: { name?: string; userAgent?: string }, label?: string) =>
      store.redeemPairing({ code: store.createPairingChallenge(label).code, ...extra }).device.name;
    const userAgent = cases[0][0];
    assert.equal(pair({ userAgent }), 'Firefox on Android');
    assert.equal(pair({ userAgent, name: 'Mine' }), 'Mine');
    assert.equal(pair({ userAgent }, 'Kitchen tablet'), 'Kitchen tablet');
    assert.equal(pair({ userAgent: 'curl/8.0' }), 'Trusted Device');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a paired browser that lost or has a foreign tool cookie gets a working one, without pairing again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-cookie-'));
  const store = new DeviceStore(join(root, 'devices.json'));
  const handler = createDashboardApiHandler(
    new DashboardManager(new EnvironmentStore(root, join(root, 'environments.json')), { startHealthPolling: false }),
    { devices: store, getRemoteAddress: () => '192.0.2.42' },
  );
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dashboard-api`;
  try {
    const { token } = store.createPairingChallenge();
    const paired = store.redeemPairing({ token });
    const renew = async (cookie?: string) => {
      const res = await fetch(`${base}/devices/tool-cookie`, {
        method: 'POST',
        headers: { authorization: `Bearer ${paired.rawToken}`, ...(cookie && { cookie }) },
      });
      assert.equal(res.status, 200);
      const set = res.headers.get('set-cookie') ?? '';
      assert.doesNotMatch(set, /Secure/);
      return set.split(';')[0];
    };

    const mine = `${store.cookieName}=${paired.toolToken}`;
    assert.equal(await renew(mine), mine, 'a cookie that works is kept');
    const replaced = await renew(`${store.cookieName}=from-another-dashboard`);
    assert.ok(store.verifyToolToken(replaced.split('=')[1]));
    assert.notEqual(replaced, mine);
    assert.equal((await fetch(`${base}/devices/tool-cookie`, { method: 'POST' })).status, 401);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a second device list chosen by DASHBOARD_DEVICES gets its own cookie name', () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-cookie-name-'));
  const before = process.env.DASHBOARD_DEVICES;
  try {
    const path = join(root, 'devices.json');
    delete process.env.DASHBOARD_DEVICES;
    assert.equal(new DeviceStore(path).cookieName, TOOL_COOKIE_NAME);
    process.env.DASHBOARD_DEVICES = path;
    assert.match(new DeviceStore().cookieName, new RegExp(`^${TOOL_COOKIE_NAME}_[0-9a-f]{8}$`));
  } finally {
    if (before === undefined) delete process.env.DASHBOARD_DEVICES;
    else process.env.DASHBOARD_DEVICES = before;
    rmSync(root, { recursive: true, force: true });
  }
});
