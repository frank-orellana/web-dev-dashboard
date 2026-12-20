import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEVICE_COOKIE_NAME, DeviceStore } from '../server/devices.ts';
import { allowDevice } from '../server/guard.ts';

const ask = (store: DeviceStore, remoteAddress: string, headers: Record<string, string> = {}) => {
  const out = { status: 0, location: '' };
  const res = {
    writeHead: (status: number, h: Record<string, string>) => { out.status = status; out.location = h.Location ?? ''; },
    end: () => {},
  } as unknown as ServerResponse;
  const req = { method: 'GET', headers: { host: '192.168.1.5:8790', ...headers }, socket: { remoteAddress } } as unknown as IncomingMessage;
  return { ok: allowDevice(req, res, store), ...out };
};

test('this PC and paired devices get in; others are sent to the console to pair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  try {
    const store = new DeviceStore(join(dir, 'devices.json'));
    const { code } = store.createPairingChallenge();
    const { rawToken } = store.redeemPairing({ code });
    assert.equal(ask(store, '127.0.0.1', { host: 'localhost:8790' }).ok, true);
    // A rebinding page resolves its own name to this PC: the local socket is not enough.
    assert.deepEqual(ask(store, '127.0.0.1', { host: 'evil.example:8790' }), { ok: false, status: 401, location: '' });
    assert.equal(ask(store, '192.168.1.9', { cookie: `${DEVICE_COOKIE_NAME}=${rawToken}` }).ok, true);
    assert.deepEqual(ask(store, '192.168.1.9', { cookie: `${DEVICE_COOKIE_NAME}=nope` }), { ok: false, status: 401, location: '' });
    assert.deepEqual(ask(store, '192.168.1.9', { accept: 'text/html' }), { ok: false, status: 302, location: 'http://192.168.1.5:5190/' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
