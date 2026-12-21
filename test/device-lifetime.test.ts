import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardApiHandler } from '../server/api.ts';
import {
  cookieMaxAgeSeconds,
  DEFAULT_LIFETIME_DAYS,
  DeviceStore,
  validateLifetimeDays,
} from '../server/devices.ts';
import { DashboardManager } from '../server/processManager.ts';
import { EnvironmentStore } from '../server/store.ts';

const DAY = 24 * 60 * 60 * 1000;

function withStore(run: (store: DeviceStore, filePath: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-lifetime-'));
  const filePath = join(root, 'devices.json');
  try {
    run(new DeviceStore(filePath), filePath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a new device expires after the default lifetime of 30 days', () => {
  withStore((store) => {
    assert.equal(store.defaultLifetimeDays(), DEFAULT_LIFETIME_DAYS);
    const now = 1_000_000;
    const { code } = store.createPairingChallenge(undefined, now);
    const { device, rawToken } = store.redeemPairing({ code }, now);

    assert.equal(device.expiresAt, now + 30 * DAY);
    assert.equal(device.expired, false);
    assert.equal(store.verifyToken(rawToken, now + 30 * DAY - 1)?.id, device.id);
    assert.equal(store.verifyToken(rawToken, now + 30 * DAY), undefined, 'the token stops working at expiry');
    assert.equal(store.list(now + 30 * DAY)[0].expired, true, 'an expired device stays listed as expired');
  });
});

test('the default lifetime can be changed, including to never expire, and is kept on disk', () => {
  withStore((store, filePath) => {
    const now = 1_000_000;
    store.setDefaultLifetimeDays(30);
    const { code } = store.createPairingChallenge(undefined, now);
    assert.equal(store.redeemPairing({ code }, now).device.expiresAt, now + 30 * DAY);

    assert.deepEqual(store.setDefaultLifetimeDays(null), { defaultLifetimeDays: null });
    const { code: code2 } = store.createPairingChallenge(undefined, now);
    const forever = store.redeemPairing({ code: code2 }, now);
    assert.equal(forever.device.expiresAt, null);
    assert.equal(store.verifyToken(forever.rawToken, now + 50 * 365 * DAY)?.id, forever.device.id);

    // Reloaded from disk: the setting persists.
    assert.equal(new DeviceStore(filePath).defaultLifetimeDays(), null);
  });
});

test('one device can get a new lifetime, and an expired device is trusted again', () => {
  withStore((store) => {
    const now = 1_000_000;
    const { code } = store.createPairingChallenge(undefined, now);
    const { device, rawToken } = store.redeemPairing({ code }, now);

    // A new lifetime counts from the moment of the change, not from pairing.
    const changed = now + 2 * DAY;
    assert.equal(store.setLifetime(device.id, 30, changed).expiresAt, changed + 30 * DAY);
    assert.equal(store.verifyToken(rawToken, changed + 29 * DAY)?.id, device.id);

    // Past the new expiry the device is expired: rejected and listed as expired.
    const expiredAt = changed + 31 * DAY;
    assert.equal(store.verifyToken(rawToken, expiredAt), undefined);
    assert.equal(store.list(expiredAt)[0].expired, true);

    // A new lifetime from the expired moment makes it trusted again.
    const renewed = store.setLifetime(device.id, 1, expiredAt);
    assert.equal(renewed.expired, false);
    assert.equal(store.verifyToken(rawToken, expiredAt + DAY - 1)?.id, device.id);

    // Null makes it never expire.
    assert.equal(store.setLifetime(device.id, null, expiredAt).expiresAt, null);
    assert.equal(store.verifyToken(rawToken, expiredAt + 400 * DAY)?.id, device.id);
  });
});

test('a device paired before lifetimes existed stays trusted, and the default is 30 days', () => {
  withStore((_store, filePath) => {
    mkdirSync(join(filePath, '..'), { recursive: true });
    // The old file format: no settings, no expiresAt, no expired flag.
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        devices: [{ id: 'old1', name: 'Old phone', createdAt: 1, lastSeenAt: 1, tokenHash: 'ab'.repeat(32) }],
      }),
    );
    const store = new DeviceStore(filePath);
    const [old] = store.list(Date.now() + 400 * DAY);
    assert.equal(old.expiresAt, null);
    assert.equal(old.expired, false);
    assert.equal(store.defaultLifetimeDays(), DEFAULT_LIFETIME_DAYS);
  });
});

test('lifetimes are whole days from 1 to 3650, or null', () => {
  assert.equal(validateLifetimeDays(null), null);
  assert.equal(validateLifetimeDays(1), 1);
  assert.equal(validateLifetimeDays(3650), 3650);
  for (const bad of [0, -3, 1.5, 3651, '7', undefined, true]) {
    assert.throws(() => validateLifetimeDays(bad), /Lifetime must be null/, `rejects ${String(bad)}`);
  }
});

test('the pairing cookie lasts as long as the device, and a year when it never expires', () => {
  const now = 1_000_000;
  assert.equal(cookieMaxAgeSeconds(now + 7 * DAY, now), 7 * 24 * 60 * 60);
  assert.equal(cookieMaxAgeSeconds(now + 1000, now), 60, 'a very short lifetime still gets a minute');
  assert.equal(cookieMaxAgeSeconds(null, now), 365 * 24 * 60 * 60);
});

test('device names are trimmed, required and capped at 60 characters', () => {
  withStore((store) => {
    const { code } = store.createPairingChallenge();
    const { device } = store.redeemPairing({ code });

    assert.equal(store.rename(device.id, '  Lando phone  ').name, 'Lando phone');
    assert.equal(store.rename(device.id, 'x'.repeat(200)).name.length, 60);
    assert.throws(() => store.rename(device.id, '   '), /Device name is required/);
    assert.throws(() => store.rename(device.id, undefined), /Device name is required/);
    assert.throws(() => store.rename('missing', 'Name'), /Device not found/);
    assert.equal(store.list()[0].name, 'x'.repeat(60), 'a rejected rename changes nothing');
  });
});

test('the device API renames, changes lifetimes and the default, and checks values first', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-lifetime-api-'));
  const primaryDir = join(root, 'primary');
  mkdirSync(primaryDir, { recursive: true });
  writeFileSync(join(primaryDir, 'package.json'), JSON.stringify({ name: 'api-lifetime' }));
  const devicesFile = join(root, 'devices.json');
  const manager = new DashboardManager(new EnvironmentStore(primaryDir, join(root, 'environments.json')), {
    startHealthPolling: false,
  });
  const handler = createDashboardApiHandler(manager, { devices: new DeviceStore(devicesFile) });
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/dashboard-api`;
  const json = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  try {
    // Default lifetime: invalid values are refused, valid ones are stored.
    assert.equal((await json('PATCH', '/devices/settings', { defaultLifetimeDays: 0 })).status, 400);
    assert.equal((await json('PATCH', '/devices/settings', {})).status, 400);
    const setDefault = await json('PATCH', '/devices/settings', { defaultLifetimeDays: 30 });
    assert.deepEqual(((await setDefault.json()) as { settings: unknown }).settings, { defaultLifetimeDays: 30 });

    // Pair a device: its cookie lasts 30 days.
    const challenge = (await (await json('POST', '/devices/challenge', { label: 'Pixel' })).json()) as {
      challenge: { code: string };
    };
    const pair = await json('POST', '/devices/pair', { code: challenge.challenge.code, name: 'Pixel' });
    assert.match(pair.headers.get('set-cookie') ?? '', /Max-Age=2592000/);
    const { device } = (await pair.json()) as { device: { id: string; name: string } };

    // A bad lifetime with a good name: nothing changes.
    const refused = await json('PATCH', `/devices/${device.id}`, { name: 'Renamed', lifetimeDays: 99999 });
    assert.equal(refused.status, 400);
    const afterRefused = (await (await fetch(`${base}/devices`)).json()) as {
      devices: { name: string; expiresAt: number | null }[];
      settings: { defaultLifetimeDays: number | null };
    };
    assert.equal(afterRefused.devices[0].name, 'Pixel');

    // Rename, then set the device to never expire.
    const renamed = await json('PATCH', `/devices/${device.id}`, { name: 'Lando phone' });
    assert.equal(renamed.status, 200);
    assert.equal(((await renamed.json()) as { device: { name: string } }).device.name, 'Lando phone');

    const forever = await json('PATCH', `/devices/${device.id}`, { lifetimeDays: null });
    assert.equal(((await forever.json()) as { device: { expiresAt: number | null } }).device.expiresAt, null);

    const listed = (await (await fetch(`${base}/devices`)).json()) as {
      devices: { name: string; expiresAt: number | null }[];
      settings: { defaultLifetimeDays: number | null };
    };
    assert.equal(listed.devices[0].name, 'Lando phone');
    assert.equal(listed.devices[0].expiresAt, null);
    assert.equal(listed.settings.defaultLifetimeDays, 30);
    assert.match(readFileSync(devicesFile, 'utf8'), /"defaultLifetimeDays": 30/);

    // An empty PATCH is refused.
    assert.equal((await json('PATCH', `/devices/${device.id}`, {})).status, 400);
  } finally {
    server.close();
    await manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
