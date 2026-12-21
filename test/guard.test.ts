import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOOL_COOKIE_NAME, DeviceStore } from '../server/devices.ts';
import { allowDevice } from '../server/guard.ts';

// The guard reads the saved access settings: never the real ones in ~/.web-dev-dashboard.
process.env.DASHBOARD_ACCESS = join(tmpdir(), `no-access-${process.pid}.json`);

const ask = (store: DeviceStore, remoteAddress: string, headers: Record<string, string> = {}) => {
  const out = { status: 0, location: '' };
  const res = {
    writeHead: (status: number, h: Record<string, string>) => { out.status = status; out.location = h.Location ?? ''; },
    end: () => {},
  } as unknown as ServerResponse;
  const req = { method: 'GET', headers: { host: '192.168.1.5:8790', ...headers }, socket: { remoteAddress } } as unknown as IncomingMessage;
  return { ok: allowDevice(req, res, store), ...out };
};

test('this PC and paired devices get in; others are sent to the dashboard to pair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  try {
    const store = new DeviceStore(join(dir, 'devices.json'));
    const { code } = store.createPairingChallenge();
    const { toolToken } = store.redeemPairing({ code });
    assert.equal(ask(store, '127.0.0.1', { host: 'localhost:8790' }).ok, true);
    // A rebinding page resolves its own name to this PC: the local socket is not enough.
    assert.deepEqual(ask(store, '127.0.0.1', { host: 'evil.example:8790' }), { ok: false, status: 401, location: '' });
    assert.equal(ask(store, '192.168.1.9', { cookie: `${TOOL_COOKIE_NAME}=${toolToken}` }).ok, true);
    assert.deepEqual(ask(store, '192.168.1.9', { cookie: `${TOOL_COOKIE_NAME}=nope` }), { ok: false, status: 401, location: '' });
    assert.deepEqual(ask(store, '192.168.1.9', { accept: 'text/html' }), { ok: false, status: 302, location: 'http://192.168.1.5:5190/' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page on another host cannot use the access of a browser; pages on the same host can', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-origin-'));
  try {
    const store = new DeviceStore(join(dir, 'devices.json'));
    const { toolToken } = store.redeemPairing({ code: store.createPairingChallenge().code });
    const local = (origin: string, host = 'localhost:8790') => ask(store, '127.0.0.1', { host, origin });

    assert.deepEqual(local('https://evil.example'), { ok: false, status: 403, location: '' });
    assert.equal(local('null').status, 403);
    assert.equal(local('http://localhost:5173').ok, true);
    assert.equal(local('http://127.0.0.1:5173').ok, true);
    assert.equal(local('http://localhost:5173', '[::1]:8790').ok, true);

    const phone = { cookie: `${TOOL_COOKIE_NAME}=${toolToken}` };
    assert.equal(ask(store, '192.168.1.9', { ...phone, origin: 'http://192.168.1.5:5173' }).ok, true);
    assert.equal(ask(store, '192.168.1.9', { ...phone, origin: 'https://evil.example' }).status, 403);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('another site cannot load a tool as an image, script, frame or fetch; a link to it still opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-fetch-site-'));
  try {
    const store = new DeviceStore(join(dir, 'devices.json'));
    const { toolToken } = store.redeemPairing({ code: store.createPairingChallenge().code });
    const local = (headers: Record<string, string>) => ask(store, '127.0.0.1', { host: 'localhost:8790', ...headers });
    const crossSite = (mode: string, dest: string) => ({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': mode, 'sec-fetch-dest': dest });

    // GET requests made by another site's page carry no Origin, only Sec-Fetch headers.
    assert.deepEqual(local(crossSite('no-cors', 'image')), { ok: false, status: 403, location: '' });
    assert.equal(local(crossSite('no-cors', 'script')).status, 403);
    assert.equal(local(crossSite('cors', 'empty')).status, 403);
    assert.equal(local(crossSite('navigate', 'iframe')).status, 403);
    // Following a link from another site opens the tool as before.
    assert.equal(local(crossSite('navigate', 'document')).ok, true);
    // Pages on this PC, typed addresses, and browsers without the headers are not affected.
    assert.equal(local({ 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }).ok, true);
    assert.equal(local({ 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }).ok, true);
    assert.equal(local({}).ok, true);

    const phone = { cookie: `${TOOL_COOKIE_NAME}=${toolToken}` };
    assert.equal(ask(store, '192.168.1.9', { ...phone, ...crossSite('no-cors', 'image') }).status, 403);
    assert.equal(ask(store, '192.168.1.9', { ...phone, 'sec-fetch-site': 'same-origin' }).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guard takes only the tool token; the dashboard token does not open tools, and each device has its own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-tokens-'));
  try {
    const store = new DeviceStore(join(dir, 'devices.json'));
    const { rawToken, toolToken, device } = store.redeemPairing({ code: store.createPairingChallenge().code });
    assert.notEqual(rawToken, toolToken);
    assert.equal(ask(store, '192.168.1.9', { cookie: `${TOOL_COOKIE_NAME}=${toolToken}` }).ok, true);
    assert.equal(ask(store, '192.168.1.9', { authorization: `Bearer ${toolToken}` }).ok, true);
    assert.equal(ask(store, '192.168.1.9', { cookie: `${TOOL_COOKIE_NAME}=${rawToken}` }).status, 401);
    assert.equal(ask(store, '192.168.1.9', { authorization: `Bearer ${rawToken}` }).status, 401);
    assert.equal(store.verifyToken(toolToken), undefined);
    assert.equal(store.verifyToolToken(rawToken), undefined);

    // Revoking the device removes both.
    store.revoke(device.id);
    assert.equal(store.verifyToken(rawToken), undefined);
    assert.equal(store.verifyToolToken(toolToken), undefined);
    assert.equal(ask(store, '192.168.1.9', { cookie: `${TOOL_COOKIE_NAME}=${toolToken}` }).status, 401);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a device saved without a tool token cannot open tools', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-legacy-'));
  try {
    const file = join(dir, 'devices.json');
    const store = new DeviceStore(file);
    const { rawToken, device } = store.redeemPairing({ code: store.createPairingChallenge().code });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(saved) ? saved : saved.devices;
    for (const d of list) delete d.toolTokenHash;
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = new DeviceStore(file);
    assert.ok(reloaded.verifyToken(rawToken), 'the dashboard token still works');
    assert.equal(device.id, reloaded.verifyToken(rawToken)?.id);
    assert.equal(ask(reloaded, '192.168.1.9', { cookie: `${TOOL_COOKIE_NAME}=anything` }).status, 401);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
